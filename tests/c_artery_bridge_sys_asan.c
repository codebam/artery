/* SPDX-License-Identifier: MIT
 *
 * Standalone ASan/UBSan test harness for pkg/artery_shell_bridge/c/artery_bridge_sys.c.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#define ARTERY_BRIDGE_MAX_BATCH (64u * 1024u)

#define ARTERY_LINE_EOF 0
#define ARTERY_LINE_OK 1
#define ARTERY_LINE_AGAIN 2
#define ARTERY_LINE_ERR (-1)

int artery_bridge_socketpair(int *out_a, int *out_b);
int artery_bridge_connect(const char *path);
int64_t artery_bridge_write_batch(int fd, const uint8_t *buf, size_t len);
int artery_bridge_read_chunk(int fd, uint8_t *buf, size_t cap, size_t *out_n);
int artery_bridge_poll_fd(int fd, int want_events, int timeout_ms);
int artery_bridge_shutdown_write(int fd);
int artery_bridge_close(int fd);
int artery_bridge_random_hex(size_t n_bytes, char *out, size_t out_cap);
int artery_bridge_private_dir(const char *base_dir, const char *prefix, char *out_path, size_t out_cap);
int artery_bridge_remove_dir_all(const char *path);

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

static int write_file_bytes(const char *path, const char *data)
{
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (fd < 0) {
        return -errno;
    }
    size_t len = strlen(data);
    ssize_t n = write(fd, data, len);
    int saved = (n < 0) ? errno : 0;
    if (close(fd) != 0 && saved == 0) {
        saved = errno;
    }
    return saved == 0 ? 0 : -saved;
}

static void test_socketpair_and_basic_io(const char *base)
{
    int a = -1;
    int b = -1;
    CHECK(artery_bridge_socketpair(NULL, &b) == -EINVAL);
    CHECK(artery_bridge_socketpair(&a, NULL) == -EINVAL);
    CHECK(artery_bridge_socketpair(&a, &b) == 0);
    CHECK(a >= 0 && b >= 0 && a != b);

    int fl_a = fcntl(a, F_GETFL, 0);
    int fl_b = fcntl(b, F_GETFL, 0);
    CHECK(fl_a >= 0 && (fl_a & O_NONBLOCK) != 0);
    CHECK(fl_b >= 0 && (fl_b & O_NONBLOCK) != 0);
    int fd_flags = fcntl(a, F_GETFD, 0);
    CHECK(fd_flags >= 0 && (fd_flags & FD_CLOEXEC) != 0);
    fd_flags = fcntl(b, F_GETFD, 0);
    CHECK(fd_flags >= 0 && (fd_flags & FD_CLOEXEC) != 0);

    const uint8_t msg[] = "bridge-io";
    int64_t w = artery_bridge_write_batch(a, msg, sizeof(msg) - 1);
    CHECK(w == (int64_t)(sizeof(msg) - 1));
    uint8_t buf[64];
    memset(buf, 0xcc, sizeof(buf));
    size_t got = 999;
    CHECK(artery_bridge_read_chunk(b, buf, sizeof(buf), &got) == ARTERY_LINE_OK);
    CHECK(got == sizeof(msg) - 1);
    CHECK(memcmp(buf, msg, got) == 0);

    /* Blocking send still works through a blocking fd (no MSG_DONTWAIT assumption). */
    CHECK(artery_bridge_shutdown_write(a) == 0);
    CHECK(artery_bridge_read_chunk(b, buf, sizeof(buf), &got) == ARTERY_LINE_EOF);
    CHECK(got == 0);
    CHECK(artery_bridge_close(a) == 0);
    CHECK(artery_bridge_close(b) == 0);

    CHECK(artery_bridge_shutdown_write(-1) == -EINVAL);
    CHECK(artery_bridge_close(-1) == -EINVAL);

    /* Keep the compiler honest about base being used by every test helper. */
    (void)base;
}

static void test_write_batch_edges(void)
{
    int a = -1;
    int b = -1;
    CHECK(artery_bridge_socketpair(&a, &b) == 0);
    const uint8_t small[] = {1, 2, 3, 4, 5};

    CHECK(artery_bridge_write_batch(-1, small, sizeof(small)) == -EINVAL);
    CHECK(artery_bridge_write_batch(a, NULL, 1) == -EINVAL);
    CHECK(artery_bridge_write_batch(a, NULL, 0) == 0);
    CHECK(artery_bridge_write_batch(a, small, 0) == 0);

    /* len larger than MAX_BATCH is capped to at most one batch. */
    size_t big_len = ARTERY_BRIDGE_MAX_BATCH * 2 + 123;
    uint8_t *big = (uint8_t *)malloc(big_len);
    CHECK(big != NULL);
    memset(big, 0x5a, big_len);
    int64_t n = artery_bridge_write_batch(a, big, big_len);
    CHECK(n > 0 && n <= (int64_t)ARTERY_BRIDGE_MAX_BATCH);
    free(big);
    CHECK(artery_bridge_close(a) == 0);
    CHECK(artery_bridge_close(b) == 0);

    /* Buffer full: write_batch reports 0 on EAGAIN/EWOULDBLOCK. */
    CHECK(artery_bridge_socketpair(&a, &b) == 0);
    int snd = 4096;
    CHECK(setsockopt(a, SOL_SOCKET, SO_SNDBUF, &snd, sizeof(snd)) == 0);
    uint8_t fill[4096];
    memset(fill, 0xa5, sizeof(fill));
    for (int i = 0; i < 100000; i++) {
        ssize_t s = send(a, fill, sizeof(fill), MSG_NOSIGNAL);
        if (s < 0) {
            CHECK(errno == EAGAIN || errno == EWOULDBLOCK);
            break;
        }
    }
    CHECK(artery_bridge_write_batch(a, fill, 16) == 0);
    CHECK(artery_bridge_close(a) == 0);
    CHECK(artery_bridge_close(b) == 0);

    /* Peer closed: EPIPE (or ECONNRESET) without raising SIGPIPE. */
    CHECK(artery_bridge_socketpair(&a, &b) == 0);
    CHECK(artery_bridge_close(b) == 0);
    int64_t rc = artery_bridge_write_batch(a, small, sizeof(small));
    CHECK(rc == -EPIPE || rc == -ECONNRESET);
    CHECK(artery_bridge_close(a) == 0);
}

static void test_read_chunk_edges(void)
{
    int a = -1;
    int b = -1;
    CHECK(artery_bridge_socketpair(&a, &b) == 0);
    uint8_t buf[32];
    size_t got = 123;

    CHECK(artery_bridge_read_chunk(-1, buf, sizeof(buf), &got) == ARTERY_LINE_ERR);
    CHECK(artery_bridge_read_chunk(a, NULL, sizeof(buf), &got) == ARTERY_LINE_ERR);
    CHECK(artery_bridge_read_chunk(a, buf, sizeof(buf), NULL) == ARTERY_LINE_ERR);

    /* cap == 0 must not consume into the buffer; must report no bytes. */
    got = 77;
    int rc0 = artery_bridge_read_chunk(a, buf, 0, &got);
    CHECK(rc0 != ARTERY_LINE_OK);
    CHECK(got == 0);

    got = 33;
    CHECK(artery_bridge_read_chunk(a, buf, sizeof(buf), &got) == ARTERY_LINE_AGAIN);
    CHECK(got == 0);

    const uint8_t payload[] = {0xde, 0xad, 0xbe, 0xef};
    CHECK(artery_bridge_write_batch(b, payload, sizeof(payload)) == (int64_t)sizeof(payload));
    got = 0;
    CHECK(artery_bridge_read_chunk(a, buf, sizeof(buf), &got) == ARTERY_LINE_OK);
    CHECK(got == sizeof(payload));
    CHECK(memcmp(buf, payload, got) == 0);

    CHECK(artery_bridge_close(b) == 0);
    got = 55;
    CHECK(artery_bridge_read_chunk(a, buf, sizeof(buf), &got) == ARTERY_LINE_EOF);
    CHECK(got == 0);
    CHECK(artery_bridge_close(a) == 0);
}

static void test_poll_fd_masks(void)
{
    int a = -1;
    int b = -1;
    CHECK(artery_bridge_poll_fd(-1, 1, 0) == -EINVAL);
    CHECK(artery_bridge_socketpair(&a, &b) == 0);

    /* Idle read poll times out with 0. */
    int m = artery_bridge_poll_fd(a, 1, 0);
    CHECK(m == 0);

    /* Writable: bit 1 (POLLOUT). */
    m = artery_bridge_poll_fd(a, 2, 100);
    CHECK(m >= 0 && (m & 2) != 0 && (m & 4) == 0);

    /* Readable: bit 0 (POLLIN). */
    const uint8_t byte = 0x42;
    CHECK(artery_bridge_write_batch(b, &byte, 1) == 1);
    m = artery_bridge_poll_fd(a, 1, 100);
    CHECK(m >= 0 && (m & 1) != 0 && (m & 4) == 0);

    /* Drain, then close peer: POLLHUP sets the error/hup bit 2 (value 4). */
    uint8_t tmp[8];
    size_t got = 0;
    CHECK(artery_bridge_read_chunk(a, tmp, sizeof(tmp), &got) == ARTERY_LINE_OK);
    CHECK(artery_bridge_close(b) == 0);
    m = artery_bridge_poll_fd(a, 1, 100);
    CHECK(m >= 0 && (m & 4) != 0);
    m = artery_bridge_poll_fd(a, 0, 0);
    CHECK(m >= 0 && (m & 4) != 0);
    CHECK(artery_bridge_close(a) == 0);
}

static void test_connect_paths(const char *base)
{
    CHECK(artery_bridge_connect(NULL) == -EINVAL);
    CHECK(artery_bridge_connect("") == -EINVAL);

    char long_path[200];
    memset(long_path, 'a', sizeof(long_path) - 1);
    long_path[0] = '/';
    long_path[sizeof(long_path) - 1] = '\0';
    CHECK(strlen(long_path) >= sizeof(((struct sockaddr_un *)0)->sun_path));
    CHECK(artery_bridge_connect(long_path) == -ENAMETOOLONG);

    char missing[256];
    snprintf(missing, sizeof(missing), "%s/does-not-exist.sock", base);
    int rc = artery_bridge_connect(missing);
    CHECK(rc == -ENOENT);

    char sockpath[256];
    snprintf(sockpath, sizeof(sockpath), "%s/listen.sock", base);
    unlink(sockpath);
    int srv = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    CHECK(srv >= 0);
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    CHECK(strlen(sockpath) < sizeof(addr.sun_path));
    memcpy(addr.sun_path, sockpath, strlen(sockpath) + 1);
    CHECK(bind(srv, (const struct sockaddr *)&addr, sizeof(addr)) == 0);
    CHECK(listen(srv, 4) == 0);

    int cli = artery_bridge_connect(sockpath);
    CHECK(cli >= 0);
    int fl = fcntl(cli, F_GETFL, 0);
    CHECK(fl >= 0 && (fl & O_NONBLOCK) != 0);
    int fdf = fcntl(cli, F_GETFD, 0);
    CHECK(fdf >= 0 && (fdf & FD_CLOEXEC) != 0);

    int conn = accept(srv, NULL, NULL);
    CHECK(conn >= 0);
    CHECK(artery_bridge_close(conn) == 0);
    CHECK(artery_bridge_close(cli) == 0);
    CHECK(close(srv) == 0);
    unlink(sockpath);
}

static void test_random_hex(void)
{
    char out[256];
    CHECK(artery_bridge_random_hex(4, NULL, 16) == -EINVAL);
    CHECK(artery_bridge_random_hex(4, out, 8) == -EINVAL);
    CHECK(artery_bridge_random_hex(0, out, 0) == -EINVAL);
    memset(out, 'x', sizeof(out));
    CHECK(artery_bridge_random_hex(0, out, 1) == 0);
    CHECK(out[0] == '\0');

    CHECK(artery_bridge_random_hex(100, out, sizeof(out)) == 0);
    CHECK(strlen(out) == 200);
    for (size_t i = 0; i < 200; i++) {
        char c = out[i];
        CHECK((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));
    }
    char out2[256];
    CHECK(artery_bridge_random_hex(100, out2, sizeof(out2)) == 0);
    CHECK(strcmp(out, out2) != 0);
}

static void test_private_dir_and_remove(const char *base)
{
    char out_path[512];
    CHECK(artery_bridge_private_dir(base, NULL, out_path, sizeof(out_path)) == -EINVAL);
    CHECK(artery_bridge_private_dir(base, "p", NULL, sizeof(out_path)) == -EINVAL);
    CHECK(artery_bridge_private_dir(base, "p", out_path, 0) == -EINVAL);
    CHECK(artery_bridge_private_dir("/tmp", "p", out_path, 8) == -ENAMETOOLONG);

    char nonexistent[512];
    snprintf(nonexistent, sizeof(nonexistent), "%s/no-such-base", base);
    CHECK(artery_bridge_private_dir(nonexistent, "p", out_path, sizeof(out_path)) == -ENOENT);

    char pbase[512];
    snprintf(pbase, sizeof(pbase), "%s/private", base);
    CHECK(mkdir(pbase, 0700) == 0);

    char paths[12][512];
    for (int i = 0; i < 12; i++) {
        CHECK(artery_bridge_private_dir(pbase, "dir", paths[i], sizeof(paths[i])) == 0);
        struct stat st;
        CHECK(lstat(paths[i], &st) == 0);
        CHECK(S_ISDIR(st.st_mode));
        CHECK((st.st_mode & 0777) == 0700);
        for (int j = 0; j < i; j++) {
            CHECK(strcmp(paths[i], paths[j]) != 0);
        }
    }
    for (int i = 0; i < 12; i++) {
        CHECK(artery_bridge_remove_dir_all(paths[i]) == 0);
        struct stat st;
        CHECK(lstat(paths[i], &st) != 0 && errno == ENOENT);
    }

    /* Null/empty base falls back to /tmp. */
    char tmp_dir[512];
    CHECK(artery_bridge_private_dir(NULL, "arbridge-asan", tmp_dir, sizeof(tmp_dir)) == 0);
    CHECK(strncmp(tmp_dir, "/tmp/arbridge-asan-", 19) == 0);
    CHECK(artery_bridge_remove_dir_all(tmp_dir) == 0);
    CHECK(artery_bridge_remove_dir_all(pbase) == 0);

    /* remove_dir_all: invalid/missing/file/symlink semantics. */
    CHECK(artery_bridge_remove_dir_all(NULL) == -EINVAL);
    CHECK(artery_bridge_remove_dir_all("") == -EINVAL);
    char gone[512];
    snprintf(gone, sizeof(gone), "%s/does-not-exist", base);
    CHECK(artery_bridge_remove_dir_all(gone) == 0);

    char file_path[512];
    snprintf(file_path, sizeof(file_path), "%s/plain-file", base);
    CHECK(write_file_bytes(file_path, "hello") == 0);
    CHECK(artery_bridge_remove_dir_all(file_path) == 0);
    struct stat st;
    CHECK(lstat(file_path, &st) != 0 && errno == ENOENT);

    /* Nested tree with file/dir symlinks: symlink targets must survive. */
    char tree[512];
    char sub[512];
    char leaf[512];
    char target[512];
    char target_file[512];
    char targetdir[512];
    char targetdir_file[512];
    char link_file[512];
    char link_dir[512];
    char sym_root[512];
    snprintf(tree, sizeof(tree), "%s/tree", base);
    snprintf(sub, sizeof(sub), "%s/sub", tree);
    snprintf(leaf, sizeof(leaf), "%s/sub/file.txt", tree);
    snprintf(target, sizeof(target), "%s/target.txt", base);
    snprintf(target_file, sizeof(target_file), "%s/keep-target-file", base);
    snprintf(targetdir, sizeof(targetdir), "%s/targetdir", base);
    snprintf(targetdir_file, sizeof(targetdir_file), "%s/targetdir/keep.txt", base);
    snprintf(link_file, sizeof(link_file), "%s/link-file", tree);
    snprintf(link_dir, sizeof(link_dir), "%s/link-dir", tree);
    snprintf(sym_root, sizeof(sym_root), "%s/sym-root", base);

    CHECK(mkdir(tree, 0700) == 0);
    CHECK(mkdir(sub, 0700) == 0);
    CHECK(write_file_bytes(leaf, "nested") == 0);
    CHECK(write_file_bytes(target_file, "keep1") == 0);
    CHECK(mkdir(targetdir, 0700) == 0);
    CHECK(write_file_bytes(targetdir_file, "keep2") == 0);
    CHECK(symlink(target_file, link_file) == 0);
    CHECK(symlink(targetdir, link_dir) == 0);
    CHECK(symlink(targetdir, sym_root) == 0);

    CHECK(artery_bridge_remove_dir_all(tree) == 0);
    CHECK(lstat(tree, &st) != 0 && errno == ENOENT);
    CHECK(lstat(target_file, &st) == 0 && S_ISREG(st.st_mode));
    CHECK(lstat(targetdir_file, &st) == 0 && S_ISREG(st.st_mode));

    /* Removing a symlink-to-directory removes the link, not the target tree. */
    CHECK(artery_bridge_remove_dir_all(sym_root) == 0);
    CHECK(lstat(sym_root, &st) != 0 && errno == ENOENT);
    CHECK(lstat(targetdir, &st) == 0 && S_ISDIR(st.st_mode));
    CHECK(lstat(targetdir_file, &st) == 0 && S_ISREG(st.st_mode));

    (void)target;
}

int main(void)
{
    char base[] = "/tmp/arbrXXXXXX";
    CHECK(mkdtemp(base) != NULL);
    struct stat st;
    CHECK(lstat(base, &st) == 0 && S_ISDIR(st.st_mode));

    test_socketpair_and_basic_io(base);
    test_write_batch_edges();
    test_read_chunk_edges();
    test_poll_fd_masks();
    test_connect_paths(base);
    test_random_hex();
    test_private_dir_and_remove(base);

    CHECK(artery_bridge_remove_dir_all(base) == 0);
    CHECK(lstat(base, &st) != 0 && errno == ENOENT);
    printf("c_artery_bridge_sys_asan: ALL TESTS PASSED\n");
    return 0;
}
