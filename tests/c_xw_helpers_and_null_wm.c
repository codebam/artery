#define _POSIX_C_SOURCE 200809L
#include "vein_xwayland.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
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

static void check_cloexec(const char *what, int32_t fd) {
    int fl = fcntl(fd, F_GETFD);
    if (fl < 0 || (fl & FD_CLOEXEC) == 0) {
        fprintf(stderr, "FAIL: %s: FD_CLOEXEC missing on fd %d (F_GETFD=%d)\n",
                what, fd, fl);
        g_failures++;
    }
}

static void check_nonblock(const char *what, int32_t fd) {
    int fl = fcntl(fd, F_GETFL);
    if (fl < 0 || (fl & O_NONBLOCK) == 0) {
        fprintf(stderr, "FAIL: %s: O_NONBLOCK missing on fd %d (F_GETFL=%d)\n",
                what, fd, fl);
        g_failures++;
    }
}

static void write_exact(int32_t fd, const void *data, size_t len) {
    const uint8_t *p = (const uint8_t *)data;
    size_t off = 0u;
    while (off < len) {
        ssize_t n = write(fd, p + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            fprintf(stderr, "FAIL: write_exact: write failed: %s\n", strerror(errno));
            g_failures++;
            return;
        }
        if (n == 0) break;
        off += (size_t)n;
    }
    EXPECT_TRUE(off == len);
}

static int count_open_fds(void) {
    DIR *d = opendir("/proc/self/fd");
    if (!d) return -1;
    int dfd = dirfd(d);
    int count = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        char *end = NULL;
        long fd = strtol(ent->d_name, &end, 10);
        if (!end || *end != '\0' || fd < 0) continue;
        if ((int)fd == dfd) continue;
        count++;
    }
    closedir(d);
    return count;
}

static void test_socketpair_helper(void) {
    int32_t f0 = -1, f1 = -1;

    EXPECT_I64(vein_xw_socketpair(NULL, &f1), -1);
    EXPECT_I64(vein_xw_socketpair(&f0, NULL), -1);
    EXPECT_I64(vein_xw_socketpair(NULL, NULL), -1);

    f0 = -1;
    f1 = -1;
    EXPECT_I64(vein_xw_socketpair(&f0, &f1), 0);
    EXPECT_TRUE(f0 >= 0 && f1 >= 0);
    if (f0 >= 0) check_cloexec("vein_xw_socketpair fd0", f0);
    if (f1 >= 0) check_cloexec("vein_xw_socketpair fd1", f1);
    vein_xw_close_fd(f0);
    vein_xw_close_fd(f1);
    vein_xw_close_fd(-1);
}

static void test_pipe_helper(void) {
    int32_t rfd = -1, wfd = -1;

    EXPECT_I64(vein_xw_pipe(NULL, &wfd), -1);
    EXPECT_I64(vein_xw_pipe(&rfd, NULL), -1);
    EXPECT_I64(vein_xw_pipe(NULL, NULL), -1);

    rfd = -1;
    wfd = -1;
    EXPECT_I64(vein_xw_pipe(&rfd, &wfd), 0);
    EXPECT_TRUE(rfd >= 0 && wfd >= 0);
    if (rfd >= 0) {
        check_cloexec("vein_xw_pipe read fd", rfd);
        check_nonblock("vein_xw_pipe read fd", rfd);
    }
    if (wfd >= 0) check_cloexec("vein_xw_pipe write fd", wfd);
    vein_xw_close_fd(rfd);
    vein_xw_close_fd(wfd);
}

static void test_read_display_fd(void) {
    int32_t rfd = -1, wfd = -1;
    uint8_t out[64];

    /* Normal newline-terminated display number. */
    EXPECT_I64(vein_xw_pipe(&rfd, &wfd), 0);
    write_exact(wfd, "42\n", 3u);
    memset(out, 0, sizeof(out));
    EXPECT_I64(vein_xw_read_display_fd(rfd, 1000, out, sizeof(out)), 2);
    EXPECT_TRUE(memcmp(out, "42", 2u) == 0);
    vein_xw_close_fd(rfd);
    vein_xw_close_fd(wfd);

    /* CRLF line ending is stripped down to the number. */
    rfd = -1;
    wfd = -1;
    EXPECT_I64(vein_xw_pipe(&rfd, &wfd), 0);
    write_exact(wfd, "42\r\n", 4u);
    memset(out, 0, sizeof(out));
    EXPECT_I64(vein_xw_read_display_fd(rfd, 1000, out, sizeof(out)), 2);
    EXPECT_TRUE(memcmp(out, "42", 2u) == 0);
    vein_xw_close_fd(rfd);
    vein_xw_close_fd(wfd);

    /* timeout=0 on an idle pipe -> 0. */
    rfd = -1;
    wfd = -1;
    EXPECT_I64(vein_xw_pipe(&rfd, &wfd), 0);
    memset(out, 0, sizeof(out));
    EXPECT_I64(vein_xw_read_display_fd(rfd, 0, out, sizeof(out)), 0);
    vein_xw_close_fd(rfd);
    vein_xw_close_fd(wfd);

    /* EOF with no data -> 0. */
    rfd = -1;
    wfd = -1;
    EXPECT_I64(vein_xw_pipe(&rfd, &wfd), 0);
    vein_xw_close_fd(wfd);
    wfd = -1;
    memset(out, 0, sizeof(out));
    EXPECT_I64(vein_xw_read_display_fd(rfd, 1000, out, sizeof(out)), 0);
    vein_xw_close_fd(rfd);
    rfd = -1;

    /* Invalid arguments -> -1. */
    EXPECT_I64(vein_xw_read_display_fd(-1, 0, out, sizeof(out)), -1);
    EXPECT_I64(vein_xw_pipe(&rfd, &wfd), 0);
    EXPECT_I64(vein_xw_read_display_fd(rfd, 0, NULL, sizeof(out)), -1);
    EXPECT_I64(vein_xw_read_display_fd(rfd, 0, out, 0u), -1);
    EXPECT_I64(vein_xw_read_display_fd(-1, 0, NULL, 0u), -1);
    vein_xw_close_fd(rfd);
    vein_xw_close_fd(wfd);
}

static void test_waitpid_and_kill(void) {
    int32_t status = 0;

    EXPECT_I64(vein_xw_waitpid(0, 0, &status), -1);
    EXPECT_I64(vein_xw_waitpid(-1, 0, &status), -1);
    EXPECT_I64(vein_xw_waitpid(-1234, 1, &status), -1);
    EXPECT_I64(vein_xw_kill(0, SIGTERM), -1);
    EXPECT_I64(vein_xw_kill(-1, SIGTERM), -1);
    EXPECT_I64(vein_xw_kill(-1234, SIGKILL), -1);

    /* Reap a short-lived child through the waitpid wrapper. */
    pid_t pid = fork();
    EXPECT_TRUE(pid >= 0);
    if (pid == 0) {
        _exit(7);
    }
    if (pid > 0) {
        int32_t r = -1;
        int32_t st = 0;
        for (int i = 0; i < 2000; i++) {
            r = vein_xw_waitpid((int32_t)pid, 1, &st);
            if (r == (int32_t)pid || r < 0) break;
            struct timespec ts;
            ts.tv_sec = 0;
            ts.tv_nsec = 1000000L;
            nanosleep(&ts, NULL);
        }
        EXPECT_I64(r, (int32_t)pid);
        EXPECT_TRUE(WIFEXITED(st));
        EXPECT_TRUE(WIFEXITED(st) && WEXITSTATUS(st) == 7);
    }

    /* Terminate a sleeping child through the kill wrapper and reap it. */
    pid_t kpid = fork();
    EXPECT_TRUE(kpid >= 0);
    if (kpid == 0) {
        for (;;) {
            pause();
        }
        _exit(0);
    }
    if (kpid > 0) {
        EXPECT_I64(vein_xw_kill((int32_t)kpid, SIGTERM), 0);
        int32_t st = 0;
        int32_t r = vein_xw_waitpid((int32_t)kpid, 0, &st);
        EXPECT_I64(r, (int32_t)kpid);
        EXPECT_TRUE(WIFSIGNALED(st));
        EXPECT_TRUE(WIFSIGNALED(st) && WTERMSIG(st) == SIGTERM);
    }
}

static void test_null_xwayland_wm(void) {
    static const uint64_t bad_wm_ids[] = {
        0u,
        (1ULL << 32) | 0ULL,
        (0xdeadbeefULL << 32) | 1ULL,
        (1ULL << 32) | 7ULL,
        8ULL,
        UINT64_MAX,
    };
    const uint8_t bytes[4] = { 1u, 2u, 3u, 4u };
    const uint32_t atoms[2] = { 1u, 2u };
    uint32_t prop_atoms[2] = { 1u, 2u };
    uint32_t u32 = 0u;
    uint64_t u64 = 0u;
    uint32_t ptype = 0u, pformat = 0u, pafter = 0u;
    uint32_t owner = 0u, flags = 0u, parent = 0u;
    uint32_t top = 0u, bottom = 0u, left = 0u, right = 0u;
    uint32_t ov = 0u;
    int32_t ix = 0, iy = 0, iw = 0, ih = 0;
    int32_t minw = 0, minh = 0, maxw = 0, maxh = 0;
    uint8_t text1[64], text2[64];
    VeinX11Event ev;
    memset(text1, 0, sizeof(text1));
    memset(text2, 0, sizeof(text2));
    memset(&ev, 0, sizeof(ev));

    EXPECT_I64(vein_xw_wm_connect(-1), 0);
    EXPECT_I64(vein_xw_wm_connect(-77), 0);

    for (size_t i = 0; i < sizeof(bad_wm_ids) / sizeof(bad_wm_ids[0]); i++) {
        uint64_t wm = bad_wm_ids[i];

        vein_xw_wm_disconnect(wm);
        EXPECT_I64(vein_xw_wm_fd(wm), -1);
        EXPECT_I64(vein_xw_wm_root(wm), 0);
        EXPECT_I64(vein_xw_wm_window(wm), 0);
        EXPECT_I64(vein_xw_wm_atom(wm, 0u), 0);
        EXPECT_I64(vein_xw_wm_atom(wm, VEIN_ATOM_COUNT), 0);
        memset(&ev, 0, sizeof(ev));
        EXPECT_I64(vein_xw_wm_poll_event(wm, &ev), -1);
        EXPECT_I64(vein_xw_wm_poll_event(wm, NULL), -1);
        EXPECT_I64(vein_xw_wm_flush(wm), -1);
        EXPECT_I64(vein_xw_wm_map_window(wm, 1u), -1);
        EXPECT_I64(vein_xw_wm_unmap_window(wm, 1u), -1);
        EXPECT_I64(vein_xw_wm_configure_window(wm, 1u, 0, 0, 100u, 100u, 0x0fu), -1);
        EXPECT_I64(vein_xw_wm_set_focus(wm, 1u, 0u), -1);
        EXPECT_I64(vein_xw_wm_send_delete(wm, 1u, 0u), -1);
        EXPECT_I64(vein_xw_wm_grab_keyboard(wm, 1u, 0u), -1);
        EXPECT_I64(vein_xw_wm_ungrab_keyboard(wm, 0u), -1);
        EXPECT_I64(vein_xw_wm_get_property_u32(wm, 1u, VEIN_ATOM_NET_WM_NAME, &u32), -1);
        EXPECT_I64(vein_xw_wm_get_property_u64(wm, 1u, VEIN_ATOM_NET_WM_NAME, &u64), -1);
        EXPECT_I64(vein_xw_wm_get_property_text(wm, 1u, VEIN_ATOM_NET_WM_NAME, text1, sizeof(text1)), -1);
        EXPECT_I64(vein_xw_wm_get_window_attrs(wm, 1u, &ix, &iy, &iw, &ih, &ov), -1);
        EXPECT_I64(vein_xw_wm_set_net_wm_state(wm, 1u, VEIN_X11_STATE_FULLSCREEN), -1);
        EXPECT_I64(vein_xw_wm_set_xsettings(wm, bytes, sizeof(bytes)), -1);
        EXPECT_I64(vein_xw_wm_set_selection_owner(wm, VEIN_ATOM_CLIPBOARD, 0u), -1);
        EXPECT_I64(vein_xw_wm_clear_selection_owner(wm, VEIN_ATOM_CLIPBOARD, 0u), -1);
        EXPECT_I64(vein_xw_wm_get_selection_owner(wm, VEIN_ATOM_CLIPBOARD, &owner), -1);
        EXPECT_I64(vein_xw_wm_convert_selection(
                       wm, VEIN_ATOM_CLIPBOARD, VEIN_ATOM_UTF8_STRING,
                       VEIN_ATOM_CLIPBOARD, 0u), -1);
        EXPECT_I64(vein_xw_wm_change_property_bytes(
                       wm, 1u, VEIN_ATOM_NET_WM_NAME, VEIN_ATOM_UTF8_STRING,
                       bytes, sizeof(bytes)), -1);
        EXPECT_I64(vein_xw_wm_change_property_atoms(
                       wm, 1u, VEIN_ATOM_NET_WM_STATE, atoms, 2u), -1);
        EXPECT_I64(vein_xw_wm_change_property_u32(
                       wm, 1u, VEIN_ATOM_NET_WM_NAME, VEIN_ATOM_UTF8_STRING, 42u), -1);
        EXPECT_I64(vein_xw_wm_delete_property(wm, 1u, VEIN_ATOM_NET_WM_NAME), -1);
        EXPECT_I64(vein_xw_wm_get_property_bytes(
                       wm, 1u, VEIN_ATOM_NET_WM_NAME, 0,
                       &ptype, &pformat, &pafter, text1, sizeof(text1)), -1);
        EXPECT_I64(vein_xw_wm_get_property_atoms(
                       wm, 1u, VEIN_ATOM_NET_WM_STATE, prop_atoms, 2u), -1);
        EXPECT_I64(vein_xw_wm_send_selection_notify(
                       wm, 1u, VEIN_ATOM_CLIPBOARD, VEIN_ATOM_UTF8_STRING,
                       VEIN_ATOM_CLIPBOARD, 0u), -1);
        EXPECT_I64(vein_xw_wm_select_window_events(wm, 1u, 0u), -1);
        EXPECT_I64(vein_xw_wm_get_wm_class(
                       wm, 1u, text1, sizeof(text1), text2, sizeof(text2)), -1);
        EXPECT_I64(vein_xw_wm_get_size_hints(
                       wm, 1u, &flags, &minw, &minh, &maxw, &maxh), -1);
        EXPECT_I64(vein_xw_wm_get_transient_for(wm, 1u, &parent), -1);
        EXPECT_I64(vein_xw_wm_get_net_wm_state(wm, 1u, &flags), -1);
        EXPECT_I64(vein_xw_wm_get_window_type_floating(wm, 1u), 0);
        EXPECT_I64(vein_xw_wm_get_fullscreen_monitors(
                       wm, 1u, &top, &bottom, &left, &right), -1);
        EXPECT_I64(vein_xw_wm_set_active_window(wm, 1u), -1);
        EXPECT_I64(vein_xw_wm_warp_pointer(wm, 1u, 10, 20), -1);
    }
}

int main(void) {
    int fd_count_start = count_open_fds();
    EXPECT_TRUE(fd_count_start >= 0);

    test_socketpair_helper();
    test_pipe_helper();
    test_read_display_fd();
    test_waitpid_and_kill();
    test_null_xwayland_wm();

    /* Every forked child must have been reaped -> no children remain. */
    int status = 0;
    errno = 0;
    pid_t w = waitpid(-1, &status, WNOHANG);
    int werr = errno;
    (void)status;
    EXPECT_TRUE(w == -1 && werr == ECHILD);

    /* No descriptors leaked across the harness. */
    int fd_count_end = count_open_fds();
    EXPECT_TRUE(fd_count_end >= 0);
    EXPECT_I64(fd_count_end, fd_count_start);

    if (g_failures != 0) {
        fprintf(stderr, "c_xw_helpers_and_null_wm: %d failure(s)\n", g_failures);
        return 1;
    }
    printf("c_xw_helpers_and_null_wm: ok\n");
    return 0;
}
