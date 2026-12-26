#define _POSIX_C_SOURCE 200809L
#include "vein_session_udev.h"

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int g_failures = 0;

#define EXPECT_I64(expr, want)                                                 \
    do {                                                                       \
        int64_t got_ = (int64_t)(expr);                                        \
        int64_t want_ = (int64_t)(want);                                       \
        if (got_ != want_) {                                                   \
            fprintf(stderr, "FAIL %s:%d: %s = %lld, want %lld\n",              \
                    __FILE__, __LINE__, #expr, (long long)got_,                \
                    (long long)want_);                                         \
            g_failures++;                                                      \
        }                                                                      \
    } while (0)

#define EXPECT_TRUE(expr)                                                      \
    do {                                                                       \
        if (!(expr)) {                                                         \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #expr);    \
            g_failures++;                                                      \
        }                                                                      \
    } while (0)

static volatile sig_atomic_t g_sigpipe_seen = 0;

static void on_sigpipe(int sig) {
    g_sigpipe_seen = 1;
    (void)sig;
}

static void check_socketpair_flags(const char *tag, int32_t fd) {
    int fdfl = fcntl(fd, F_GETFD);
    if (fdfl < 0 || (fdfl & FD_CLOEXEC) == 0) {
        fprintf(stderr, "FAIL: %s: FD_CLOEXEC missing on fd %d (F_GETFD=%d)\n",
                tag, fd, fdfl);
        g_failures++;
    }
    int fl = fcntl(fd, F_GETFL);
    if (fl < 0 || (fl & O_NONBLOCK) == 0) {
        fprintf(stderr, "FAIL: %s: O_NONBLOCK missing on fd %d (F_GETFL=%d)\n",
                tag, fd, fl);
        g_failures++;
    }
}

static void make_socketpair(int32_t *out_a, int32_t *out_b) {
    int32_t f0 = -1, f1 = -1;
    EXPECT_I64(vein_seat_socketpair_unix(&f0, &f1), 0);
    EXPECT_TRUE(f0 >= 0 && f1 >= 0);
    *out_a = f0;
    *out_b = f1;
}

static void test_socketpair_helper(void) {
    int32_t f0 = -1, f1 = -1;

    EXPECT_I64(vein_seat_socketpair_unix(NULL, &f1), -EINVAL);
    EXPECT_I64(vein_seat_socketpair_unix(&f0, NULL), -EINVAL);
    EXPECT_I64(vein_seat_socketpair_unix(NULL, NULL), -EINVAL);

    f0 = -1;
    f1 = -1;
    EXPECT_I64(vein_seat_socketpair_unix(&f0, &f1), 0);
    EXPECT_TRUE(f0 >= 0 && f1 >= 0);
    if (f0 >= 0) check_socketpair_flags("vein_seat_socketpair_unix fd0", f0);
    if (f1 >= 0) check_socketpair_flags("vein_seat_socketpair_unix fd1", f1);
    vein_seat_fd_close(f0);
    vein_seat_fd_close(f1);
}

static void test_fd_close_helper(void) {
    int32_t a, b;
    make_socketpair(&a, &b);
    if (a >= 0) {
        vein_seat_fd_close(a);
        errno = 0;
        int r = fcntl(a, F_GETFD);
        int e = errno;
        EXPECT_I64(r, -1);
        EXPECT_I64(e, EBADF);
    }
    vein_seat_fd_close(b);
    vein_seat_fd_close(-1);
}

static void test_fd_read_write(void) {
    int32_t a, b;
    uint8_t buf[64];
    const uint8_t msg[] = "hello vein";

    /* EAGAIN -> 0 on an empty non-blocking socket. */
    make_socketpair(&a, &b);
    memset(buf, 0, sizeof(buf));
    EXPECT_I64(vein_seat_fd_read(a, buf, sizeof(buf)), 0);
    vein_seat_fd_close(a);
    vein_seat_fd_close(b);

    /* Round-trip payload. */
    make_socketpair(&a, &b);
    EXPECT_I64(vein_seat_fd_write(a, msg, sizeof(msg) - 1u),
               (int64_t)(sizeof(msg) - 1u));
    memset(buf, 0, sizeof(buf));
    EXPECT_I64(vein_seat_fd_read(b, buf, sizeof(buf)),
               (int64_t)(sizeof(msg) - 1u));
    EXPECT_TRUE(memcmp(buf, msg, sizeof(msg) - 1u) == 0);
    vein_seat_fd_close(a);
    vein_seat_fd_close(b);

    /* EAGAIN -> 0 on a full write side. */
    make_socketpair(&a, &b);
    uint8_t chunk[65536];
    memset(chunk, 0x5a, sizeof(chunk));
    int saw_zero = 0;
    for (int i = 0; i < 1024; i++) {
        int32_t n = vein_seat_fd_write(a, chunk, sizeof(chunk));
        if (n == 0) {
            saw_zero = 1;
            break;
        }
        if (n < 0) {
            EXPECT_I64(n, 0);
            break;
        }
    }
    EXPECT_TRUE(saw_zero);
    vein_seat_fd_close(a);
    vein_seat_fd_close(b);

    /* Peer closed -> read returns -EPIPE. */
    make_socketpair(&a, &b);
    vein_seat_fd_close(b);
    memset(buf, 0, sizeof(buf));
    EXPECT_I64(vein_seat_fd_read(a, buf, sizeof(buf)), -EPIPE);
    vein_seat_fd_close(a);

    /* Peer closed -> MSG_NOSIGNAL write returns -EPIPE and raises no SIGPIPE. */
    make_socketpair(&a, &b);
    vein_seat_fd_close(b);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_sigpipe;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    EXPECT_I64(sigaction(SIGPIPE, &sa, NULL), 0);
    g_sigpipe_seen = 0;
    const uint8_t one = 0x41;
    EXPECT_I64(vein_seat_fd_write(a, &one, 1u), -EPIPE);
    EXPECT_I64((int64_t)g_sigpipe_seen, 0);
    vein_seat_fd_close(a);

    /* Invalid fd / NULL buffer with positive length -> -EINVAL. */
    make_socketpair(&a, &b);
    memset(buf, 0, sizeof(buf));
    EXPECT_I64(vein_seat_fd_read(-1, buf, sizeof(buf)), -EINVAL);
    EXPECT_I64(vein_seat_fd_read(a, NULL, sizeof(buf)), -EINVAL);
    EXPECT_I64(vein_seat_fd_write(-1, msg, sizeof(msg) - 1u), -EINVAL);
    EXPECT_I64(vein_seat_fd_write(a, NULL, 1u), -EINVAL);
    vein_seat_fd_close(a);
    vein_seat_fd_close(b);
}

static void test_invalid_seat_and_monitor_ids(void) {
    static const uint64_t bad_ids[] = {
        0u, 1u, 16u, 17u, UINT64_MAX
    };
    uint8_t name_buf[64];

    for (size_t i = 0; i < sizeof(bad_ids) / sizeof(bad_ids[0]); i++) {
        uint64_t id = bad_ids[i];
        int32_t out_fd = 123;
        int32_t out_dev_id = -1;
        VeinSeatEvent sev;
        VeinUdevEvent uev;
        memset(&sev, 0, sizeof(sev));
        memset(&uev, 0, sizeof(uev));
        memset(name_buf, 0, sizeof(name_buf));

        vein_seat_close(id);
        EXPECT_I64(vein_seat_get_fd(id), -1);
        EXPECT_I64(vein_seat_dispatch(id, 0), -1);
        EXPECT_I64(vein_seat_switch_session(id, 1), -1);
        EXPECT_I64(vein_seat_open_device(id, "/dev/null", &out_fd), -EINVAL);
        EXPECT_I64(vein_seat_open_device(id, "/dev/null", NULL), -EINVAL);
        EXPECT_I64(vein_seat_close_device(id, 0), -EINVAL);
        EXPECT_I64(vein_seat_close_device(id, -1), -EINVAL);
        EXPECT_I64(vein_seat_pop_event(id, &sev), -1);
        EXPECT_I64(vein_seat_pop_event(id, NULL), -1);
        EXPECT_I64(vein_seat_name(id, name_buf, sizeof(name_buf)), -1);
        EXPECT_I64(vein_seat_name(id, NULL, sizeof(name_buf)), -1);
        EXPECT_I64(vein_seat_is_active(id), 0);
        EXPECT_I64(vein_seat_open_restricted_internal(
                       id, "/dev/null", &out_fd, &out_dev_id), -EINVAL);
        EXPECT_I64(vein_seat_open_restricted_internal(
                       id, "/dev/null", NULL, NULL), -EINVAL);
        EXPECT_I64(vein_seat_close_restricted_internal(id, 0), -EINVAL);

        vein_udev_monitor_close(id);
        EXPECT_I64(vein_udev_monitor_get_fd(id), -1);
        EXPECT_I64(vein_udev_monitor_pop_event(id, &uev), -1);
        EXPECT_I64(vein_udev_monitor_pop_event(id, NULL), -1);
    }
}

static void test_udev_enum_guards(void) {
    VeinUdevDevice devs[4];
    memset(devs, 0, sizeof(devs));

    EXPECT_I64(vein_udev_enum_drm(NULL, 4u), 0);
    EXPECT_I64(vein_udev_enum_drm(devs, 0u), 0);
    EXPECT_I64(vein_udev_enum_drm(NULL, 0u), 0);
    EXPECT_I64(vein_udev_enum_input(NULL, 4u), 0);
    EXPECT_I64(vein_udev_enum_input(devs, 0u), 0);
    EXPECT_I64(vein_udev_enum_input(NULL, 0u), 0);

    int32_t rc = vein_udev_enum_drm(devs, 4u);
    EXPECT_TRUE(rc >= 0 && rc <= 4);
    for (int32_t i = 0; i < rc; i++) {
        EXPECT_TRUE(devs[i].kind == VEIN_UDEV_DEV_DRM);
        EXPECT_TRUE(memchr(devs[i].devnode, '\0', sizeof(devs[i].devnode)) != NULL);
        EXPECT_TRUE(memchr(devs[i].sysname, '\0', sizeof(devs[i].sysname)) != NULL);
        EXPECT_TRUE(memchr(devs[i].syspath, '\0', sizeof(devs[i].syspath)) != NULL);
    }

    memset(devs, 0, sizeof(devs));
    rc = vein_udev_enum_input(devs, 4u);
    EXPECT_TRUE(rc >= 0 && rc <= 4);
    for (int32_t i = 0; i < rc; i++) {
        EXPECT_TRUE(devs[i].kind == VEIN_UDEV_DEV_INPUT);
        EXPECT_TRUE(memchr(devs[i].devnode, '\0', sizeof(devs[i].devnode)) != NULL);
        EXPECT_TRUE(memchr(devs[i].sysname, '\0', sizeof(devs[i].sysname)) != NULL);
        EXPECT_TRUE(memchr(devs[i].syspath, '\0', sizeof(devs[i].syspath)) != NULL);
    }
}

int main(void) {
    test_socketpair_helper();
    test_fd_close_helper();
    test_fd_read_write();
    test_invalid_seat_and_monitor_ids();
    test_udev_enum_guards();

    if (g_failures != 0) {
        fprintf(stderr, "c_session_udev_fd_helpers: %d failure(s)\n", g_failures);
        return 1;
    }
    printf("c_session_udev_fd_helpers: ok\n");
    return 0;
}
