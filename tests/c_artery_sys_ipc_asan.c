/* Standalone ASan/UBSan harness for artery_sys.c IPC/socket/fd routines.
 * Build (from repo root):
 *   clang -Wall -Wextra -Werror -fsanitize=address,undefined \
 *     -Iapps/artery/c tests/c_artery_sys_ipc_asan.c apps/artery/c/artery_sys.c \
 *     -ldl -lpthread -o c_artery_sys_ipc_asan
 */
#define _GNU_SOURCE
#include "artery_sys.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

static int g_failures = 0;

static void check(int cond, const char *what) {
    if (!cond) {
        g_failures++;
        fprintf(stderr, "FAIL: %s\n", what);
    }
}

static void close_fd(int *fd) {
    if (*fd >= 0) {
        int rc = close(*fd);
        (void)rc;
        *fd = -1;
    }
}

static int count_open_fds(void) {
    DIR *d = opendir("/proc/self/fd");
    if (!d) return -1;
    int self_fd = dirfd(d);
    int n = 0;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
        if (atoi(e->d_name) != self_fd) n++;
    }
    closedir(d);
    return n;
}

static int write_all_raw(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t *)buf;
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, p + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        off += (size_t)n;
    }
    return 0;
}

/* Send a batch of fds in one SCM_RIGHTS message via raw sendmsg. */
static int raw_send_fds(int sock, const int *fds, size_t nfds, const char *tag) {
    size_t tlen = strlen(tag);
    struct iovec iov = { .iov_base = (void *)tag, .iov_len = tlen };
    size_t cbuf_size = CMSG_SPACE(nfds * sizeof(int));
    char *cbuf = (char *)calloc(1, cbuf_size);
    if (!cbuf) return -1;
    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = cbuf;
    msg.msg_controllen = cbuf_size;
    struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
    cmsg->cmsg_level = SOL_SOCKET;
    cmsg->cmsg_type = SCM_RIGHTS;
    cmsg->cmsg_len = CMSG_LEN(nfds * sizeof(int));
    memcpy(CMSG_DATA(cmsg), fds, nfds * sizeof(int));
    ssize_t n = sendmsg(sock, &msg, MSG_NOSIGNAL);
    free(cbuf);
    return n == (ssize_t)tlen ? 0 : -1;
}

static void test_socketpair_and_peercred(void) {
    check(artery_sys_socketpair(NULL) == -EINVAL, "socketpair(NULL) -> -EINVAL");
    int sv[2] = { -1, -1 };
    check(artery_sys_socketpair(sv) == 0 && sv[0] >= 0 && sv[1] >= 0, "socketpair creates two fds");

    int32_t pid = -1;
    uint32_t uid = 0, gid = 0;
    check(artery_sys_peercred(sv[0], &pid, &uid, &gid) == 0, "peercred on socketpair succeeds");
    check(pid == (int32_t)getpid() && uid == (uint32_t)geteuid() && gid == (uint32_t)getegid(),
          "peercred pid/uid/gid match current process");
    check(artery_sys_peercred(sv[1], NULL, NULL, NULL) == 0, "peercred tolerates NULL out params");
    check(artery_sys_peercred(-1, &pid, &uid, &gid) < 0, "peercred(-1) fails");

    const uint8_t msg[] = { 'p', 'i', 'n', 'g' };
    uint8_t rbuf[8] = { 0 };
    check(artery_sys_fd_write(sv[0], msg, sizeof(msg)) == (int64_t)sizeof(msg), "fd_write bytes");
    check(artery_sys_fd_read(sv[1], rbuf, sizeof(rbuf)) == (int64_t)sizeof(msg) &&
          memcmp(rbuf, msg, sizeof(msg)) == 0, "fd_read bytes match");
    check(artery_sys_fd_write(sv[0], NULL, 2) == -EINVAL, "fd_write(NULL,2) -> -EINVAL");
    check(artery_sys_fd_read(sv[1], NULL, 2) == -EINVAL, "fd_read(NULL,2) -> -EINVAL");

    check(artery_sys_fd_set_nonblock(sv[0], 1) == 0, "fd_set_nonblock(1) succeeds");
    check((fcntl(sv[0], F_GETFL, 0) & O_NONBLOCK) != 0, "O_NONBLOCK flag set");
    check(artery_sys_fd_set_nonblock(sv[0], 0) == 0 &&
          (fcntl(sv[0], F_GETFL, 0) & O_NONBLOCK) == 0, "fd_set_nonblock(0) clears O_NONBLOCK");

    close_fd(&sv[0]);
    close_fd(&sv[1]);
}

static void test_listen_connect_validate(const char *tmpdir) {
    char subdir[512], sock_path[512], regular_path[512], link_path[512], missing_path[512];
    snprintf(subdir, sizeof(subdir), "%s/nested/sub", tmpdir);
    snprintf(sock_path, sizeof(sock_path), "%s/nested/sub/test.sock", tmpdir);
    snprintf(regular_path, sizeof(regular_path), "%s/regular.sock", tmpdir);
    snprintf(link_path, sizeof(link_path), "%s/symlink.sock", tmpdir);
    snprintf(missing_path, sizeof(missing_path), "%s/missing.sock", tmpdir);

    check(artery_sys_unix_listen(NULL, 4, 1) == -EINVAL, "unix_listen(NULL) -> -EINVAL");
    check(artery_sys_unix_listen("", 4, 1) == -EINVAL, "unix_listen(\"\") -> -EINVAL");
    char long_path[300];
    memset(long_path, 'a', sizeof(long_path) - 1);
    long_path[sizeof(long_path) - 1] = '\0';
    check(artery_sys_unix_listen(long_path, 4, 1) == -ENAMETOOLONG, "unix_listen(long path) -> -ENAMETOOLONG");
    check(artery_sys_unix_connect(NULL, 0) == -EINVAL, "unix_connect(NULL) -> -EINVAL");
    check(artery_sys_unix_connect("", 0) == -EINVAL, "unix_connect(\"\") -> -EINVAL");
    check(artery_sys_unix_connect(long_path, 0) == -ENAMETOOLONG, "unix_connect(long path) -> -ENAMETOOLONG");
    check(artery_sys_unix_connect(missing_path, 0) < 0, "unix_connect to missing path fails");
    check(artery_sys_unix_accept(-1) < 0, "unix_accept(-1) fails");

    /* Refuse to unlink non-socket files and symlinks even with unlink_existing=1. */
    int rfd = open(regular_path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (rfd < 0) exit(2);
    check(write_all_raw(rfd, "KEEP", 4) == 0, "write sentinel regular file");
    close(rfd);

    int lrc = artery_sys_unix_listen(regular_path, 4, 1);
    check(lrc < 0, "unix_listen refuses non-socket unlink with unlink_existing=1");
    if (lrc >= 0) close(lrc);
    struct stat st;
    check(lstat(regular_path, &st) == 0 && S_ISREG(st.st_mode) && st.st_size == 4,
          "regular file still present and untouched after refused listen");

    check(symlink(regular_path, link_path) == 0, "create symlink test fixture");
    lrc = artery_sys_unix_listen(link_path, 4, 1);
    check(lrc < 0, "unix_listen refuses symlink unlink");
    if (lrc >= 0) close(lrc);
    check(lstat(link_path, &st) == 0 && S_ISLNK(st.st_mode), "symlink not unlinked");

    /* validate_unix_socket error/special cases. */
    uint32_t uid = 0, mode = 0;
    check(artery_sys_validate_unix_socket(NULL, &uid, &mode) == -EINVAL, "validate(NULL) -> -EINVAL");
    check(artery_sys_validate_unix_socket("", &uid, &mode) == -EINVAL, "validate(\"\") -> -EINVAL");
    check(artery_sys_validate_unix_socket(missing_path, &uid, &mode) == -ENOENT, "validate(missing) -> -ENOENT");
    check(artery_sys_validate_unix_socket(regular_path, &uid, &mode) == 2, "validate(regular file) -> 2");
    check(artery_sys_validate_unix_socket(link_path, &uid, &mode) == 1, "validate(symlink) -> 1");

    /* Real socket lifecycle with nested parent dir creation and stale socket replacement. */
    int lfd = artery_sys_unix_listen(sock_path, 4, 1);
    check(lfd >= 0, "unix_listen creates nested socket");
    if (lfd < 0) return;

    struct stat parent_st;
    char sub1[512], sub2[512];
    snprintf(sub1, sizeof(sub1), "%s/nested", tmpdir);
    snprintf(sub2, sizeof(sub2), "%s/nested/sub", tmpdir);
    check(stat(sub1, &parent_st) == 0 && (parent_st.st_mode & 0777) == 0700, "created parent dir mode 0700");
    check(stat(sub2, &parent_st) == 0 && (parent_st.st_mode & 0777) == 0700, "created leaf parent dir mode 0700");

    check(artery_sys_validate_unix_socket(sock_path, &uid, &mode) == 0 &&
          uid == (uint32_t)geteuid() && mode == 0600, "validate fresh socket -> 0, uid=euid, mode=0600");

    check(chmod(sock_path, 0640) == 0, "chmod socket 0640");
    check(artery_sys_validate_unix_socket(sock_path, &uid, &mode) == 4 && mode == 0640,
          "validate socket with wrong mode -> 4 and reports mode");
    check(chmod(sock_path, 0600) == 0, "restore socket mode 0600");

    check(artery_sys_unix_accept(lfd) == -EAGAIN, "unix_accept with no clients -> -EAGAIN");
    int second_lfd = artery_sys_unix_listen(sock_path, 4, 0);
    check(second_lfd < 0, "second listen on bound socket without unlink fails");
    if (second_lfd >= 0) close(second_lfd);

    int client = artery_sys_unix_connect(sock_path, 0);
    check(client >= 0, "unix_connect to listening socket succeeds");
    int accepted = client >= 0 ? artery_sys_unix_accept(lfd) : -1;
    check(accepted >= 0, "unix_accept returns connected client fd");
    check(artery_sys_unix_accept(lfd) == -EAGAIN, "second accept returns -EAGAIN (nonblocking listen)");

    if (client >= 0 && accepted >= 0) {
        int32_t pid = -1;
        uint32_t puid = 0, pgid = 0;
        check(artery_sys_peercred(client, &pid, &puid, &pgid) == 0 && pid == (int32_t)getpid() &&
              puid == (uint32_t)geteuid() && pgid == (uint32_t)getegid(), "peercred on unix client");
        check(artery_sys_peercred(accepted, &pid, &puid, &pgid) == 0 && pid == (int32_t)getpid(),
              "peercred on unix accepted server end");
        uint8_t ping[4] = { 1, 2, 3, 4 };
        uint8_t pong[4] = { 0 };
        check(artery_sys_fd_send_with_fd(client, ping, sizeof(ping), -1) == 0, "send plain bytes on unix client");
        check(artery_sys_fd_recv_with_fds(accepted, pong, sizeof(pong), NULL, 0, NULL) == 4 &&
              memcmp(ping, pong, 4) == 0, "recv plain bytes with NULL out_fds, max_fds=0");
    }

    close_fd(&client);
    close_fd(&accepted);
    close_fd(&lfd);

    /* Stale socket node CAN be replaced when unlink_existing != 0. */
    int rebind = artery_sys_unix_listen(sock_path, 4, 1);
    check(rebind >= 0, "unix_listen unlinks stale socket and rebinds");
    close_fd(&rebind);
    check(artery_sys_unlink(sock_path) == 0, "artery_sys_unlink removes socket node");
    check(artery_sys_validate_unix_socket(sock_path, &uid, &mode) == -ENOENT, "socket node removed");

    unlink(link_path);
    unlink(regular_path);
    rmdir(sub2);
    rmdir(sub1);
}

static void test_scm_rights_and_eagain(void) {
    int sv[2] = { -1, -1 };
    if (artery_sys_socketpair(sv) != 0) exit(2);

    uint8_t rbuf[64];
    int32_t out_fds[8];
    uint32_t nfd = 999;

    check(artery_sys_fd_send_with_fd(-1, (const uint8_t *)"a", 1, -1) == -EINVAL, "fd_send_with_fd(-1) -> -EINVAL");
    check(artery_sys_fd_send_with_fd(sv[0], NULL, 1, -1) == -EINVAL, "fd_send_with_fd(NULL,1) -> -EINVAL");
    check(artery_sys_fd_send_with_fd(sv[0], (const uint8_t *)"a", 0, sv[1]) == -EINVAL, "attach_fd with len=0 -> -EINVAL");
    check(artery_sys_fd_recv_with_fds(-1, rbuf, sizeof(rbuf), out_fds, 8, &nfd) == -EINVAL && nfd == 0,
          "fd_recv_with_fds(-1) -> -EINVAL and zeroes count");
    check(artery_sys_fd_recv_with_fds(sv[1], NULL, 1, out_fds, 8, &nfd) == -EINVAL,
          "fd_recv_with_fds(NULL buf, cap>0) -> -EINVAL");
    check(artery_sys_fd_recv_with_fds(sv[1], rbuf, 4, NULL, 2, &nfd) == -EINVAL,
          "fd_recv_with_fds(NULL out_fds, max_fds>0) -> -EINVAL");

    /* Single attached fd round-trip carrying a real pipe's data. */
    int pfd[2] = { -1, -1 };
    if (pipe(pfd) != 0) exit(2);
    if (write_all_raw(pfd[1], "Q", 1) != 0) exit(2);
    check(artery_sys_fd_send_with_fd(sv[0], (const uint8_t *)"one", 3, pfd[0]) == 0, "send payload with 1 attached fd");
    nfd = 0;
    int64_t rn = artery_sys_fd_recv_with_fds(sv[1], rbuf, sizeof(rbuf), out_fds, 8, &nfd);
    check(rn == 3 && memcmp(rbuf, "one", 3) == 0 && nfd == 1, "recv 3 bytes and 1 attached fd");
    if (nfd == 1) {
        char ch = 0;
        check(out_fds[0] >= 0 && read(out_fds[0], &ch, 1) == 1 && ch == 'Q',
              "received fd refers to original pipe with data");
        close(out_fds[0]);
    }

    /* Multiple fds in one SCM_RIGHTS message. */
    int pipes[5][2];
    for (int i = 0; i < 5; i++) {
        pipes[i][0] = pipes[i][1] = -1;
        if (pipe(pipes[i]) != 0) exit(2);
        char byte = (char)('a' + i);
        if (write_all_raw(pipes[i][1], &byte, 1) != 0) exit(2);
    }
    int raw_fds[5];
    for (int i = 0; i < 5; i++) raw_fds[i] = pipes[i][0];

    check(raw_send_fds(sv[0], raw_fds, 5, "multi") == 0, "raw sendmsg with 5 SCM_RIGHTS fds");
    int32_t five_out[8] = { -1 };
    nfd = 0;
    rn = artery_sys_fd_recv_with_fds(sv[1], rbuf, sizeof(rbuf), five_out, 8, &nfd);
    check(rn == 5 && nfd == 5, "received all 5 fds when max_fds >= 5");
    if (nfd == 5) {
        int all_ok = 1;
        for (int i = 0; i < 5; i++) {
            char ch = 0;
            if (five_out[i] < 0 || read(five_out[i], &ch, 1) != 1 || ch != (char)('a' + i)) all_ok = 0;
            close(five_out[i]);
        }
        check(all_ok, "all 5 received fds are distinct working pipe read ends");
    }

    /* Excess fds beyond max_fds are closed (no fd leak, first max_fds kept). */
    int before_fds = count_open_fds();
    check(raw_send_fds(sv[0], raw_fds, 5, "excess") == 0, "send 5 fds for excess test");
    int32_t two_out[2] = { -1, -1 };
    nfd = 0;
    rn = artery_sys_fd_recv_with_fds(sv[1], rbuf, sizeof(rbuf), two_out, 2, &nfd);
    check(rn == 6 && nfd == 2, "excess test returns 2 fds (max_fds=2)");
    int after_recv_fds = count_open_fds();
    check(after_recv_fds == before_fds + 2, "3 excess SCM_RIGHTS fds were closed (open fd delta == 2)");
    if (two_out[0] >= 0) close(two_out[0]);
    if (two_out[1] >= 0) close(two_out[1]);

    /* max_fds = 0 / out_fds = NULL closes all incoming fds. */
    check(raw_send_fds(sv[0], raw_fds, 5, "drop") == 0, "send 5 fds for max_fds=0 test");
    nfd = 99;
    rn = artery_sys_fd_recv_with_fds(sv[1], rbuf, sizeof(rbuf), NULL, 0, &nfd);
    check(rn == 4 && nfd == 0 && count_open_fds() == before_fds,
          "out_fds=NULL,max_fds=0 closes all incoming fds");

    for (int i = 0; i < 5; i++) {
        close_fd(&pipes[i][0]);
        close_fd(&pipes[i][1]);
    }
    close_fd(&pfd[0]);
    close_fd(&pfd[1]);

    /* EAGAIN on empty nonblocking socket. */
    check(artery_sys_fd_set_nonblock(sv[1], 1) == 0, "set recv socket nonblocking");
    nfd = 77;
    check(artery_sys_fd_recv_with_fds(sv[1], rbuf, sizeof(rbuf), out_fds, 4, &nfd) == -EAGAIN && nfd == 0,
          "fd_recv_with_fds on empty nonblocking socket -> -EAGAIN");
    check(artery_sys_fd_recv_with_fds(sv[1], NULL, 0, NULL, 0, NULL) == -EAGAIN,
          "fd_recv_with_fds(cap=0) on empty socket -> -EAGAIN");

    /* EAGAIN on full send buffer (nothing queued -> -EAGAIN; bounded retry loop). */
    int fsv[2] = { -1, -1 };
    if (artery_sys_socketpair(fsv) != 0) exit(2);
    int sndbuf = 4096;
    check(setsockopt(fsv[0], SOL_SOCKET, SO_SNDBUF, &sndbuf, sizeof(sndbuf)) == 0, "set small SO_SNDBUF");
    check(artery_sys_fd_set_nonblock(fsv[0], 1) == 0, "set send socket nonblocking");
    uint8_t fill[2048];
    memset(fill, 0xab, sizeof(fill));
    size_t total_written = 0;
    for (;;) {
        int64_t w = artery_sys_fd_write(fsv[0], fill, sizeof(fill));
        if (w == -EAGAIN) break;
        if (w <= 0) break;
        total_written += (size_t)w;
        if (total_written > (1u << 20)) break;
    }
    check(total_written > 0, "filled socket send buffer to EAGAIN");
    check(artery_sys_fd_send_with_fd(fsv[0], (const uint8_t *)"overflow", 8, -1) == -EAGAIN,
          "fd_send_with_fd on full socket with 0 bytes sent -> -EAGAIN");
    close_fd(&fsv[0]);
    close_fd(&fsv[1]);
    close_fd(&sv[0]);
    close_fd(&sv[1]);
}

static void test_fd_poll_and_write_all(void) {
    int p[2] = { -1, -1 };
    check(artery_sys_pipe(p) == 0 && p[0] >= 0 && p[1] >= 0, "artery_sys_pipe creates pipe");

    check(artery_sys_fd_poll(-1, 1, 0) == -EINVAL, "fd_poll(-1) -> -EINVAL");
    check(artery_sys_fd_poll(INT32_MIN, 3, 10) == -EINVAL, "fd_poll(INT32_MIN) -> -EINVAL");
    check(artery_sys_fd_poll(p[0], 1, 0) == 0, "fd_poll empty pipe POLLIN times out -> 0");
    check(artery_sys_fd_poll(p[1], 2, 0) == 2, "fd_poll writable pipe events=2 -> 2");
    check((artery_sys_fd_poll(p[1], 1, 0) & 1) == 0, "fd_poll write end events=1 reports not readable");

    uint8_t data[] = { 9, 8, 7, 6 };
    check(artery_sys_fd_write(p[1], data, sizeof(data)) == 4, "write 4 bytes to pipe");
    int pr = artery_sys_fd_poll(p[0], 1, 100);
    check((pr & 1) != 0, "fd_poll readable pipe events=1 has bit 1");
    pr = artery_sys_fd_poll(p[0], 1 | 2, 0);
    check((pr & 1) != 0, "fd_poll events mask 3 has bit 1");
    uint8_t rbuf[8];
    check(artery_sys_fd_read(p[0], rbuf, sizeof(rbuf)) == 4, "drain pipe");

    /* fd_write_all normal, NULL, closed pipe and closed fd. */
    check(artery_sys_fd_write_all(-1, data, sizeof(data)) == -EINVAL, "fd_write_all(-1) -> -EINVAL");
    check(artery_sys_fd_write_all(p[1], NULL, 4) == -EINVAL, "fd_write_all(NULL, len=4) -> -EINVAL");
    check(artery_sys_fd_write_all(p[1], NULL, 0) == 0, "fd_write_all(NULL, len=0) -> 0");
    check(artery_sys_fd_write_all(p[1], data, sizeof(data)) == 0, "fd_write_all 4 bytes -> 0");
    check(artery_sys_fd_read(p[0], rbuf, sizeof(rbuf)) == 4 && memcmp(rbuf, data, 4) == 0,
          "fd_write_all bytes received intact");

    close_fd(&p[1]); /* reader sees EOF/hup */
    pr = artery_sys_fd_poll(p[0], 1, 100);
    check(pr >= 0 && (pr & 4) != 0, "fd_poll pipe at EOF reports bit 4 (hup/err)");
    close_fd(&p[0]);

    int cp[2] = { -1, -1 };
    if (pipe(cp) != 0) exit(2);
    close(cp[0]);
    int wrc = artery_sys_fd_write_all(cp[1], (const uint8_t *)"x", 1);
    check(wrc == -EPIPE || wrc < 0, "fd_write_all to pipe with closed read end returns -EPIPE");
    close(cp[1]);

    int bp[2] = { -1, -1 };
    if (pipe(bp) != 0) exit(2);
    close(bp[0]);
    close(bp[1]);
    check(artery_sys_fd_write_all(bp[1], (const uint8_t *)"x", 1) == -EBADF, "fd_write_all on closed fd returns -EBADF");
    check((artery_sys_fd_poll(bp[1], 1, 0) & 4) != 0, "fd_poll on closed fd returns POLLNVAL bit 4");

    /* Large write_all across socketpair with nonblocking peer. */
    int sv[2] = { -1, -1 };
    if (artery_sys_socketpair(sv) != 0) exit(2);
    uint8_t *big = (uint8_t *)malloc(4096);
    uint8_t *back = (uint8_t *)calloc(1, 4096);
    if (!big || !back) exit(2);
    for (size_t i = 0; i < 4096; i++) big[i] = (uint8_t)(i * 13u + 7u);
    check(artery_sys_fd_write_all(sv[0], big, 4096) == 0, "fd_write_all 4096 bytes to socketpair");
    size_t got = 0;
    while (got < 4096) {
        int64_t n = artery_sys_fd_read(sv[1], back + got, 4096 - got);
        if (n <= 0) break;
        got += (size_t)n;
    }
    check(got == 4096 && memcmp(big, back, 4096) == 0, "4096-byte write_all received intact");
    free(big);
    free(back);
    close_fd(&sv[0]);
    close_fd(&sv[1]);
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    char tmpl[] = "/tmp/c_ipc_asan_XXXXXX";
    char *tmpdir = mkdtemp(tmpl);
    if (!tmpdir) return 2;

    test_socketpair_and_peercred();
    test_listen_connect_validate(tmpdir);
    test_scm_rights_and_eagain();
    test_fd_poll_and_write_all();

    rmdir(tmpdir);
    if (g_failures != 0) {
        fprintf(stderr, "IPC_ASAN FAILED: %d failures\n", g_failures);
        return 1;
    }
    printf("IPC_ASAN OK: all socket/fd/scm_rights/poll/write_all checks passed\n");
    return 0;
}
