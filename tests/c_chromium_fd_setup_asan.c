/* SPDX-License-Identifier: MIT
 *
 * Standalone ASan/UBSan test harness for apps/artery_shell_chromium/c/fd_setup.c.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

int artery_chromium_pipe_cloexec(int *out_read, int *out_write);
int artery_chromium_is_devtools_fd(int fd);
int artery_chromium_move_wayland_socket(int orig_fd);
int artery_chromium_enter_devtools_fds(int child_read, int child_write);
int artery_chromium_spawn(
    const char *binary,
    char *const argv[],
    int orig_wayland_fd,
    int32_t *out_pid,
    int *out_write_fd,
    int *out_read_fd);
int artery_chromium_write_cdp(int write_fd, const uint8_t *buf, size_t len);
int64_t artery_chromium_read_cdp(int read_fd, uint8_t *buf, size_t cap);
int artery_chromium_stop(int32_t pid, int write_fd, int read_fd, int grace_ms);
int artery_chromium_parse_wayland_fd(const char *env_val);
int artery_chromium_spawn_flat(
    const char *binary,
    const uint8_t *args_nul,
    size_t args_len,
    int orig_wayland_fd,
    int32_t *out_pid,
    int *out_write_fd,
    int *out_read_fd);
int artery_chromium_poll_two(int fd_a, int fd_b, int timeout_ms);

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

static void test_pipe_and_fd_predicates(void)
{
    int a = -1;
    int b = -1;
    CHECK(artery_chromium_pipe_cloexec(NULL, &b) == -EINVAL);
    CHECK(artery_chromium_pipe_cloexec(&a, NULL) == -EINVAL);
    CHECK(artery_chromium_pipe_cloexec(&a, &b) == 0);
    CHECK(a >= 0 && b >= 0 && a != b);

    int fa = fcntl(a, F_GETFD, 0);
    int fb = fcntl(b, F_GETFD, 0);
    CHECK(fa >= 0 && (fa & FD_CLOEXEC) != 0);
    CHECK(fb >= 0 && (fb & FD_CLOEXEC) != 0);

    const uint8_t msg[] = {0x11, 0x22, 0x33};
    CHECK(write(b, msg, sizeof(msg)) == (ssize_t)sizeof(msg));
    uint8_t buf[8];
    ssize_t n = read(a, buf, sizeof(buf));
    CHECK(n == (ssize_t)sizeof(msg));
    CHECK(memcmp(buf, msg, sizeof(msg)) == 0);
    CHECK(close(a) == 0);
    CHECK(close(b) == 0);

    CHECK(artery_chromium_is_devtools_fd(3) == 1);
    CHECK(artery_chromium_is_devtools_fd(4) == 1);
    CHECK(artery_chromium_is_devtools_fd(-1) == 0);
    CHECK(artery_chromium_is_devtools_fd(0) == 0);
    CHECK(artery_chromium_is_devtools_fd(1) == 0);
    CHECK(artery_chromium_is_devtools_fd(2) == 0);
    CHECK(artery_chromium_is_devtools_fd(5) == 0);
    CHECK(artery_chromium_is_devtools_fd(100) == 0);
}

static void test_move_wayland_socket(void)
{
    CHECK(artery_chromium_move_wayland_socket(-1) == -EINVAL);
    CHECK(artery_chromium_move_wayland_socket(99999) == -EBADF);

    int p[2];
    CHECK(pipe(p) == 0);
    int moved = artery_chromium_move_wayland_socket(p[0]);
    CHECK(moved >= 5);
    CHECK(moved != p[0] && moved != p[1]);
    int fdf = fcntl(moved, F_GETFD, 0);
    CHECK(fdf >= 0 && (fdf & FD_CLOEXEC) == 0);

    const uint8_t byte = 0x7e;
    CHECK(write(p[1], &byte, 1) == 1);
    uint8_t got = 0;
    CHECK(read(moved, &got, 1) == 1);
    CHECK(got == byte);

    CHECK(close(moved) == 0);
    CHECK(close(p[0]) == 0);
    CHECK(close(p[1]) == 0);
}

static void check_enter_devtools_case(int swap)
{
    int p2c[2];
    int c2p[2];
    CHECK(pipe(p2c) == 0);
    CHECK(pipe(c2p) == 0);

    pid_t pid = fork();
    CHECK(pid >= 0);
    if (pid == 0) {
        if (swap) {
            /* Put the read source on fd 4 and the write source on fd 3 so a
             * naive dup2 ordering would clobber one of them. */
            int rsrc = fcntl(p2c[0], F_DUPFD_CLOEXEC, 10);
            int wsrc = fcntl(c2p[1], F_DUPFD_CLOEXEC, 10);
            if (rsrc < 0 || wsrc < 0) {
                _exit(2);
            }
            close(p2c[0]);
            close(p2c[1]);
            close(c2p[0]);
            close(c2p[1]);
            if (dup2(rsrc, 4) < 0 || dup2(wsrc, 3) < 0) {
                _exit(2);
            }
            close(rsrc);
            close(wsrc);
            if (artery_chromium_enter_devtools_fds(4, 3) != 0) {
                _exit(3);
            }
        } else {
            close(p2c[1]);
            close(c2p[0]);
            if (artery_chromium_enter_devtools_fds(p2c[0], c2p[1]) != 0) {
                _exit(3);
            }
        }

        struct pollfd pf;
        pf.fd = 3;
        pf.events = POLLIN;
        pf.revents = 0;
        int pr = poll(&pf, 1, 2000);
        if (pr != 1 || (pf.revents & POLLIN) == 0) {
            _exit(4);
        }
        char buf[32];
        ssize_t n = read(3, buf, sizeof(buf) - 1);
        if (n <= 0) {
            _exit(5);
        }
        buf[n] = '!';
        ssize_t w = write(4, buf, (size_t)n + 1);
        if (w != n + 1) {
            _exit(6);
        }
        close(3);
        close(4);
        _exit(0);
    }

    close(p2c[0]);
    close(c2p[1]);

    const char ping[] = "ping";
    CHECK(write(p2c[1], ping, 4) == 4);
    CHECK(close(p2c[1]) == 0);

    struct pollfd rp;
    rp.fd = c2p[0];
    rp.events = POLLIN;
    rp.revents = 0;
    int pr = poll(&rp, 1, 3000);
    if (pr != 1) {
        kill(pid, SIGKILL);
        int st = 0;
        (void)waitpid(pid, &st, 0);
        CHECK(pr == 1);
    }
    char reply[32];
    ssize_t rn = read(c2p[0], reply, sizeof(reply));
    CHECK(close(c2p[0]) == 0);

    int status = 0;
    CHECK(waitpid(pid, &status, 0) == pid);
    CHECK(WIFEXITED(status));
    CHECK(WEXITSTATUS(status) == 0);
    CHECK(rn == 5);
    CHECK(memcmp(reply, "ping!", 5) == 0);
}

static void test_enter_devtools_fds(void)
{
    CHECK(artery_chromium_enter_devtools_fds(-1, -1) == -EBADF);
    check_enter_devtools_case(0);
    check_enter_devtools_case(1);
}

static void test_parse_wayland_fd(void)
{
    CHECK(artery_chromium_parse_wayland_fd(NULL) == -1);
    CHECK(artery_chromium_parse_wayland_fd("") == -1);
    CHECK(artery_chromium_parse_wayland_fd("0") == 0);
    CHECK(artery_chromium_parse_wayland_fd("3") == 3);
    CHECK(artery_chromium_parse_wayland_fd("17") == 17);
    CHECK(artery_chromium_parse_wayland_fd("1000000") == 1000000);
    CHECK(artery_chromium_parse_wayland_fd("1000001") == -1);
    CHECK(artery_chromium_parse_wayland_fd("-1") == -1);
    CHECK(artery_chromium_parse_wayland_fd("-999") == -1);
    CHECK(artery_chromium_parse_wayland_fd("999999999999999999999999") == -1);
    CHECK(artery_chromium_parse_wayland_fd("abc") == -1);
    CHECK(artery_chromium_parse_wayland_fd("12x") == -1);
    CHECK(artery_chromium_parse_wayland_fd("12 ") == -1);
    CHECK(artery_chromium_parse_wayland_fd("0x10") == -1);

    /* Leading '+' and whitespace: must not crash; hardened revisions reject
     * them while the legacy strtol path accepts them. */
    int plus = artery_chromium_parse_wayland_fd("+7");
    CHECK(plus == 7 || plus == -1);
    int space = artery_chromium_parse_wayland_fd(" 7");
    CHECK(space == 7 || space == -1);
}

static void test_cdp_io(void)
{
    int p[2];
    CHECK(pipe(p) == 0);
    const uint8_t payload[] = "{\"id\":1,\"method\":\"Runtime.enable\"}";
    CHECK(artery_chromium_write_cdp(-1, payload, sizeof(payload) - 1) == -EINVAL);
    CHECK(artery_chromium_write_cdp(p[1], NULL, 1) == -EINVAL);
    CHECK(artery_chromium_write_cdp(p[1], payload, sizeof(payload) - 1) == 0);

    uint8_t buf[128];
    int64_t n = artery_chromium_read_cdp(p[0], buf, sizeof(buf));
    CHECK(n == (int64_t)sizeof(payload));
    CHECK(memcmp(buf, payload, sizeof(payload)) == 0);
    CHECK(buf[sizeof(payload) - 1] == '\0');

    /* Zero-length payload writes only the NUL terminator. */
    CHECK(artery_chromium_write_cdp(p[1], NULL, 0) == 0);
    n = artery_chromium_read_cdp(p[0], buf, sizeof(buf));
    CHECK(n == 1);
    CHECK(buf[0] == '\0');

    CHECK(artery_chromium_read_cdp(-1, buf, sizeof(buf)) == -EINVAL);
    CHECK(artery_chromium_read_cdp(p[0], NULL, sizeof(buf)) == -EINVAL);
    CHECK(artery_chromium_read_cdp(p[0], buf, 0) == -EINVAL);

    /* Embedded NUL: either rejected up-front or treated as opaque bytes + NUL. */
    const uint8_t nul_payload[] = {'a', '\0', 'b'};
    int fd_flags = fcntl(p[0], F_GETFL, 0);
    CHECK(fd_flags >= 0);
    CHECK(fcntl(p[0], F_SETFL, fd_flags | O_NONBLOCK) == 0);
    int rc = artery_chromium_write_cdp(p[1], nul_payload, sizeof(nul_payload));
    if (rc == 0) {
        uint8_t got[8];
        ssize_t rn = read(p[0], got, sizeof(got));
        CHECK(rn == 4);
        CHECK(got[0] == 'a' && got[1] == '\0' && got[2] == 'b' && got[3] == '\0');
    } else {
        CHECK(rc == -EINVAL);
        uint8_t got[8];
        ssize_t rn = read(p[0], got, sizeof(got));
        CHECK(rn < 0 && (errno == EAGAIN || errno == EWOULDBLOCK));
    }
    CHECK(close(p[0]) == 0);

    /* Writing to a pipe with no reader reports -EPIPE (SIGPIPE ignored). */
    CHECK(artery_chromium_write_cdp(p[1], payload, 1) == -EPIPE);
    CHECK(close(p[1]) == 0);

    /* EOF and EBADF on read_cdp. */
    CHECK(pipe(p) == 0);
    CHECK(close(p[1]) == 0);
    n = artery_chromium_read_cdp(p[0], buf, sizeof(buf));
    CHECK(n == 0);
    CHECK(close(p[0]) == 0);
    n = artery_chromium_read_cdp(p[0], buf, sizeof(buf));
    CHECK(n == -EBADF);
}

static void test_spawn_flat(void)
{
    int32_t pid = 0;
    int wfd = -1;
    int rfd = -1;
    CHECK(artery_chromium_spawn_flat(NULL, NULL, 0, -1, &pid, &wfd, &rfd) == -EINVAL);
    CHECK(artery_chromium_spawn_flat("", NULL, 0, -1, &pid, &wfd, &rfd) == -EINVAL);

    /* NULL args and explicit empty args: execvp resolves "true" via PATH. */
    CHECK(artery_chromium_spawn_flat("true", NULL, 0, -1, &pid, &wfd, &rfd) == 0);
    CHECK(pid > 0 && wfd >= 0 && rfd >= 0);
    CHECK(close(wfd) == 0);
    CHECK(close(rfd) == 0);
    int status = 0;
    CHECK(waitpid((pid_t)pid, &status, 0) == (pid_t)pid);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);

    static const uint8_t empty_args[] = {'\0'};
    CHECK(artery_chromium_spawn_flat("true", empty_args, 0, -1, &pid, &wfd, &rfd) == 0);
    CHECK(close(wfd) == 0);
    CHECK(close(rfd) == 0);
    CHECK(waitpid((pid_t)pid, &status, 0) == (pid_t)pid);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);

    /* Flat argument decoding with an exit code check. */
    static const uint8_t exit7_args[] = "-c\0exit 7\0";
    CHECK(artery_chromium_spawn_flat("/bin/sh", exit7_args, sizeof(exit7_args) - 1, -1,
        &pid, &wfd, &rfd) == 0);
    CHECK(close(wfd) == 0);
    CHECK(close(rfd) == 0);
    CHECK(waitpid((pid_t)pid, &status, 0) == (pid_t)pid);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 7);

    /* Argument buffer without a trailing NUL must still terminate cleanly. */
    static const uint8_t exit0_args[] = "-c\0exit 0";
    CHECK(artery_chromium_spawn_flat("/bin/sh", exit0_args, sizeof(exit0_args) - 1, -1,
        &pid, &wfd, &rfd) == 0);
    CHECK(close(wfd) == 0);
    CHECK(close(rfd) == 0);
    CHECK(waitpid((pid_t)pid, &status, 0) == (pid_t)pid);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);

    /* End-to-end fd 3/4 wiring through spawn_flat + O_NONBLOCK read end. */
    static const uint8_t cat_args[] = "-c\0cat <&3 >&4\0";
    CHECK(artery_chromium_spawn_flat("/bin/sh", cat_args, sizeof(cat_args) - 1, -1,
        &pid, &wfd, &rfd) == 0);
    CHECK(pid > 0 && wfd >= 0 && rfd >= 0);
    int fl = fcntl(rfd, F_GETFL, 0);
    CHECK(fl >= 0 && (fl & O_NONBLOCK) != 0);

    const uint8_t payload[] = "{\"id\":42}";
    CHECK(artery_chromium_write_cdp(wfd, payload, sizeof(payload) - 1) == 0);
    CHECK(close(wfd) == 0);

    uint8_t got[64];
    size_t off = 0;
    for (int i = 0; i < 100 && off < sizeof(payload); i++) {
        int64_t n = artery_chromium_read_cdp(rfd, got + off, sizeof(got) - off);
        if (n > 0) {
            off += (size_t)n;
            continue;
        }
        if (n == 0) {
            break;
        }
        CHECK(n == -EAGAIN || n == -EWOULDBLOCK);
        struct pollfd pf;
        pf.fd = rfd;
        pf.events = POLLIN;
        pf.revents = 0;
        int pr = poll(&pf, 1, 500);
        if (pr <= 0) {
            break;
        }
    }
    CHECK(close(rfd) == 0);
    CHECK(waitpid((pid_t)pid, &status, 0) == (pid_t)pid);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
    CHECK(off == sizeof(payload));
    CHECK(memcmp(got, payload, sizeof(payload)) == 0);
}

static void test_poll_two(void)
{
    int p1[2];
    int p2[2];
    CHECK(pipe(p1) == 0);
    CHECK(pipe(p2) == 0);

    /* Timeout on idle fds. */
    CHECK(artery_chromium_poll_two(p1[0], p2[0], 20) == 0);

    /* Readability bits. */
    CHECK(write(p1[1], "x", 1) == 1);
    int m = artery_chromium_poll_two(p1[0], p2[0], 200);
    CHECK(m >= 0 && (m & 1) != 0 && (m & 2) == 0 && (m & 4) == 0 && (m & 8) == 0);
    uint8_t tmp;
    CHECK(read(p1[0], &tmp, 1) == 1);

    CHECK(write(p2[1], "y", 1) == 1);
    m = artery_chromium_poll_two(p1[0], p2[0], 200);
    CHECK(m >= 0 && (m & 2) != 0);
    CHECK(read(p2[0], &tmp, 1) == 1);

    /* HUP on first fd. */
    CHECK(close(p1[1]) == 0);
    m = artery_chromium_poll_two(p1[0], p2[0], 200);
    CHECK(m >= 0 && (m & 4) != 0);

    /* Invalid descriptors surface POLLNVAL error bits, not a hang/crash. */
    m = artery_chromium_poll_two(99999, 99999, 0);
    CHECK(m >= 0 && (m & 4) != 0 && (m & 8) != 0);
    m = artery_chromium_poll_two(p2[0], 99999, 0);
    CHECK(m >= 0 && (m & 8) != 0);

    CHECK(close(p1[0]) == 0);
    CHECK(close(p2[0]) == 0);
    CHECK(close(p2[1]) == 0);
}

static void test_stop(void)
{
    int p[2];
    CHECK(pipe(p) == 0);
    CHECK(artery_chromium_stop(0, p[0], p[1], 0) == 0);
    CHECK(fcntl(p[0], F_GETFD, 0) < 0 && errno == EBADF);
    CHECK(fcntl(p[1], F_GETFD, 0) < 0 && errno == EBADF);

    /* Already-exiting child: status is returned verbatim. */
    pid_t pid = fork();
    CHECK(pid >= 0);
    if (pid == 0) {
        _exit(7);
    }
    int status = artery_chromium_stop((int32_t)pid, -1, -1, 1000);
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 7);

    /* Child that does not exit is SIGKILLed after the grace period. */
    pid = fork();
    CHECK(pid >= 0);
    if (pid == 0) {
        signal(SIGTERM, SIG_IGN);
        for (;;) {
            pause();
        }
    }
    status = artery_chromium_stop((int32_t)pid, -1, -1, 150);
    CHECK(WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL);

    /* Reaped/unknown pid reports ECHILD from waitpid. */
    int bogus = artery_chromium_stop(2000000000, -1, -1, 50);
    CHECK(bogus == -ECHILD);
}

int main(void)
{
    /* write_cdp() uses plain write(2); keep closed-peer tests from killing us. */
    signal(SIGPIPE, SIG_IGN);

    test_pipe_and_fd_predicates();
    test_move_wayland_socket();
    test_enter_devtools_fds();
    test_parse_wayland_fd();
    test_cdp_io();
    test_spawn_flat();
    test_poll_two();
    test_stop();
    printf("c_chromium_fd_setup_asan: ALL TESTS PASSED\n");
    return 0;
}
