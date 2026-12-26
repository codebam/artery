/*
 * ASan/UBSan harness for the vein DRM flip-event ring and safe master drop.
 *
 * Exercises the production implementations in pkg/vein/c/vein_drm_gbm.c:
 *   - vein_drm_handle_events (poll readiness, drmHandleEvent callback dispatch,
 *     empty returns 0, invalid context returns -EINVAL, error propagated as -errno)
 *   - vein_drm_pop_flip_event (FIFO ordering, ring wraparound, overflow drop at
 *     VEIN_FLIP_RING_CAP=64, empty returns 0, invalid context / NULL output -1)
 *   - vein_drm_drop_master_safe (0, EINVAL/EACCES -> VEIN_DRM_MASTER_DROP_DENIED,
 *     EPERM/hard errors -> -errno, invalid context -> -EINVAL)
 *
 * drmHandleEvent and drmDropMaster are replaced with link-local mocks; every
 * other libdrm/gbm symbol resolves from the real libraries linked below.
 *
 * Build & run inside `nix develop`:
 *   clang -std=c11 -Wall -Wextra -fsanitize=address,undefined \
 *     -fno-omit-frame-pointer $(pkg-config --cflags libdrm gbm) -Ipkg/vein/c \
 *     tests/c_vein_drm_flip_ring_asan.c $(pkg-config --libs libdrm gbm) \
 *     -o /tmp/t_flip_ring && ASAN_OPTIONS=detect_leaks=1 \
 *     UBSAN_OPTIONS=halt_on_error=1 /tmp/t_flip_ring
 */
#define _GNU_SOURCE 1

#include "vein_drm_gbm.c"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define FLIP_RING_CAP 64u

static int mock_handle_calls;
static int mock_handle_rc;
static int mock_handle_errno;
static int mock_emit_count;
static uint32_t mock_emit_frame_base;
static uint32_t mock_emit_crtc_base;
static uint64_t mock_emit_user_base;

static int mock_drop_calls;
static int mock_drop_rc;
static int mock_drop_errno;

int drmHandleEvent(int fd, drmEventContextPtr evctx) {
    mock_handle_calls++;
    if (mock_handle_rc != 0) {
        errno = mock_handle_errno;
        return mock_handle_rc;
    }
    if (evctx && evctx->page_flip_handler2) {
        for (int i = 0; i < mock_emit_count; i++) {
            evctx->page_flip_handler2(
                fd,
                mock_emit_frame_base + (uint32_t)i,
                100u + (unsigned)i,
                200u + (unsigned)i,
                mock_emit_crtc_base + (uint32_t)i,
                (void *)(uintptr_t)(mock_emit_user_base + (uint64_t)i)
            );
        }
    }
    return 0;
}

int drmDropMaster(int fd) {
    (void)fd;
    mock_drop_calls++;
    if (mock_drop_rc != 0) {
        errno = mock_drop_errno;
        return mock_drop_rc;
    }
    return 0;
}

static int count_open_fds(void) {
    int n = 0;
    for (int fd = 0; fd < 1024; fd++) {
        if (fcntl(fd, F_GETFD) != -1) n++;
    }
    return n;
}

static void reset_mocks(void) {
    mock_handle_calls = 0;
    mock_handle_rc = 0;
    mock_handle_errno = 0;
    mock_emit_count = 0;
    mock_emit_frame_base = 0u;
    mock_emit_crtc_base = 0u;
    mock_emit_user_base = 0u;
    mock_drop_calls = 0;
    mock_drop_rc = 0;
    mock_drop_errno = 0;
}

static void emit_frames(uint64_t drm_id, uint32_t first_frame, uint32_t count) {
    mock_emit_count = (int)count;
    mock_emit_frame_base = first_frame;
    mock_emit_crtc_base = first_frame;
    mock_emit_user_base = (uint64_t)first_frame;
    CHECK(vein_drm_handle_events(drm_id) == 1);
}

static void expect_event(uint64_t drm_id, uint32_t frame, int check_time) {
    VeinDrmFlipEvent ev;
    memset(&ev, 0xA5, sizeof(ev));
    CHECK(vein_drm_pop_flip_event(drm_id, &ev) == 1);
    if (ev.frame != frame) {
        fprintf(stderr, "frame mismatch: got %u expected %u\n", ev.frame, frame);
    }
    CHECK(ev.frame == frame);
    CHECK(ev.crtc_id == frame);
    CHECK(ev.user_data == (uint64_t)frame);
    if (check_time) {
        CHECK(ev.sec == 100u + (frame - 1u));
        CHECK(ev.usec == 200u + (frame - 1u));
    }
}

static void test_invalid_contexts(void) {
    VeinDrmFlipEvent ev;
    memset(&ev, 0, sizeof(ev));

    CHECK(vein_drm_handle_events(0u) == -EINVAL);
    CHECK(vein_drm_handle_events(9u) == -EINVAL);
    CHECK(vein_drm_handle_events(1000u) == -EINVAL);
    CHECK(vein_drm_pop_flip_event(0u, &ev) == -1);
    CHECK(vein_drm_pop_flip_event(9u, &ev) == -1);
    CHECK(vein_drm_pop_flip_event(1000u, &ev) == -1);
    CHECK(vein_drm_drop_master_safe(0u) == -EINVAL);
    CHECK(vein_drm_drop_master_safe(9u) == -EINVAL);
    CHECK(vein_drm_drop_master_safe(1000u) == -EINVAL);
    CHECK(mock_handle_calls == 0);
    CHECK(mock_drop_calls == 0);
}

int main(void) {
    const int base_fds = count_open_fds();
    reset_mocks();
    test_invalid_contexts();

    // Empty pipe context: poll succeeds but POLLIN is not set.
    int pfd[2];
    CHECK(pipe(pfd) == 0);
    uint64_t pipe_id = vein_drm_open_fd(pfd[0]);
    CHECK(pipe_id != 0u);
    CHECK(vein_drm_handle_events(pipe_id) == 0);
    CHECK(mock_handle_calls == 0);
    VeinDrmFlipEvent ev;
    memset(&ev, 0, sizeof(ev));
    CHECK(vein_drm_pop_flip_event(pipe_id, &ev) == 0);
    CHECK(vein_drm_pop_flip_event(pipe_id, NULL) == -1);

    // Ready socketpair context: poll sees POLLIN and dispatches to drmHandleEvent.
    int sv[2];
    CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
    uint64_t drm_id = vein_drm_open_fd(sv[0]);
    CHECK(drm_id != 0u);
    CHECK(vein_drm_handle_events(drm_id) == 0);
    CHECK(mock_handle_calls == 0);
    const char byte = 'x';
    CHECK(write(sv[1], &byte, 1) == 1);

    // No events emitted but drmHandleEvent called: returns 1.
    mock_emit_count = 0;
    CHECK(vein_drm_handle_events(drm_id) == 1);
    CHECK(mock_handle_calls == 1);
    CHECK(vein_drm_pop_flip_event(drm_id, &ev) == 0);

    // Hard drmHandleEvent failure propagates -errno.
    mock_handle_calls = 0;
    mock_handle_rc = -1;
    mock_handle_errno = EIO;
    CHECK(vein_drm_handle_events(drm_id) == -EIO);
    CHECK(mock_handle_calls == 1);
    mock_handle_rc = 0;
    mock_handle_errno = 0;

    // FIFO batch of 60, then pop 20.
    mock_handle_calls = 0;
    emit_frames(drm_id, 1u, 60u);
    CHECK(mock_handle_calls == 1);
    for (uint32_t f = 1u; f <= 20u; f++) {
        expect_event(drm_id, f, 1);
    }
    CHECK(vein_drm_pop_flip_event(drm_id, NULL) == -1);
    CHECK(vein_drm_pop_flip_event(0u, &ev) == -1);

    // Wrap tail across the 64-entry array while leaving 60 queued.
    emit_frames(drm_id, 61u, 20u);
    CHECK(mock_handle_calls == 2);
    // 60 queued -> tail is at 16. Push 10 more to hit capacity and drop
    // the six oldest entries (frames 21..26) on overflow.
    emit_frames(drm_id, 81u, 10u);
    CHECK(mock_handle_calls == 3);
    for (uint32_t f = 27u; f <= 90u; f++) {
        expect_event(drm_id, f, 0);
    }
    // Ring is now empty.
    CHECK(vein_drm_pop_flip_event(drm_id, &ev) == 0);

    // Overflow by a full ring in one dispatch: only the last 64 survive.
    emit_frames(drm_id, 1000u, 70u);
    for (uint32_t f = 1006u; f <= 1069u; f++) {
        expect_event(drm_id, f, 0);
    }
    CHECK(vein_drm_pop_flip_event(drm_id, &ev) == 0);

    // Exactly VEIN_FLIP_RING_CAP events: all retained FIFO.
    emit_frames(drm_id, 2000u, FLIP_RING_CAP);
    for (uint32_t f = 2000u; f < 2000u + FLIP_RING_CAP; f++) {
        expect_event(drm_id, f, 0);
    }
    CHECK(vein_drm_pop_flip_event(drm_id, &ev) == 0);

    // drop_master_safe mappings.
    mock_drop_calls = 0;
    mock_drop_rc = 0;
    CHECK(vein_drm_drop_master_safe(drm_id) == 0);
    CHECK(mock_drop_calls == 1);

    mock_drop_rc = -1;
    mock_drop_errno = EINVAL;
    CHECK(vein_drm_drop_master_safe(drm_id) == VEIN_DRM_MASTER_DROP_DENIED);
    CHECK(mock_drop_calls == 2);

    mock_drop_errno = EACCES;
    CHECK(vein_drm_drop_master_safe(drm_id) == VEIN_DRM_MASTER_DROP_DENIED);
    CHECK(mock_drop_calls == 3);

    mock_drop_errno = EPERM;
    CHECK(vein_drm_drop_master_safe(drm_id) == -EPERM);
    CHECK(mock_drop_calls == 4);

    mock_drop_errno = EBUSY;
    CHECK(vein_drm_drop_master_safe(drm_id) == -EBUSY);
    CHECK(mock_drop_calls == 5);

    reset_mocks();
    CHECK(vein_drm_drop_master_safe(0u) == -EINVAL);
    CHECK(mock_drop_calls == 0);

    vein_drm_close(drm_id);
    vein_drm_close(pipe_id);
    CHECK(vein_drm_handle_events(drm_id) == -EINVAL);
    CHECK(vein_drm_pop_flip_event(drm_id, &ev) == -1);
    CHECK(vein_drm_drop_master_safe(drm_id) == -EINVAL);

    CHECK(close(pfd[0]) == 0);
    CHECK(close(pfd[1]) == 0);
    CHECK(close(sv[0]) == 0);
    CHECK(close(sv[1]) == 0);
    CHECK(count_open_fds() == base_fds);

    printf("c_vein_drm_flip_ring_asan: OK\n");
    return 0;
}
