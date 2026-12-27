/*
 * ASan/UBSan harness for DRM hardware cursor state caching & multi-monitor fast path.
 *
 * Exercises the production implementations in pkg/vein/c/vein_drm_gbm.c:
 *   - vein_drm_move_cursor(..., visible=0) calls drmModeSetCursor(0) ONLY on
 *     transition to hidden (zero blocking atomic plane disables on inactive
 *     monitors during high-frequency 240Hz+ mouse moves).
 *   - vein_drm_move_cursor(..., visible=1) skips redundant drmModeMoveCursor
 *     when (x, y) is unchanged, and moves without re-setting cursor BO.
 *   - vein_drm_set_cursor_image deduplicates identical pixel + hotspot updates
 *     and pushes drmModeSetCursor2 when hotspot or pixels change.
 *   - vein_drm_set_dpms resets cursor visibility tracking so post-wake moves
 *     cleanly re-arm drmModeSetCursor2.
 *
 * Build & run inside `nix develop`:
 *   clang -std=c11 -Wall -Wextra -fsanitize=address,undefined \
 *     -fno-omit-frame-pointer $(pkg-config --cflags libdrm gbm) -Ipkg/vein/c \
 *     tests/c_vein_drm_cursor_asan.c $(pkg-config --libs libdrm gbm) \
 *     -o /tmp/t_drm_cursor && ASAN_OPTIONS=detect_leaks=1 \
 *     UBSAN_OPTIONS=halt_on_error=1 /tmp/t_drm_cursor
 */
#define _GNU_SOURCE 1

#include "vein_drm_gbm.c"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

static int mock_set_cursor_calls;
static int mock_set_cursor_hide_calls;
static int mock_set_cursor2_calls;
static int mock_move_cursor_calls;
static uint32_t mock_last_move_crtc;
static int mock_last_move_x;
static int mock_last_move_y;
static uint32_t mock_next_handle = 1u;

int drmGetCap(int fd, uint64_t capability, uint64_t *value) {
    (void)fd;
    if (capability == DRM_CAP_CURSOR_WIDTH || capability == DRM_CAP_CURSOR_HEIGHT) {
        *value = 64u;
        return 0;
    }
    *value = 0u;
    return 0;
}

int drmIoctl(int fd, unsigned long request, void *arg) {
    (void)fd;
    if (request == DRM_IOCTL_MODE_CREATE_DUMB) {
        struct drm_mode_create_dumb *req = (struct drm_mode_create_dumb *)arg;
        req->handle = mock_next_handle++;
        req->pitch = req->width * 4u;
        req->size = (uint64_t)req->pitch * (uint64_t)req->height;
        return 0;
    }
    if (request == DRM_IOCTL_MODE_MAP_DUMB) {
        struct drm_mode_map_dumb *req = (struct drm_mode_map_dumb *)arg;
        req->offset = 0u;
        return 0;
    }
    if (request == DRM_IOCTL_MODE_DESTROY_DUMB) {
        return 0;
    }
    return 0;
}

int drmModeSetCursor(int fd, uint32_t crtcId, uint32_t bo_handle, uint32_t width, uint32_t height) {
    (void)fd; (void)crtcId; (void)width; (void)height;
    mock_set_cursor_calls++;
    if (bo_handle == 0u) mock_set_cursor_hide_calls++;
    return 0;
}

int drmModeSetCursor2(int fd, uint32_t crtcId, uint32_t bo_handle, uint32_t width, uint32_t height, int32_t hot_x, int32_t hot_y) {
    (void)fd; (void)crtcId; (void)bo_handle; (void)width; (void)height; (void)hot_x; (void)hot_y;
    mock_set_cursor2_calls++;
    return 0;
}

int drmModeMoveCursor(int fd, uint32_t crtcId, int x, int y) {
    (void)fd;
    mock_move_cursor_calls++;
    mock_last_move_crtc = crtcId;
    mock_last_move_x = x;
    mock_last_move_y = y;
    return 0;
}

drmModeObjectPropertiesPtr drmModeObjectGetProperties(int fd, uint32_t object_id, uint32_t object_type) {
    (void)fd; (void)object_id; (void)object_type;
    return NULL;
}

int drmModeConnectorSetProperty(int fd, uint32_t connector_id, uint32_t property_id, uint64_t value) {
    (void)fd; (void)connector_id; (void)property_id; (void)value;
    return 0;
}

static uint64_t make_test_drm_ctx(int backing_fd) {
    VeinDrmCtx *ctx = (VeinDrmCtx *)calloc(1, sizeof(VeinDrmCtx));
    CHECK(ctx != NULL);
    ctx->fd = backing_fd;
    ctx->atomic_ok = 0;
    ctx->gen = 1u;
    g_drms[0] = ctx;
    g_drm_gens[0] = 1u;
    return ((uint64_t)1u << 32) | 1u;
}

static void destroy_test_drm_ctx(void) {
    VeinDrmCtx *ctx = g_drms[0];
    if (!ctx) return;
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->cursor_bufs[i].crtc_id != 0u) {
            destroy_cursor_buf(ctx->fd, &ctx->cursor_bufs[i]);
        }
    }
    free(ctx);
    g_drms[0] = NULL;
}

int main(void) {
    int memfd = memfd_create("vein-cursor-test", MFD_CLOEXEC);
    CHECK(memfd >= 0);
    CHECK(ftruncate(memfd, 64 * 64 * 4) == 0);

    uint64_t drm_id = make_test_drm_ctx(memfd);
    const uint32_t CRTC_A = 411u;
    const uint32_t CRTC_B = 417u;

    // 1. Multi-monitor 240Hz mouse movement: CRTC_A active, CRTC_B inactive.
    // First hide on CRTC_B calls drmModeSetCursor(0) once; next 239 moves call it ZERO times.
    for (int i = 0; i < 240; i++) {
        CHECK(vein_drm_move_cursor(drm_id, CRTC_A, 100 + i, 200, 1) == 0);
        CHECK(vein_drm_move_cursor(drm_id, CRTC_B, -2460 + i, 200, 0) == 0);
    }
    CHECK(mock_set_cursor2_calls == 1);
    CHECK(mock_set_cursor_hide_calls == 1);
    CHECK(mock_move_cursor_calls == 240);
    CHECK(mock_last_move_crtc == CRTC_A);
    CHECK(mock_last_move_x == 339 && mock_last_move_y == 200);

    // 2. Sub-pixel unchanged integer coordinates skip redundant drmModeMoveCursor.
    CHECK(vein_drm_move_cursor(drm_id, CRTC_A, 339, 200, 1) == 0);
    CHECK(mock_move_cursor_calls == 240);

    // 3. Cross onto CRTC_B: CRTC_A hides ONCE, CRTC_B sets cursor ONCE; staying on CRTC_B
    // does zero further hides on CRTC_A.
    for (int i = 0; i < 100; i++) {
        CHECK(vein_drm_move_cursor(drm_id, CRTC_A, 2600 + i, 200, 0) == 0);
        CHECK(vein_drm_move_cursor(drm_id, CRTC_B, 40 + i, 200, 1) == 0);
    }
    CHECK(mock_set_cursor_hide_calls == 2);
    CHECK(mock_set_cursor2_calls == 2);
    CHECK(mock_move_cursor_calls == 340);

    // 4. Identical cursor image + hotspot is deduplicated without calling drmModeSetCursor2.
    uint8_t img[16 * 16 * 4];
    memset(img, 0xCC, sizeof(img));
    CHECK(vein_drm_set_cursor_image(drm_id, CRTC_B, img, 16u, 16u, 2, 3) == 0);
    CHECK(mock_set_cursor2_calls == 3);
    CHECK(vein_drm_set_cursor_image(drm_id, CRTC_B, img, 16u, 16u, 2, 3) == 0);
    CHECK(mock_set_cursor2_calls == 3);

    // Hotspot or pixel change pushes drmModeSetCursor2 immediately on visible CRTC.
    CHECK(vein_drm_set_cursor_image(drm_id, CRTC_B, img, 16u, 16u, 4, 3) == 0);
    CHECK(mock_set_cursor2_calls == 4);
    img[0] = 0x11;
    CHECK(vein_drm_set_cursor_image(drm_id, CRTC_B, img, 16u, 16u, 4, 3) == 0);
    CHECK(mock_set_cursor2_calls == 5);

    // Inactive CRTC_A stores updated BO without calling drmModeSetCursor2.
    CHECK(vein_drm_set_cursor_image(drm_id, CRTC_A, img, 16u, 16u, 4, 3) == 0);
    CHECK(mock_set_cursor2_calls == 5);

    // 5. DPMS on resets visibility state so the next visible move re-arms drmModeSetCursor2.
    CHECK(vein_drm_set_dpms(drm_id, 449u, CRTC_B, 1) == 0);
    CHECK(vein_drm_move_cursor(drm_id, CRTC_B, 139, 200, 1) == 0);
    CHECK(mock_set_cursor2_calls == 6);

    destroy_test_drm_ctx();
    close(memfd);
    printf("c_vein_drm_cursor_asan: ALL CHECKS PASSED\n");
    return 0;
}
