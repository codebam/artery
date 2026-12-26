/*
 * ASan/UBSan harness for vein DMA-BUF framebuffer and GBM buffer-object tables.
 *
 * Excercises the production implementations in pkg/vein/c/vein_drm_gbm.c:
 *   - vein_drm_add_fb_from_dmabuf_planes / vein_drm_add_fb_from_dmabuf /
 *     vein_drm_rm_fb: plane_count 0/5 guards, negative/zero GEM handles,
 *     shared GEM handle dedup within and across framebuffers, failed AddFB2
 *     cleanup (including duplicate/in-use handles and partial prime failure),
 *     modifier AddFB2WithModifiers + EOPNOTSUPP fallback to AddFB2, and
 *     VEIN_MAX_DMABUF_FBS=64 exhaustion plus slot reuse.
 *   - vein_gbm_create_device / vein_gbm_bo_create / vein_gbm_bo_destroy /
 *     vein_gbm_destroy_device: invalid ids and argument guards, plain and
 *     modifier BO creation, plane-count clamping, and VEIN_MAX_GBM_BOS=256
 *     exhaustion + device destruction cleanup.
 *
 * libdrm and GBM calls used by these paths are replaced with link-local mocks;
 * unrelated libdrm symbols resolve from the real libraries linked below.
 *
 * Build & run inside `nix develop`:
 *   clang -std=c11 -Wall -Wextra -fsanitize=address,undefined \
 *     -fno-omit-frame-pointer $(pkg-config --cflags libdrm gbm) -Ipkg/vein/c \
 *     tests/c_vein_drm_dmabuf_fb_asan.c $(pkg-config --libs libdrm gbm) \
 *     -o /tmp/t_dmabuf_fb && ASAN_OPTIONS=detect_leaks=1 \
 *     UBSAN_OPTIONS=halt_on_error=1 /tmp/t_dmabuf_fb
 */
#define _GNU_SOURCE 1

#include "vein_drm_gbm.c"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

#define MAX_DMABUF_FBS 64u
#define MAX_GBM_BOS 256u

// ---------- DRM DMA-BUF / FB mocks ----------

static int prime_calls;
static int prime_fail;
static int prime_fail_on_call;
static int prime_force_fail_fd;
static int prime_force_zero_fd;

static int addfb2_calls;
static int addfb2mod_calls;
static int rmfb_calls;
static int addfb_rc;
static int addfb_errno;
static int addfbmod_rc;
static int addfbmod_errno;
static int addfb_zero_id;
static uint32_t next_fb_id;

static uint32_t last_addfb_handles[4];
static uint32_t last_addfb_pitches[4];
static uint32_t last_addfb_offsets[4];
static uint64_t last_addfb_mods[4];
static uint32_t last_addfb_format;
static uint32_t last_addfb_width;
static uint32_t last_addfb_height;
static uint32_t last_addfb_flags;
static uint32_t last_rmfb_id;

static int gem_close_calls;
static uint32_t gem_closed[512];

static uint32_t prime_handle_for_fd(int fd) {
    if (fd < 0) return 0u;
    return 0x100u + (uint32_t)fd * 16u;
}

int drmPrimeFDToHandle(int fd, int prime_fd, uint32_t *handle) {
    (void)fd;
    prime_calls++;
    if (prime_fail ||
        (prime_fail_on_call > 0 && prime_calls == prime_fail_on_call) ||
        prime_fd == prime_force_fail_fd) {
        errno = EINVAL;
        return -1;
    }
    if (!handle) return -1;
    if (prime_fd == prime_force_zero_fd) {
        *handle = 0u;
        return 0;
    }
    *handle = prime_handle_for_fd(prime_fd);
    return 0;
}

static void record_addfb_args(
    uint32_t width, uint32_t height, uint32_t pixel_format,
    const uint32_t bo_handles[4], const uint32_t pitches[4],
    const uint32_t offsets[4], const uint64_t *mods
) {
    last_addfb_width = width;
    last_addfb_height = height;
    last_addfb_format = pixel_format;
    for (int i = 0; i < 4; i++) {
        last_addfb_handles[i] = bo_handles ? bo_handles[i] : 0u;
        last_addfb_pitches[i] = pitches ? pitches[i] : 0u;
        last_addfb_offsets[i] = offsets ? offsets[i] : 0u;
        last_addfb_mods[i] = mods ? mods[i] : 0u;
    }
}

int drmModeAddFB2(
    int fd, uint32_t width, uint32_t height, uint32_t pixel_format,
    const uint32_t bo_handles[4], const uint32_t pitches[4],
    const uint32_t offsets[4], uint32_t *buf_id, uint32_t flags
) {
    (void)fd;
    addfb2_calls++;
    last_addfb_flags = flags;
    record_addfb_args(width, height, pixel_format, bo_handles, pitches, offsets, NULL);
    if (addfb_rc != 0) {
        errno = addfb_errno ? addfb_errno : EINVAL;
        return addfb_rc;
    }
    if (buf_id) *buf_id = addfb_zero_id ? 0u : next_fb_id++;
    return 0;
}

int drmModeAddFB2WithModifiers(
    int fd, uint32_t width, uint32_t height, uint32_t pixel_format,
    const uint32_t bo_handles[4], const uint32_t pitches[4],
    const uint32_t offsets[4], const uint64_t modifier[4],
    uint32_t *buf_id, uint32_t flags
) {
    (void)fd;
    addfb2mod_calls++;
    last_addfb_flags = flags;
    record_addfb_args(width, height, pixel_format, bo_handles, pitches, offsets, modifier);
    if (addfbmod_rc != 0) {
        errno = addfbmod_errno ? addfbmod_errno : EINVAL;
        return addfbmod_rc;
    }
    if (buf_id) *buf_id = addfb_zero_id ? 0u : next_fb_id++;
    return 0;
}

int drmModeRmFB(int fd, uint32_t bufferId) {
    (void)fd;
    rmfb_calls++;
    last_rmfb_id = bufferId;
    return 0;
}

int drmIoctl(int fd, unsigned long request, void *arg) {
    (void)fd;
    if (request == DRM_IOCTL_GEM_CLOSE) {
        const struct drm_gem_close *cl = (const struct drm_gem_close *)arg;
        if (gem_close_calls < (int)(sizeof(gem_closed) / sizeof(gem_closed[0])) && cl) {
            gem_closed[gem_close_calls] = cl->handle;
        }
        gem_close_calls++;
        return 0;
    }
    errno = ENOTTY;
    return -1;
}

static int gem_closed_count(uint32_t handle) {
    int n = 0;
    for (int i = 0; i < gem_close_calls; i++) {
        if (gem_closed[i] == handle) n++;
    }
    return n;
}

// ---------- GBM mocks ----------

typedef struct {
    uint32_t plane_count;
    int fds[4];
    uint32_t strides[4];
    uint32_t offsets[4];
    uint64_t modifier;
} MockBoShape;

struct gbm_device {
    uint32_t magic;
    int fd;
};

struct gbm_bo {
    uint32_t magic;
    uint32_t width;
    uint32_t height;
    uint32_t format;
    uint32_t flags;
    MockBoShape shape;
};

#define GBM_DEV_MAGIC 0x47444d44u
#define GBM_BO_MAGIC  0x47424d42u

static int gbm_create_dev_calls;
static int gbm_destroy_dev_calls;
static int gbm_last_dev_fd;
static int gbm_create_dev_fail;

static int gbm_bo_create_calls;
static int gbm_bo_create_mod_calls;
static int gbm_bo_destroy_calls;
static int gbm_bo_fail;
static uint32_t gbm_last_bo_flags;
static uint64_t gbm_last_mods[4];
static unsigned gbm_last_mod_count;
static MockBoShape gbm_shape;

static void set_default_gbm_shape(void) {
    memset(&gbm_shape, 0, sizeof(gbm_shape));
    gbm_shape.plane_count = 1u;
    for (int i = 0; i < 4; i++) {
        gbm_shape.fds[i] = 100 + i;
        gbm_shape.strides[i] = 64u + (uint32_t)i * 4u;
        gbm_shape.offsets[i] = (uint32_t)i * 16u;
    }
    gbm_shape.modifier = 0x1122334455667788ULL;
}

struct gbm_device *gbm_create_device(int fd) {
    gbm_create_dev_calls++;
    gbm_last_dev_fd = fd;
    if (gbm_create_dev_fail) return NULL;
    struct gbm_device *dev = (struct gbm_device *)calloc(1, sizeof(*dev));
    if (!dev) return NULL;
    dev->magic = GBM_DEV_MAGIC;
    dev->fd = fd;
    return dev;
}

void gbm_device_destroy(struct gbm_device *gbm) {
    gbm_destroy_dev_calls++;
    CHECK(gbm != NULL);
    CHECK(gbm->magic == GBM_DEV_MAGIC);
    gbm->magic = 0u;
    free(gbm);
}

static struct gbm_bo *make_mock_bo(
    uint32_t width, uint32_t height, uint32_t format, uint32_t flags
) {
    if (gbm_bo_fail) return NULL;
    struct gbm_bo *bo = (struct gbm_bo *)calloc(1, sizeof(*bo));
    if (!bo) return NULL;
    bo->magic = GBM_BO_MAGIC;
    bo->width = width;
    bo->height = height;
    bo->format = format;
    bo->flags = flags;
    bo->shape = gbm_shape;
    return bo;
}

struct gbm_bo *gbm_bo_create(
    struct gbm_device *gbm, uint32_t width, uint32_t height,
    uint32_t format, uint32_t flags
) {
    CHECK(gbm != NULL);
    CHECK(gbm->magic == GBM_DEV_MAGIC);
    gbm_bo_create_calls++;
    gbm_last_bo_flags = flags;
    gbm_last_mod_count = 0u;
    memset(gbm_last_mods, 0, sizeof(gbm_last_mods));
    return make_mock_bo(width, height, format, flags);
}

struct gbm_bo *gbm_bo_create_with_modifiers2(
    struct gbm_device *gbm, uint32_t width, uint32_t height,
    uint32_t format, const uint64_t *modifiers,
    const unsigned int count, uint32_t flags
) {
    CHECK(gbm != NULL);
    CHECK(gbm->magic == GBM_DEV_MAGIC);
    gbm_bo_create_mod_calls++;
    gbm_last_bo_flags = flags;
    gbm_last_mod_count = count;
    for (unsigned i = 0; i < 4u; i++) {
        gbm_last_mods[i] = (modifiers && i < count) ? modifiers[i] : 0u;
    }
    return make_mock_bo(width, height, format, flags);
}

uint32_t gbm_bo_get_width(struct gbm_bo *bo) { CHECK(bo && bo->magic == GBM_BO_MAGIC); return bo->width; }
uint32_t gbm_bo_get_height(struct gbm_bo *bo) { CHECK(bo && bo->magic == GBM_BO_MAGIC); return bo->height; }
uint32_t gbm_bo_get_format(struct gbm_bo *bo) { CHECK(bo && bo->magic == GBM_BO_MAGIC); return bo->format; }
uint32_t gbm_bo_get_stride_for_plane(struct gbm_bo *bo, int plane) {
    CHECK(bo && bo->magic == GBM_BO_MAGIC);
    CHECK(plane >= 0 && plane < 4);
    return bo->shape.strides[plane];
}
uint32_t gbm_bo_get_offset(struct gbm_bo *bo, int plane) {
    CHECK(bo && bo->magic == GBM_BO_MAGIC);
    CHECK(plane >= 0 && plane < 4);
    return bo->shape.offsets[plane];
}
int gbm_bo_get_fd_for_plane(struct gbm_bo *bo, int plane) {
    CHECK(bo && bo->magic == GBM_BO_MAGIC);
    CHECK(plane >= 0 && plane < 4);
    return bo->shape.fds[plane];
}
uint64_t gbm_bo_get_modifier(struct gbm_bo *bo) {
    CHECK(bo && bo->magic == GBM_BO_MAGIC);
    return bo->shape.modifier;
}
int gbm_bo_get_plane_count(struct gbm_bo *bo) {
    CHECK(bo && bo->magic == GBM_BO_MAGIC);
    return (int)bo->shape.plane_count;
}
void gbm_bo_destroy(struct gbm_bo *bo) {
    gbm_bo_destroy_calls++;
    CHECK(bo != NULL);
    CHECK(bo->magic == GBM_BO_MAGIC);
    bo->magic = 0u;
    free(bo);
}

// ---------- Test helpers ----------

static int count_open_fds(void) {
    int n = 0;
    for (int fd = 0; fd < 1024; fd++) {
        if (fcntl(fd, F_GETFD) != -1) n++;
    }
    return n;
}

static void reset_mocks(void) {
    prime_calls = 0;
    prime_fail = 0;
    prime_fail_on_call = 0;
    prime_force_fail_fd = -1;
    prime_force_zero_fd = -1;

    addfb2_calls = 0;
    addfb2mod_calls = 0;
    rmfb_calls = 0;
    addfb_rc = 0;
    addfb_errno = 0;
    addfbmod_rc = 0;
    addfbmod_errno = 0;
    addfb_zero_id = 0;
    next_fb_id = 1u;
    memset(last_addfb_handles, 0, sizeof(last_addfb_handles));
    memset(last_addfb_pitches, 0, sizeof(last_addfb_pitches));
    memset(last_addfb_offsets, 0, sizeof(last_addfb_offsets));
    memset(last_addfb_mods, 0, sizeof(last_addfb_mods));
    last_addfb_format = 0u;
    last_addfb_width = 0u;
    last_addfb_height = 0u;
    last_addfb_flags = 0u;
    last_rmfb_id = 0u;

    gem_close_calls = 0;
    memset(gem_closed, 0, sizeof(gem_closed));

    gbm_create_dev_calls = 0;
    gbm_destroy_dev_calls = 0;
    gbm_last_dev_fd = -1;
    gbm_create_dev_fail = 0;
    gbm_bo_create_calls = 0;
    gbm_bo_create_mod_calls = 0;
    gbm_bo_destroy_calls = 0;
    gbm_bo_fail = 0;
    gbm_last_bo_flags = 0u;
    memset(gbm_last_mods, 0, sizeof(gbm_last_mods));
    gbm_last_mod_count = 0u;
    set_default_gbm_shape();
}

static void test_dmabuf_guards_and_negative_fds(uint64_t drm_id) {
    reset_mocks();
    uint32_t strides[4] = { 64u, 32u, 16u, 8u };
    uint32_t offsets[4] = { 0u, 0u, 0u, 0u };
    uint64_t mods[4] = { 0u, 0u, 0u, 0u };
    int32_t fds[4] = { 5, 6, 7, 8 };

    CHECK(vein_drm_add_fb_from_dmabuf_planes(0u, 64u, 64u, DRM_FORMAT_ARGB8888,
          1u, strides, offsets, mods, fds) == 0u);
    CHECK(vein_drm_add_fb_from_dmabuf_planes(drm_id, 0u, 64u, DRM_FORMAT_ARGB8888,
          1u, strides, offsets, mods, fds) == 0u);
    CHECK(vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 0u, DRM_FORMAT_ARGB8888,
          1u, strides, offsets, mods, fds) == 0u);
    CHECK(vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 64u, DRM_FORMAT_ARGB8888,
          0u, strides, offsets, mods, fds) == 0u);
    CHECK(vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 64u, DRM_FORMAT_ARGB8888,
          5u, strides, offsets, mods, fds) == 0u);
    CHECK(vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 64u, DRM_FORMAT_ARGB8888,
          1u, NULL, offsets, mods, fds) == 0u);
    CHECK(vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 64u, DRM_FORMAT_ARGB8888,
          1u, strides, NULL, mods, fds) == 0u);
    CHECK(vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 64u, DRM_FORMAT_ARGB8888,
          1u, strides, offsets, NULL, fds) == 0u);
    CHECK(vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 64u, DRM_FORMAT_ARGB8888,
          1u, strides, offsets, mods, NULL) == 0u);
    CHECK(vein_drm_add_fb_from_dmabuf(drm_id, 64u, 64u, DRM_FORMAT_ARGB8888,
          64u, 0u, 0u, -1) == 0u);
    CHECK(prime_calls == 0);
    CHECK(addfb2_calls == 0);
    CHECK(addfb2mod_calls == 0);
    CHECK(gem_close_calls == 0);

    // Negative plane fd after a valid first plane closes the acquired handle.
    fds[1] = -1;
    CHECK(vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 64u, DRM_FORMAT_ARGB8888,
          2u, strides, offsets, mods, fds) == 0u);
    CHECK(prime_calls == 1);
    CHECK(addfb2_calls == 0);
    CHECK(gem_close_calls == 1);
    CHECK(gem_closed[0] == prime_handle_for_fd(5));

    // First plane negative: no GEM handle acquired and no close.
    reset_mocks();
    fds[0] = -1;
    CHECK(vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 64u, DRM_FORMAT_ARGB8888,
          1u, strides, offsets, mods, fds) == 0u);
    CHECK(prime_calls == 0);
    CHECK(addfb2_calls == 0);
    CHECK(gem_close_calls == 0);
}

static void test_dmabuf_success_and_rm(uint64_t drm_id) {
    reset_mocks();
    uint32_t stride = 256u;
    uint32_t offset = 0u;
    uint64_t mod = 0u;
    int32_t fd = 5;

    uint32_t fb = vein_drm_add_fb_from_dmabuf(drm_id, 640u, 480u,
        DRM_FORMAT_ARGB8888, stride, offset, mod, fd);
    CHECK(fb == 1u);
    CHECK(prime_calls == 1);
    CHECK(addfb2_calls == 1);
    CHECK(addfb2mod_calls == 0);
    CHECK(last_addfb_width == 640u);
    CHECK(last_addfb_height == 480u);
    CHECK(last_addfb_format == DRM_FORMAT_ARGB8888);
    CHECK(last_addfb_handles[0] == prime_handle_for_fd(fd));
    CHECK(last_addfb_pitches[0] == stride);
    CHECK(last_addfb_offsets[0] == offset);
    CHECK(last_addfb_flags == 0u);
    CHECK(rmfb_calls == 0);
    CHECK(gem_close_calls == 0);

    vein_drm_rm_fb(drm_id, fb);
    CHECK(rmfb_calls == 1);
    CHECK(last_rmfb_id == fb);
    CHECK(gem_close_calls == 1);
    CHECK(gem_closed[0] == prime_handle_for_fd(fd));

    // Removing zero/unknown ids still calls drmModeRmFB for non-zero ids but
    // never invents GEM closes for untracked framebuffers.
    vein_drm_rm_fb(drm_id, 0u);
    CHECK(rmfb_calls == 1);
    vein_drm_rm_fb(drm_id, 999u);
    CHECK(rmfb_calls == 2);
    CHECK(gem_close_calls == 1);
    vein_drm_rm_fb(0u, fb);
    CHECK(rmfb_calls == 2);
}

static void test_dmabuf_handle_dedup(uint64_t drm_id) {
    // Duplicate GEM handle within a single multi-plane framebuffer.
    reset_mocks();
    uint32_t strides[4] = { 100u, 50u, 0u, 0u };
    uint32_t offsets[4] = { 0u, 100u, 0u, 0u };
    uint64_t mods[4] = { 0u, 0u, 0u, 0u };
    int32_t fds[4] = { 7, 7, 7, 7 };
    uint32_t fb = vein_drm_add_fb_from_dmabuf_planes(drm_id, 128u, 128u,
        DRM_FORMAT_NV12, 3u, strides, offsets, mods, fds);
    CHECK(fb == 1u);
    CHECK(prime_calls == 3);
    CHECK(addfb2_calls == 1);
    uint32_t h7 = prime_handle_for_fd(7);
    CHECK(last_addfb_handles[0] == h7);
    CHECK(last_addfb_handles[1] == h7);
    CHECK(last_addfb_handles[2] == h7);
    CHECK(last_addfb_pitches[1] == 50u);
    CHECK(last_addfb_offsets[1] == 100u);
    vein_drm_rm_fb(drm_id, fb);
    CHECK(rmfb_calls == 1);
    CHECK(gem_close_calls == 1);
    CHECK(gem_closed_count(h7) == 1);

    // Shared handle across two framebuffers: kept alive until the last user.
    reset_mocks();
    uint32_t fb1 = vein_drm_add_fb_from_dmabuf(drm_id, 64u, 64u,
        DRM_FORMAT_ARGB8888, 128u, 0u, 0u, 8);
    uint32_t fb2 = vein_drm_add_fb_from_dmabuf(drm_id, 64u, 64u,
        DRM_FORMAT_ARGB8888, 128u, 0u, 0u, 8);
    CHECK(fb1 == 1u);
    CHECK(fb2 == 2u);
    CHECK(prime_calls == 2);
    CHECK(addfb2_calls == 2);
    uint32_t h8 = prime_handle_for_fd(8);
    CHECK(last_addfb_handles[0] == h8);
    vein_drm_rm_fb(drm_id, fb1);
    CHECK(rmfb_calls == 1);
    CHECK(gem_close_calls == 0);
    vein_drm_rm_fb(drm_id, fb2);
    CHECK(rmfb_calls == 2);
    CHECK(gem_close_calls == 1);
    CHECK(gem_closed_count(h8) == 1);
}

static void test_dmabuf_failed_addfb_cleanup(uint64_t drm_id) {
    // Failed AddFB2 with duplicate plane handles closes each unique handle once.
    reset_mocks();
    addfb_rc = -1;
    addfb_errno = ENOMEM;
    uint32_t strides[4] = { 64u, 64u, 64u, 64u };
    uint32_t offsets[4] = { 0u, 64u, 128u, 0u };
    uint64_t mods[4] = { 0u, 0u, 0u, 0u };
    int32_t fds[4] = { 9, 9, 10, 10 };
    uint32_t fb = vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 64u,
        DRM_FORMAT_ARGB8888, 3u, strides, offsets, mods, fds);
    CHECK(fb == 0u);
    CHECK(prime_calls == 3);
    CHECK(addfb2_calls == 1);
    CHECK(addfb2mod_calls == 0);
    uint32_t h9 = prime_handle_for_fd(9);
    uint32_t h10 = prime_handle_for_fd(10);
    CHECK(gem_close_calls == 2);
    CHECK(gem_closed_count(h9) == 1);
    CHECK(gem_closed_count(h10) == 1);

    // Failed AddFB2 must not close a handle still owned by a live framebuffer.
    reset_mocks();
    uint32_t live_fb = vein_drm_add_fb_from_dmabuf(drm_id, 32u, 32u,
        DRM_FORMAT_ARGB8888, 128u, 0u, 0u, 9);
    CHECK(live_fb == 1u);
    CHECK(gem_close_calls == 0);
    addfb_rc = -1;
    addfb_errno = EINVAL;
    int32_t fds2[4] = { 9, 10, 0, 0 };
    uint32_t fb2 = vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 64u,
        DRM_FORMAT_ARGB8888, 2u, strides, offsets, mods, fds2);
    CHECK(fb2 == 0u);
    CHECK(prime_calls == 3);
    CHECK(gem_close_calls == 1);
    CHECK(gem_closed[0] == h10);
    CHECK(gem_closed_count(h9) == 0);
    vein_drm_rm_fb(drm_id, live_fb);
    CHECK(gem_close_calls == 2);
    CHECK(gem_closed_count(h9) == 1);

    // Success with a zero buffer id is treated as failure and rolled back.
    reset_mocks();
    addfb_zero_id = 1;
    uint32_t fb3 = vein_drm_add_fb_from_dmabuf(drm_id, 16u, 16u,
        DRM_FORMAT_ARGB8888, 64u, 0u, 0u, 11);
    CHECK(fb3 == 0u);
    CHECK(addfb2_calls == 1);
    CHECK(gem_close_calls == 1);
    CHECK(gem_closed_count(prime_handle_for_fd(11)) == 1);

    // Partial GEM import failure closes only the handles already acquired.
    reset_mocks();
    prime_fail_on_call = 2;
    int32_t fds3[4] = { 11, 12, 0, 0 };
    uint32_t fb4 = vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 64u,
        DRM_FORMAT_ARGB8888, 2u, strides, offsets, mods, fds3);
    CHECK(fb4 == 0u);
    CHECK(prime_calls == 2);
    CHECK(addfb2_calls == 0);
    CHECK(gem_close_calls == 1);
    CHECK(gem_closed_count(prime_handle_for_fd(11)) == 1);

    // drmPrimeFDToHandle reports a zero handle: no close, no AddFB2.
    reset_mocks();
    prime_force_zero_fd = 13;
    uint32_t fb5 = vein_drm_add_fb_from_dmabuf(drm_id, 64u, 64u,
        DRM_FORMAT_ARGB8888, 64u, 0u, 0u, 13);
    CHECK(fb5 == 0u);
    CHECK(prime_calls == 1);
    CHECK(addfb2_calls == 0);
    CHECK(gem_close_calls == 0);
}

static void test_dmabuf_modifiers(uint64_t drm_id) {
    reset_mocks();
    uint32_t stride = 128u;
    uint32_t offset = 16u;
    uint64_t mod = 0x0100000000000001ULL;
    uint32_t fb = vein_drm_add_fb_from_dmabuf(drm_id, 64u, 64u,
        DRM_FORMAT_ARGB8888, stride, offset, mod, 14);
    CHECK(fb == 1u);
    CHECK(addfb2mod_calls == 1);
    CHECK(addfb2_calls == 0);
    CHECK(last_addfb_mods[0] == mod);
    CHECK(last_addfb_handles[0] == prime_handle_for_fd(14));
    CHECK(last_addfb_flags == DRM_MODE_FB_MODIFIERS);
    vein_drm_rm_fb(drm_id, fb);
    CHECK(gem_close_calls == 1);

    // WithModifiers returns EOPNOTSUPP -> fallback to AddFB2.
    reset_mocks();
    addfbmod_rc = -1;
    addfbmod_errno = EOPNOTSUPP;
    fb = vein_drm_add_fb_from_dmabuf(drm_id, 64u, 64u,
        DRM_FORMAT_ARGB8888, stride, offset, mod, 14);
    CHECK(fb == 1u);
    CHECK(addfb2mod_calls == 1);
    CHECK(addfb2_calls == 1);
    vein_drm_rm_fb(drm_id, fb);
    CHECK(gem_close_calls == 1);

    // WithModifiers returns ENOSYS -> also falls back.
    reset_mocks();
    addfbmod_rc = -1;
    addfbmod_errno = ENOSYS;
    fb = vein_drm_add_fb_from_dmabuf(drm_id, 64u, 64u,
        DRM_FORMAT_ARGB8888, stride, offset, mod, 14);
    CHECK(fb == 1u);
    CHECK(addfb2mod_calls == 1);
    CHECK(addfb2_calls == 1);
    vein_drm_rm_fb(drm_id, fb);
    CHECK(gem_close_calls == 1);

    // Hard WithModifiers failure (EINVAL) does not fall back and rolls back.
    reset_mocks();
    addfbmod_rc = -1;
    addfbmod_errno = EINVAL;
    uint32_t strides[4] = { 64u, 64u, 0u, 0u };
    uint32_t offsets[4] = { 0u, 64u, 0u, 0u };
    uint64_t mods[4] = { mod, mod, 0u, 0u };
    int32_t fds[4] = { 15, 15, 0, 0 };
    fb = vein_drm_add_fb_from_dmabuf_planes(drm_id, 64u, 64u,
        DRM_FORMAT_ARGB8888, 2u, strides, offsets, mods, fds);
    CHECK(fb == 0u);
    CHECK(addfb2mod_calls == 1);
    CHECK(addfb2_calls == 0);
    CHECK(gem_close_calls == 1);
    CHECK(gem_closed_count(prime_handle_for_fd(15)) == 1);

    // DRM_FORMAT_MOD_INVALID is treated as "no modifier" -> plain AddFB2.
    reset_mocks();
    fb = vein_drm_add_fb_from_dmabuf(drm_id, 64u, 64u,
        DRM_FORMAT_ARGB8888, stride, offset, DRM_FORMAT_MOD_INVALID, 14);
    CHECK(fb == 1u);
    CHECK(addfb2mod_calls == 0);
    CHECK(addfb2_calls == 1);
    vein_drm_rm_fb(drm_id, fb);
    CHECK(gem_close_calls == 1);
}

static void test_dmabuf_table_exhaustion(uint64_t drm_id) {
    reset_mocks();
    uint32_t fbs[MAX_DMABUF_FBS];
    for (uint32_t i = 0; i < MAX_DMABUF_FBS; i++) {
        int32_t fd = (int32_t)(20u + i);
        uint32_t stride = 64u + i;
        uint32_t offset = i;
        uint64_t mod = 0u;
        fbs[i] = vein_drm_add_fb_from_dmabuf(drm_id, 32u + i, 32u + i,
            DRM_FORMAT_ARGB8888, stride, offset, mod, fd);
        CHECK(fbs[i] == i + 1u);
    }
    CHECK(prime_calls == (int)MAX_DMABUF_FBS);
    CHECK(addfb2_calls == (int)MAX_DMABUF_FBS);
    CHECK(gem_close_calls == 0);

    // Table full: must fail before adding a GEM handle or calling AddFB2.
    CHECK(vein_drm_add_fb_from_dmabuf(drm_id, 8u, 8u,
        DRM_FORMAT_ARGB8888, 64u, 0u, 0u, 99) == 0u);
    CHECK(prime_calls == (int)MAX_DMABUF_FBS);
    CHECK(addfb2_calls == (int)MAX_DMABUF_FBS);
    CHECK(gem_close_calls == 0);

    // Free one slot, then the next allocation succeeds in that slot.
    vein_drm_rm_fb(drm_id, fbs[0]);
    CHECK(rmfb_calls == 1);
    CHECK(gem_close_calls == 1);
    uint32_t reused = vein_drm_add_fb_from_dmabuf(drm_id, 8u, 8u,
        DRM_FORMAT_ARGB8888, 64u, 0u, 0u, 99);
    CHECK(reused == (uint32_t)(MAX_DMABUF_FBS + 1u));
    CHECK(prime_calls == (int)MAX_DMABUF_FBS + 1);
    CHECK(addfb2_calls == (int)MAX_DMABUF_FBS + 1);
    CHECK(gem_close_calls == 1);

    for (uint32_t i = 1; i < MAX_DMABUF_FBS; i++) {
        vein_drm_rm_fb(drm_id, fbs[i]);
    }
    vein_drm_rm_fb(drm_id, reused);
    CHECK(rmfb_calls == 2 + (int)(MAX_DMABUF_FBS - 1u));
    CHECK(gem_close_calls == (int)MAX_DMABUF_FBS + 1);
    CHECK(gem_closed_count(prime_handle_for_fd(20)) == 1);
    CHECK(gem_closed_count(prime_handle_for_fd(99)) == 1);
}

static void test_gbm_lifecycle_and_table(void) {
    reset_mocks();
    VeinGbmExport exp;
    memset(&exp, 0, sizeof(exp));

    CHECK(vein_gbm_create_device(-1) == 0u);
    CHECK(gbm_create_dev_calls == 0);
    uint64_t gbm_id = vein_gbm_create_device(7);
    CHECK(gbm_id == 1u);
    CHECK(gbm_create_dev_calls == 1);
    CHECK(gbm_last_dev_fd == 7);

    // Argument and id guards: none of these should invoke gbm_bo_create*.
    CHECK(vein_gbm_bo_create(0u, 64u, 64u, GBM_FORMAT_ARGB8888,
        NULL, 0u, 0u, &exp) == 0u);
    CHECK(vein_gbm_bo_create(9u, 64u, 64u, GBM_FORMAT_ARGB8888,
        NULL, 0u, 0u, &exp) == 0u);
    CHECK(vein_gbm_bo_create(gbm_id, 0u, 64u, GBM_FORMAT_ARGB8888,
        NULL, 0u, 0u, &exp) == 0u);
    CHECK(vein_gbm_bo_create(gbm_id, 64u, 0u, GBM_FORMAT_ARGB8888,
        NULL, 0u, 0u, &exp) == 0u);
    CHECK(vein_gbm_bo_create(gbm_id, 64u, 64u, GBM_FORMAT_ARGB8888,
        NULL, 0u, 0u, NULL) == 0u);
    CHECK(gbm_bo_create_calls == 0);
    CHECK(gbm_bo_create_mod_calls == 0);

    // Failed gbm_bo_create returns 0 and does not consume a handle/slot.
    gbm_bo_fail = 1;
    CHECK(vein_gbm_bo_create(gbm_id, 64u, 64u, GBM_FORMAT_ARGB8888,
        NULL, 0u, 0u, &exp) == 0u);
    CHECK(gbm_bo_create_calls == 1);
    gbm_bo_fail = 0;

    // Plain BO creation copies plane metadata, leaving unused planes as -1.
    set_default_gbm_shape();
    gbm_shape.plane_count = 2u;
    gbm_shape.fds[0] = 30;
    gbm_shape.fds[1] = 31;
    gbm_shape.strides[0] = 640u;
    gbm_shape.strides[1] = 320u;
    gbm_shape.offsets[0] = 0u;
    gbm_shape.offsets[1] = 2048u;
    gbm_shape.modifier = 0x123456789ABCDEF0ULL;
    memset(&exp, 0xA5, sizeof(exp));
    uint64_t bo1 = vein_gbm_bo_create(gbm_id, 640u, 480u,
        GBM_FORMAT_ARGB8888, NULL, 0u, GBM_BO_USE_RENDERING, &exp);
    CHECK(bo1 == 1u);
    CHECK(gbm_bo_create_calls == 2);
    CHECK(gbm_bo_create_mod_calls == 0);
    CHECK(gbm_last_bo_flags == GBM_BO_USE_RENDERING);
    CHECK(exp.bo_handle == bo1);
    CHECK(exp.width == 640u);
    CHECK(exp.height == 480u);
    CHECK(exp.format == GBM_FORMAT_ARGB8888);
    CHECK(exp.modifier == 0x123456789ABCDEF0ULL);
    CHECK(exp.num_planes == 2u);
    CHECK(exp.fds[0] == 30);
    CHECK(exp.fds[1] == 31);
    CHECK(exp.fds[2] == -1);
    CHECK(exp.fds[3] == -1);
    CHECK(exp.strides[0] == 640u);
    CHECK(exp.strides[1] == 320u);
    CHECK(exp.offsets[0] == 0u);
    CHECK(exp.offsets[1] == 2048u);

    vein_gbm_bo_destroy(gbm_id, bo1);
    CHECK(gbm_bo_destroy_calls == 1);
    vein_gbm_bo_destroy(gbm_id, bo1); // stale handle no-op
    CHECK(gbm_bo_destroy_calls == 1);
    vein_gbm_bo_destroy(gbm_id, 0u);
    CHECK(gbm_bo_destroy_calls == 1);
    vein_gbm_bo_destroy(0u, bo1);
    CHECK(gbm_bo_destroy_calls == 1);

    // Modifier BO creation routes to gbm_bo_create_with_modifiers2.
    uint64_t mods[2] = { 0xAAAULL, 0xBBBULL };
    set_default_gbm_shape();
    gbm_shape.plane_count = 1u;
    gbm_shape.fds[0] = 40;
    memset(&exp, 0, sizeof(exp));
    uint64_t bo2 = vein_gbm_bo_create(gbm_id, 128u, 64u,
        GBM_FORMAT_XRGB8888, mods, 2u, GBM_BO_USE_SCANOUT, &exp);
    CHECK(bo2 != 0u);
    CHECK(gbm_bo_create_mod_calls == 1);
    CHECK(gbm_last_mod_count == 2u);
    CHECK(gbm_last_mods[0] == 0xAAAULL);
    CHECK(gbm_last_mods[1] == 0xBBBULL);
    CHECK(gbm_last_bo_flags == GBM_BO_USE_SCANOUT);
    CHECK(exp.num_planes == 1u);
    CHECK(exp.fds[0] == 40);
    CHECK(exp.fds[1] == -1);

    // Failed modifier BO creation returns 0.
    gbm_bo_fail = 1;
    CHECK(vein_gbm_bo_create(gbm_id, 128u, 64u,
        GBM_FORMAT_XRGB8888, mods, 2u, 0u, &exp) == 0u);
    CHECK(gbm_bo_create_mod_calls == 2);
    gbm_bo_fail = 0;

    // Plane count clamping: >4 clamps to 4; negative clamps to 0.
    set_default_gbm_shape();
    gbm_shape.plane_count = 7u;
    uint64_t bo3 = vein_gbm_bo_create(gbm_id, 64u, 64u,
        GBM_FORMAT_ARGB8888, NULL, 0u, 0u, &exp);
    CHECK(bo3 != 0u);
    CHECK(exp.num_planes == VEIN_MAX_DMABUF_PLANES);
    CHECK(exp.fds[0] == 100);
    CHECK(exp.fds[3] == 103);
    vein_gbm_bo_destroy(gbm_id, bo3);
    gbm_shape.plane_count = (uint32_t)-1;
    uint64_t bo4 = vein_gbm_bo_create(gbm_id, 64u, 64u,
        GBM_FORMAT_ARGB8888, NULL, 0u, 0u, &exp);
    CHECK(bo4 != 0u);
    CHECK(exp.num_planes == 0u);
    for (int i = 0; i < 4; i++) CHECK(exp.fds[i] == -1);
    vein_gbm_bo_destroy(gbm_id, bo4);
    vein_gbm_bo_destroy(gbm_id, bo2);

    // Exhaust VEIN_MAX_GBM_BOS=256; the 257th allocation fails before touching
    // gbm_bo_create. Destroying the device releases all 256 BOs.
    reset_mocks();
    set_default_gbm_shape();
    gbm_shape.plane_count = 1u;
    uint64_t handles[MAX_GBM_BOS];
    for (uint32_t i = 0; i < MAX_GBM_BOS; i++) {
        uint64_t h = vein_gbm_bo_create(gbm_id, 16u, 16u,
            GBM_FORMAT_ARGB8888, NULL, 0u, 0u, &exp);
        CHECK(h != 0u);
        handles[i] = h;
    }
    CHECK(gbm_bo_create_calls == (int)MAX_GBM_BOS);
    CHECK(vein_gbm_bo_create(gbm_id, 16u, 16u,
        GBM_FORMAT_ARGB8888, NULL, 0u, 0u, &exp) == 0u);
    CHECK(gbm_bo_create_calls == (int)MAX_GBM_BOS);

    // Distinct handles and destruction via device teardown.
    for (uint32_t i = 0; i < MAX_GBM_BOS; i++) {
        for (uint32_t j = i + 1u; j < MAX_GBM_BOS; j++) {
            CHECK(handles[i] != handles[j]);
        }
    }
    vein_gbm_destroy_device(gbm_id);
    CHECK(gbm_bo_destroy_calls == (int)MAX_GBM_BOS);
    CHECK(gbm_destroy_dev_calls == 1);
    CHECK(vein_gbm_bo_create(gbm_id, 16u, 16u,
        GBM_FORMAT_ARGB8888, NULL, 0u, 0u, &exp) == 0u);
    vein_gbm_destroy_device(gbm_id); // already destroyed: no-op
    vein_gbm_destroy_device(0u);
    CHECK(gbm_destroy_dev_calls == 1);

    // Device creation failure path returns 0 without leaving a slot.
    reset_mocks();
    gbm_create_dev_fail = 1;
    CHECK(vein_gbm_create_device(5) == 0u);
    CHECK(gbm_create_dev_calls == 1);
}

int main(void) {
    const int base_fds = count_open_fds();
    int devfd = open("/dev/null", O_RDONLY | O_CLOEXEC);
    CHECK(devfd >= 0);
    uint64_t drm_id = vein_drm_open_fd(devfd);
    CHECK(drm_id != 0u);

    test_dmabuf_guards_and_negative_fds(drm_id);
    test_dmabuf_success_and_rm(drm_id);
    test_dmabuf_handle_dedup(drm_id);
    test_dmabuf_failed_addfb_cleanup(drm_id);
    test_dmabuf_modifiers(drm_id);
    test_dmabuf_table_exhaustion(drm_id);
    test_gbm_lifecycle_and_table();

    // No framebuffers should remain tracked after the per-test cleanup.
    reset_mocks();
    vein_drm_close(drm_id);
    CHECK(rmfb_calls == 0);
    CHECK(gem_close_calls == 0);
    CHECK(vein_drm_add_fb_from_dmabuf(drm_id, 64u, 64u,
        DRM_FORMAT_ARGB8888, 64u, 0u, 0u, 5) == 0u);
    CHECK(close(devfd) == 0);
    CHECK(count_open_fds() == base_fds);

    printf("c_vein_drm_dmabuf_fb_asan: OK\n");
    return 0;
}
