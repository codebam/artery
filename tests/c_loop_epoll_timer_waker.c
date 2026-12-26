// Standalone ASan/UBSan harness for pkg/vein/c/vein_loop.c:
// monotonic clock, epoll lifecycle, timerfd, eventfd waker, and vein_loop_poll
// decoding of FD/TIMER/WAKE events plus timeout and guard behavior.
// Links only vein_loop.c; no display server or hardware required.
#define _GNU_SOURCE
#include "vein_loop.h"

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define REQUIRE(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        return 1; \
    } \
} while (0)

static void sleep_ms(uint64_t ms) {
    struct timespec ts;
    ts.tv_sec = (time_t)(ms / 1000ULL);
    ts.tv_nsec = (long)((ms % 1000ULL) * 1000000ULL);
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {
    }
}

static int test_monotonic_clock_advances(void) {
    uint64_t t0 = vein_loop_clock_monotonic_ns();
    REQUIRE(t0 > 0u);
    sleep_ms(2u);
    uint64_t t1 = vein_loop_clock_monotonic_ns();
    REQUIRE(t1 > t0);
    REQUIRE(t1 - t0 >= 1000000ULL);
    return 0;
}

static int test_epoll_lifecycle_and_fd_decode(void) {
    int32_t epfd = vein_loop_epoll_create();
    REQUIRE(epfd >= 0);

    int p[2] = {-1, -1};
    REQUIRE(pipe(p) == 0);

    // Invalid fd guards
    REQUIRE(vein_loop_epoll_add(-1, p[0], VEIN_LOOP_IN, 1u) == -EINVAL);
    REQUIRE(vein_loop_epoll_add(epfd, -1, VEIN_LOOP_IN, 1u) == -EINVAL);
    REQUIRE(vein_loop_epoll_mod(-1, p[0], VEIN_LOOP_IN, 1u) == -EINVAL);
    REQUIRE(vein_loop_epoll_mod(epfd, -1, VEIN_LOOP_IN, 1u) == -EINVAL);
    REQUIRE(vein_loop_epoll_del(-1, p[0]) == -EINVAL);
    REQUIRE(vein_loop_epoll_del(epfd, -1) == -EINVAL);

    // Add, duplicate add, modify token/mask, poll decode, delete, double delete
    REQUIRE(vein_loop_epoll_add(epfd, p[0], VEIN_LOOP_IN, 0x1111ULL) == 0);
    REQUIRE(vein_loop_epoll_add(epfd, p[0], VEIN_LOOP_IN, 0x1111ULL) == -EEXIST);
    REQUIRE(vein_loop_epoll_mod(epfd, p[0], VEIN_LOOP_IN | VEIN_LOOP_OUT, 0x2222ULL) == 0);

    REQUIRE(write(p[1], "x", 1) == 1);
    VeinRawLoopEvent evs[4];
    memset(evs, 0, sizeof(evs));
    int32_t n = vein_loop_poll(epfd, 200, evs, 4u, -1, -1, -1);
    REQUIRE(n == 1);
    REQUIRE(evs[0].kind == VEIN_LOOP_EV_FD);
    REQUIRE(evs[0].fd == p[0]);
    REQUIRE(evs[0].token == 0x2222ULL);
    REQUIRE((evs[0].events_mask & VEIN_LOOP_IN) == VEIN_LOOP_IN);

    char c = 0;
    REQUIRE(read(p[0], &c, 1) == 1);
    REQUIRE(c == 'x');

    REQUIRE(vein_loop_epoll_del(epfd, p[0]) == 0);
    REQUIRE(vein_loop_epoll_del(epfd, p[0]) == -ENOENT);

    REQUIRE(close(p[0]) == 0);
    REQUIRE(close(p[1]) == 0);
    vein_loop_epoll_close(epfd);

    // Negative fd close helpers are no-ops
    vein_loop_epoll_close(-1);
    vein_loop_close_fd(-1);
    return 0;
}

static int test_poll_guards_and_timeout(void) {
    int32_t epfd = vein_loop_epoll_create();
    REQUIRE(epfd >= 0);
    VeinRawLoopEvent evs[2];
    memset(evs, 0, sizeof(evs));

    REQUIRE(vein_loop_poll(-1, 0, evs, 2u, -1, -1, -1) == -EINVAL);
    REQUIRE(vein_loop_poll(epfd, 0, NULL, 2u, -1, -1, -1) == -EINVAL);
    REQUIRE(vein_loop_poll(epfd, 0, evs, 0u, -1, -1, -1) == -EINVAL);

    uint64_t t0 = vein_loop_clock_monotonic_ns();
    REQUIRE(vein_loop_poll(epfd, 20, evs, 2u, -1, -1, -1) == 0);
    uint64_t t1 = vein_loop_clock_monotonic_ns();
    REQUIRE(t1 > t0);
    REQUIRE(t1 - t0 >= 10000000ULL);

    vein_loop_epoll_close(epfd);
    return 0;
}

static int test_timerfd_arm_fire_disarm(void) {
    int32_t tfd = vein_loop_timer_create();
    REQUIRE(tfd >= 0);

    REQUIRE(vein_loop_timer_set(-1, 1000000ULL, 0u) == -EINVAL);
    REQUIRE(vein_loop_timer_disarm(-1) == -EINVAL);
    REQUIRE(vein_loop_timer_read(-1) == 0u);
    REQUIRE(vein_loop_timer_read(tfd) == 0u);

    // Arm then disarm before the deadline: nothing should fire.
    REQUIRE(vein_loop_timer_set(tfd, 50000000ULL, 0u) == 0);
    REQUIRE(vein_loop_timer_disarm(tfd) == 0);
    sleep_ms(70u);
    REQUIRE(vein_loop_timer_read(tfd) == 0u);

    int32_t epfd = vein_loop_epoll_create();
    REQUIRE(epfd >= 0);
    REQUIRE(vein_loop_epoll_add(epfd, tfd, VEIN_LOOP_IN, 0xABCULL) == 0);

    // One-shot fire decoded by vein_loop_poll.
    REQUIRE(vein_loop_timer_set(tfd, 15000000ULL, 0u) == 0);
    VeinRawLoopEvent evs[4];
    memset(evs, 0, sizeof(evs));
    int32_t n = vein_loop_poll(epfd, 500, evs, 4u, tfd, -1, -1);
    REQUIRE(n == 1);
    REQUIRE(evs[0].kind == VEIN_LOOP_EV_TIMER);
    REQUIRE(evs[0].fd == tfd);
    REQUIRE(evs[0].token == 0xABCULL);
    REQUIRE(evs[0].timer_expirations >= 1u);
    REQUIRE((evs[0].events_mask & VEIN_LOOP_IN) == VEIN_LOOP_IN);
    // poll consumed the expiration count
    REQUIRE(vein_loop_timer_read(tfd) == 0u);

    // Repeating timer accumulates expirations.
    REQUIRE(vein_loop_timer_set(tfd, 10000000ULL, 10000000ULL) == 0);
    uint64_t exp = 0u;
    for (int i = 0; i < 200 && exp == 0u; i++) {
        exp = vein_loop_timer_read(tfd);
        if (exp == 0u) sleep_ms(5u);
    }
    REQUIRE(exp >= 1u);
    sleep_ms(25u);
    exp = vein_loop_timer_read(tfd);
    REQUIRE(exp >= 2u);

    REQUIRE(vein_loop_timer_disarm(tfd) == 0);
    (void)vein_loop_timer_read(tfd); // drain any residual count
    REQUIRE(vein_loop_timer_read(tfd) == 0u);

    REQUIRE(vein_loop_epoll_del(epfd, tfd) == 0);
    vein_loop_epoll_close(epfd);
    vein_loop_close_fd(tfd);
    return 0;
}

static int test_waker_multi_wake_coalesced(void) {
    int32_t efd = vein_loop_waker_create();
    REQUIRE(efd >= 0);

    REQUIRE(vein_loop_waker_wake(-1) == -EINVAL);
    REQUIRE(vein_loop_waker_drain(-1) == 0u);
    REQUIRE(vein_loop_waker_drain(efd) == 0u);

    for (int i = 0; i < 5; i++) {
        REQUIRE(vein_loop_waker_wake(efd) == 0);
    }
    REQUIRE(vein_loop_waker_drain(efd) == 5u);
    REQUIRE(vein_loop_waker_drain(efd) == 0u);

    int32_t epfd = vein_loop_epoll_create();
    REQUIRE(epfd >= 0);
    REQUIRE(vein_loop_epoll_add(epfd, efd, VEIN_LOOP_IN, 0xE0FULL) == 0);
    for (int i = 0; i < 3; i++) {
        REQUIRE(vein_loop_waker_wake(efd) == 0);
    }

    VeinRawLoopEvent evs[4];
    memset(evs, 0, sizeof(evs));
    int32_t n = vein_loop_poll(epfd, 200, evs, 4u, -1, -1, efd);
    REQUIRE(n == 1);
    REQUIRE(evs[0].kind == VEIN_LOOP_EV_WAKE);
    REQUIRE(evs[0].fd == efd);
    REQUIRE(evs[0].token == 0xE0FULL);
    REQUIRE(evs[0].timer_expirations == 3u);
    REQUIRE(vein_loop_waker_drain(efd) == 0u);

    REQUIRE(vein_loop_epoll_del(epfd, efd) == 0);
    vein_loop_epoll_close(epfd);
    vein_loop_close_fd(efd);
    return 0;
}

static int test_mixed_fd_timer_wake_decode(void) {
    int p[2] = {-1, -1};
    REQUIRE(pipe(p) == 0);
    int32_t tfd = vein_loop_timer_create();
    REQUIRE(tfd >= 0);
    int32_t efd = vein_loop_waker_create();
    REQUIRE(efd >= 0);
    int32_t epfd = vein_loop_epoll_create();
    REQUIRE(epfd >= 0);

    REQUIRE(vein_loop_epoll_add(epfd, p[0], VEIN_LOOP_IN, 0x11ULL) == 0);
    REQUIRE(vein_loop_epoll_add(epfd, tfd, VEIN_LOOP_IN, 0x22ULL) == 0);
    REQUIRE(vein_loop_epoll_add(epfd, efd, VEIN_LOOP_IN, 0x33ULL) == 0);

    REQUIRE(write(p[1], "z", 1) == 1);
    REQUIRE(vein_loop_timer_set(tfd, 15000000ULL, 0u) == 0);
    REQUIRE(vein_loop_waker_wake(efd) == 0);
    REQUIRE(vein_loop_waker_wake(efd) == 0);

    int saw_fd = 0;
    int saw_timer = 0;
    int saw_wake = 0;
    VeinRawLoopEvent evs[8];
    for (int round = 0; round < 4 && !(saw_fd > 0 && saw_timer > 0 && saw_wake > 0); round++) {
        memset(evs, 0, sizeof(evs));
        int32_t n = vein_loop_poll(epfd, 500, evs, 8u, tfd, -1, efd);
        REQUIRE(n >= 0);
        for (int32_t i = 0; i < n; i++) {
            if (evs[i].kind == VEIN_LOOP_EV_FD) {
                REQUIRE(evs[i].fd == p[0]);
                REQUIRE(evs[i].token == 0x11ULL);
                REQUIRE((evs[i].events_mask & VEIN_LOOP_IN) == VEIN_LOOP_IN);
                char c = 0;
                REQUIRE(read(p[0], &c, 1) == 1);
                REQUIRE(c == 'z');
                saw_fd++;
            } else if (evs[i].kind == VEIN_LOOP_EV_TIMER) {
                REQUIRE(evs[i].fd == tfd);
                REQUIRE(evs[i].token == 0x22ULL);
                REQUIRE(evs[i].timer_expirations >= 1u);
                saw_timer++;
            } else if (evs[i].kind == VEIN_LOOP_EV_WAKE) {
                REQUIRE(evs[i].fd == efd);
                REQUIRE(evs[i].token == 0x33ULL);
                REQUIRE(evs[i].timer_expirations == 2u);
                saw_wake++;
            } else {
                REQUIRE(0);
            }
        }
    }
    REQUIRE(saw_fd == 1);
    REQUIRE(saw_timer == 1);
    REQUIRE(saw_wake == 1);

    REQUIRE(vein_loop_epoll_del(epfd, p[0]) == 0);
    REQUIRE(vein_loop_epoll_del(epfd, tfd) == 0);
    REQUIRE(vein_loop_epoll_del(epfd, efd) == 0);
    vein_loop_epoll_close(epfd);
    vein_loop_close_fd(tfd);
    vein_loop_close_fd(efd);
    REQUIRE(close(p[0]) == 0);
    REQUIRE(close(p[1]) == 0);
    return 0;
}

int main(void) {
    int failures = 0;
    failures += test_monotonic_clock_advances();
    failures += test_epoll_lifecycle_and_fd_decode();
    failures += test_poll_guards_and_timeout();
    failures += test_timerfd_arm_fire_disarm();
    failures += test_waker_multi_wake_coalesced();
    failures += test_mixed_fd_timer_wake_decode();
    if (failures != 0) {
        fprintf(stderr, "c_loop_epoll_timer_waker: %d test group(s) failed\n", failures);
        return 1;
    }
    printf("c_loop_epoll_timer_waker: all tests passed\n");
    return 0;
}
