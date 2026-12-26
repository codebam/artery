/*
 * ASan/UBSan harness for vein_drm_enum_plane_formats() with mocked libdrm
 * property/blob/plane entry points.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "vein_drm_gbm.c"

/* ------------------------------------------------------------------------- */
/* Mock libdrm state                                                          */
/* ------------------------------------------------------------------------- */

#define MOCK_PLANE_ID 41u
#define MOCK_IN_FORMATS_PROP_ID 700u
#define MOCK_IN_FORMATS_BLOB_ID 777u

static uint8_t g_blob[4096];
static size_t g_blob_len = 0u;
static int g_in_formats_present = 1;
static uint32_t g_in_formats_blob_id = MOCK_IN_FORMATS_BLOB_ID;
static int g_blob_null = 0;
static int g_get_plane_calls = 0;

static const uint32_t g_fallback_formats[5] = {
    0x34325258u, /* XRGB8888 */
    0x34325241u, /* ARGB8888 */
    0x34324241u, /* ABGR8888 */
    0x34324258u, /* XBGR8888 */
    0x36314752u, /* RG16 */
};
static const uint32_t g_fallback_count = 5u;

static void reset_mocks(void) {
    memset(g_blob, 0, sizeof(g_blob));
    g_blob_len = 0u;
    g_in_formats_present = 1;
    g_in_formats_blob_id = MOCK_IN_FORMATS_BLOB_ID;
    g_blob_null = 0;
    g_get_plane_calls = 0;
}

typedef struct {
    uint64_t formats;
    uint64_t modifier;
    uint32_t offset;
} MockMod;

static void setup_blob(const uint32_t *formats, uint32_t count_formats,
                       const MockMod *mods, uint32_t count_modifiers) {
    reset_mocks();
    struct drm_format_modifier_blob *hdr = (struct drm_format_modifier_blob *)g_blob;
    hdr->version = FORMAT_BLOB_CURRENT;
    hdr->flags = 0u;
    hdr->count_formats = count_formats;
    hdr->formats_offset = (uint32_t)sizeof(*hdr);
    hdr->count_modifiers = count_modifiers;
    uint32_t after_formats = hdr->formats_offset + count_formats * (uint32_t)sizeof(uint32_t);
    uint32_t mods_off = (after_formats + 7u) & ~7u;
    hdr->modifiers_offset = mods_off;
    assert((size_t)mods_off + (size_t)count_modifiers * sizeof(struct drm_format_modifier) <= sizeof(g_blob));
    if (count_formats > 0u) {
        assert(count_formats <= 512u);
        memcpy(g_blob + hdr->formats_offset, formats, (size_t)count_formats * sizeof(uint32_t));
    }
    for (uint32_t i = 0; i < count_modifiers; i++) {
        struct drm_format_modifier *m = (struct drm_format_modifier *)(g_blob + mods_off);
        m += i;
        m->formats = mods[i].formats;
        m->modifier = mods[i].modifier;
        m->offset = mods[i].offset;
        m->pad = 0u;
    }
    g_blob_len = (size_t)mods_off + (size_t)count_modifiers * sizeof(struct drm_format_modifier);
}

/* ------------------------------------------------------------------------- */
/* libdrm / GBM link stubs                                                    */
/* ------------------------------------------------------------------------- */

int drmSetClientCap(int fd, uint64_t capability, uint64_t value) {
    (void)fd; (void)capability; (void)value;
    return 0;
}

drmModeAtomicReq *drmModeAtomicAlloc(void) { return NULL; }
void drmModeAtomicFree(drmModeAtomicReq *req) { (void)req; }
int drmModeAtomicAddProperty(drmModeAtomicReq *req, uint32_t object_id, uint32_t property_id, uint64_t value) {
    (void)req; (void)object_id; (void)property_id; (void)value;
    return -1;
}
int drmModeAtomicCommit(int fd, drmModeAtomicReq *req, uint32_t flags, void *user_data) {
    (void)fd; (void)req; (void)flags; (void)user_data;
    return -1;
}

drmModeObjectProperties *drmModeObjectGetProperties(int fd, uint32_t object_id, uint32_t object_type) {
    (void)fd;
    if (!g_in_formats_present || object_type != DRM_MODE_OBJECT_PLANE || object_id != MOCK_PLANE_ID) {
        return NULL;
    }
    drmModeObjectProperties *p = (drmModeObjectProperties *)calloc(1, sizeof(*p));
    assert(p != NULL);
    p->count_props = 1u;
    p->props = (uint32_t *)calloc(1, sizeof(uint32_t));
    p->prop_values = (uint64_t *)calloc(1, sizeof(uint64_t));
    assert(p->props != NULL && p->prop_values != NULL);
    p->props[0] = MOCK_IN_FORMATS_PROP_ID;
    p->prop_values[0] = g_in_formats_blob_id;
    return p;
}
void drmModeFreeObjectProperties(drmModeObjectProperties *ptr) {
    if (!ptr) return;
    free(ptr->props);
    free(ptr->prop_values);
    free(ptr);
}

drmModePropertyRes *drmModeGetProperty(int fd, uint32_t propertyId) {
    (void)fd;
    if (propertyId != MOCK_IN_FORMATS_PROP_ID) return NULL;
    drmModePropertyRes *r = (drmModePropertyRes *)calloc(1, sizeof(*r));
    assert(r != NULL);
    r->prop_id = propertyId;
    r->flags = 0u;
    snprintf(r->name, sizeof(r->name), "IN_FORMATS");
    return r;
}
void drmModeFreeProperty(drmModePropertyRes *ptr) {
    if (!ptr) return;
    free(ptr->values);
    free(ptr->enums);
    free(ptr->blob_ids);
    free(ptr);
}

drmModePropertyBlobRes *drmModeGetPropertyBlob(int fd, uint32_t blob_id) {
    (void)fd;
    if (g_blob_null || blob_id != MOCK_IN_FORMATS_BLOB_ID) return NULL;
    drmModePropertyBlobRes *b = (drmModePropertyBlobRes *)calloc(1, sizeof(*b));
    assert(b != NULL);
    b->id = blob_id;
    b->length = (uint32_t)g_blob_len;
    b->data = malloc(g_blob_len ? g_blob_len : 1u);
    assert(b->data != NULL);
    if (g_blob_len > 0u) memcpy(b->data, g_blob, g_blob_len);
    return b;
}
void drmModeFreePropertyBlob(drmModePropertyBlobRes *ptr) {
    if (!ptr) return;
    free(ptr->data);
    free(ptr);
}

drmModePlane *drmModeGetPlane(int fd, uint32_t plane_id) {
    (void)fd;
    if (plane_id != MOCK_PLANE_ID) return NULL;
    g_get_plane_calls++;
    drmModePlane *p = (drmModePlane *)calloc(1, sizeof(*p));
    assert(p != NULL);
    p->plane_id = plane_id;
    p->count_formats = g_fallback_count;
    p->formats = (uint32_t *)calloc(g_fallback_count, sizeof(uint32_t));
    assert(p->formats != NULL);
    memcpy(p->formats, g_fallback_formats, g_fallback_count * sizeof(uint32_t));
    return p;
}
void drmModeFreePlane(drmModePlane *ptr) {
    if (!ptr) return;
    free(ptr->formats);
    free(ptr);
}

drmModeRes *drmModeGetResources(int fd) {
    (void)fd;
    drmModeRes *r = (drmModeRes *)calloc(1, sizeof(*r));
    assert(r != NULL);
    return r;
}
void drmModeFreeResources(drmModeRes *ptr) {
    if (!ptr) return;
    free(ptr->fbs);
    free(ptr->crtcs);
    free(ptr->connectors);
    free(ptr->encoders);
    free(ptr);
}

drmModePlaneRes *drmModeGetPlaneResources(int fd) {
    (void)fd;
    drmModePlaneRes *pr = (drmModePlaneRes *)calloc(1, sizeof(*pr));
    assert(pr != NULL);
    return pr;
}
void drmModeFreePlaneResources(drmModePlaneRes *ptr) {
    if (!ptr) return;
    free(ptr->planes);
    free(ptr);
}

/* Remaining symbols referenced by the production translation unit. */
int drmModeAddFB(int fd, uint32_t width, uint32_t height, uint8_t depth, uint8_t bpp,
                 uint32_t pitch, uint32_t bo_handle, uint32_t *buf_id) {
    (void)fd; (void)width; (void)height; (void)depth; (void)bpp;
    (void)pitch; (void)bo_handle; (void)buf_id;
    return -1;
}
int drmModeAddFB2(int fd, uint32_t width, uint32_t height, uint32_t pixel_format,
                  const uint32_t bo_handles[4], const uint32_t pitches[4],
                  const uint32_t offsets[4], uint32_t *buf_id, uint32_t flags) {
    (void)fd; (void)width; (void)height; (void)pixel_format;
    (void)bo_handles; (void)pitches; (void)offsets; (void)buf_id; (void)flags;
    return -1;
}
int drmModeAddFB2WithModifiers(int fd, uint32_t width, uint32_t height, uint32_t pixel_format,
                               const uint32_t bo_handles[4], const uint32_t pitches[4],
                               const uint32_t offsets[4], const uint64_t modifier[4],
                               uint32_t *buf_id, uint32_t flags) {
    (void)fd; (void)width; (void)height; (void)pixel_format;
    (void)bo_handles; (void)pitches; (void)offsets; (void)modifier; (void)buf_id; (void)flags;
    return -1;
}
int drmModeCreateLease(int fd, const uint32_t *objects, int num_objects, int flags, uint32_t *lessee_id) {
    (void)fd; (void)objects; (void)num_objects; (void)flags; (void)lessee_id;
    return -1;
}
int drmModeCreatePropertyBlob(int fd, const void *data, size_t length, uint32_t *id) {
    (void)fd; (void)data; (void)length; (void)id;
    return -1;
}
int drmModeDestroyPropertyBlob(int fd, uint32_t id) { (void)fd; (void)id; return 0; }
void drmModeFreeConnector(drmModeConnector *ptr) { (void)ptr; }
drmModeConnector *drmModeGetConnector(int fd, uint32_t connector_id) {
    (void)fd; (void)connector_id;
    return NULL;
}
void drmModeFreeEncoder(drmModeEncoder *ptr) { (void)ptr; }
drmModeEncoder *drmModeGetEncoder(int fd, uint32_t encoder_id) {
    (void)fd; (void)encoder_id;
    return NULL;
}
void drmModeFreeCrtc(drmModeCrtc *ptr) { (void)ptr; }
drmModeCrtc *drmModeGetCrtc(int fd, uint32_t crtcId) {
    (void)fd; (void)crtcId;
    return NULL;
}
int drmModeConnectorSetProperty(int fd, uint32_t connector_id, uint32_t property_id, uint64_t value) {
    (void)fd; (void)connector_id; (void)property_id; (void)value;
    return -1;
}
int drmHandleEvent(int fd, drmEventContext *evctx) { (void)fd; (void)evctx; return -1; }
int drmDropMaster(int fd) { (void)fd; return -1; }
int drmGetCap(int fd, uint64_t capability, uint64_t *value) {
    (void)fd; (void)capability; (void)value;
    return -1;
}
int drmIoctl(int fd, unsigned long request, void *arg) {
    (void)fd; (void)request; (void)arg;
    return -1;
}
int drmModeMoveCursor(int fd, uint32_t crtc, int x, int y) {
    (void)fd; (void)crtc; (void)x; (void)y;
    return -1;
}
int drmModePageFlip(int fd, uint32_t crtc_id, uint32_t fb_id, uint32_t flags, void *user_data) {
    (void)fd; (void)crtc_id; (void)fb_id; (void)flags; (void)user_data;
    return -1;
}
int drmModeRevokeLease(int fd, uint32_t lessee_id) { (void)fd; (void)lessee_id; return -1; }
int drmModeRmFB(int fd, uint32_t fb_id) { (void)fd; (void)fb_id; return 0; }
int drmModeSetCrtc(int fd, uint32_t crtc_id, uint32_t buffer_id, uint32_t x, uint32_t y,
                   uint32_t *connectors, int count_connectors, drmModeModeInfoPtr mode) {
    (void)fd; (void)crtc_id; (void)buffer_id; (void)x; (void)y;
    (void)connectors; (void)count_connectors; (void)mode;
    return -1;
}
int drmModeSetCursor(int fd, uint32_t crtc, uint32_t bo_handle, uint32_t width, uint32_t height) {
    (void)fd; (void)crtc; (void)bo_handle; (void)width; (void)height;
    return -1;
}
int drmModeSetCursor2(int fd, uint32_t crtc, uint32_t bo_handle, uint32_t width, uint32_t height,
                      int32_t hot_x, int32_t hot_y) {
    (void)fd; (void)crtc; (void)bo_handle; (void)width; (void)height;
    (void)hot_x; (void)hot_y;
    return -1;
}
int drmPrimeFDToHandle(int fd, int prime_fd, uint32_t *handle) {
    (void)fd; (void)prime_fd; (void)handle;
    return -1;
}
int drmSyncobjCreate(int fd, uint32_t flags, uint32_t *handle) {
    (void)fd; (void)flags; (void)handle;
    return -1;
}
int drmSyncobjDestroy(int fd, uint32_t handle) { (void)fd; (void)handle; return -1; }
int drmSyncobjFDToHandle(int fd, int fd_in, uint32_t *handle) {
    (void)fd; (void)fd_in; (void)handle;
    return -1;
}
int drmSyncobjTimelineSignal(int fd, const uint32_t *handles, uint64_t *points, uint32_t count_handles) {
    (void)fd; (void)handles; (void)points; (void)count_handles;
    return -1;
}
int drmSyncobjTimelineWait(int fd, uint32_t *handles, uint64_t *points, unsigned int num_handles,
                           int64_t timeout_nsec, unsigned int flags, uint32_t *first_signaled) {
    (void)fd; (void)handles; (void)points; (void)num_handles;
    (void)timeout_nsec; (void)flags; (void)first_signaled;
    return -1;
}
struct gbm_bo *gbm_bo_create(struct gbm_device *gbm, uint32_t w, uint32_t h, uint32_t format, uint32_t flags) {
    (void)gbm; (void)w; (void)h; (void)format; (void)flags;
    return NULL;
}
struct gbm_bo *gbm_bo_create_with_modifiers2(struct gbm_device *gbm, uint32_t w, uint32_t h,
                                             uint32_t format, const uint64_t *modifiers,
                                             const unsigned int count, uint32_t flags) {
    (void)gbm; (void)w; (void)h; (void)format; (void)modifiers; (void)count; (void)flags;
    return NULL;
}
void gbm_bo_destroy(struct gbm_bo *bo) { (void)bo; }
int gbm_bo_get_fd_for_plane(struct gbm_bo *bo, int plane) { (void)bo; (void)plane; return -1; }
uint32_t gbm_bo_get_format(struct gbm_bo *bo) { (void)bo; return 0; }
uint32_t gbm_bo_get_height(struct gbm_bo *bo) { (void)bo; return 0; }
uint64_t gbm_bo_get_modifier(struct gbm_bo *bo) { (void)bo; return 0; }
uint32_t gbm_bo_get_offset(struct gbm_bo *bo, int plane) { (void)bo; (void)plane; return 0; }
int gbm_bo_get_plane_count(struct gbm_bo *bo) { (void)bo; return 0; }
uint32_t gbm_bo_get_stride_for_plane(struct gbm_bo *bo, int plane) { (void)bo; (void)plane; return 0; }
uint32_t gbm_bo_get_width(struct gbm_bo *bo) { (void)bo; return 0; }
struct gbm_device *gbm_create_device(int fd) { (void)fd; return NULL; }
void gbm_device_destroy(struct gbm_device *gbm) { (void)gbm; }

/* ------------------------------------------------------------------------- */
/* Tests                                                                      */
/* ------------------------------------------------------------------------- */

static uint64_t open_mock_drm(void) {
    int fd = open("/dev/null", O_RDONLY | O_CLOEXEC);
    assert(fd >= 0);
    uint64_t id = vein_drm_open_fd(fd);
    close(fd);
    assert(id != 0u);
    return id;
}

static void close_mock_drm(uint64_t id) {
    VeinDrmCtx *ctx = drm_lookup(id);
    assert(ctx != NULL);
    ctx->restored = 1u;
    vein_drm_close(id);
}

static void assert_fallback(int32_t n, uint32_t max_pairs) {
    uint32_t exp = g_fallback_count < max_pairs ? g_fallback_count : max_pairs;
    assert(n == (int32_t)exp);
}

static void check_fallback_arrays(const uint32_t *fcc, const uint64_t *mods, uint32_t max_pairs) {
    uint32_t exp = g_fallback_count < max_pairs ? g_fallback_count : max_pairs;
    for (uint32_t i = 0; i < exp; i++) {
        assert(fcc[i] == g_fallback_formats[i]);
        assert(mods[i] == DRM_FORMAT_MOD_LINEAR);
    }
}

static void test_valid_in_formats(uint64_t id) {
    const uint32_t formats[4] = { 0x34325258u, 0x34325241u, 0x34324241u, 0x34324258u };
    const MockMod mods[2] = {
        { 0x5ULL, 0x0100000000000001ULL, 0u }, /* bits 0 and 2 */
        { 0x2ULL, 0x0100000000000002ULL, 2u }, /* bit 1 + offset 2 => format 3 */
    };
    setup_blob(formats, 4u, mods, 2u);
    g_get_plane_calls = 0;
    uint32_t fcc[8];
    uint64_t out_mods[8];
    memset(fcc, 0, sizeof(fcc));
    memset(out_mods, 0, sizeof(out_mods));

    int32_t n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert(n == 3);
    assert(g_get_plane_calls == 0);
    assert(fcc[0] == formats[0] && out_mods[0] == mods[0].modifier);
    assert(fcc[1] == formats[2] && out_mods[1] == mods[0].modifier);
    assert(fcc[2] == formats[3] && out_mods[2] == mods[1].modifier);
    printf("PASS valid_in_formats\n");
}

static void test_bit63_masks(uint64_t id) {
    uint32_t formats[64];
    for (uint32_t i = 0; i < 64u; i++) formats[i] = 0x10000000u + i;
    uint64_t modval = 0x00FF000012345678ULL;
    MockMod mods = { (1ULL << 63) | 1ULL, modval, 0u };
    setup_blob(formats, 64u, &mods, 1u);
    uint32_t fcc[8];
    uint64_t out_mods[8];

    int32_t n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert(n == 2);
    assert(fcc[0] == formats[0] && out_mods[0] == modval);
    assert(fcc[1] == formats[63] && out_mods[1] == modval);
    assert(g_get_plane_calls == 0);

    /* Only bit 63 set. */
    mods.formats = 1ULL << 63;
    setup_blob(formats, 64u, &mods, 1u);
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert(n == 1);
    assert(fcc[0] == formats[63] && out_mods[0] == modval);

    /* base + bit 63 lands out of range when base=1 -> skipped, no fallback. */
    mods.offset = 1u;
    setup_blob(formats, 64u, &mods, 1u);
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert(n == 0);
    assert(g_get_plane_calls == 0);

    /* bit 63 with max_pairs=1 keeps only the first matching bit (0 if base 0). */
    mods.offset = 0u;
    mods.formats = (1ULL << 63) | (1ULL << 0);
    setup_blob(formats, 64u, &mods, 1u);
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 1u);
    assert(n == 1);
    assert(fcc[0] == formats[0] && out_mods[0] == modval);
    printf("PASS bit63_masks\n");
}

static void test_max_pairs_truncation(uint64_t id) {
    const uint32_t formats[8] = { 10u, 11u, 12u, 13u, 14u, 15u, 16u, 17u };
    const uint64_t modval = 0x2222000000000001ULL;
    MockMod mods = { 0xFFULL, modval, 0u };
    setup_blob(formats, 8u, &mods, 1u);
    uint32_t fcc[8];
    uint64_t out_mods[8];

    int32_t n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 3u);
    assert(n == 3);
    for (uint32_t i = 0; i < 3u; i++) {
        assert(fcc[i] == formats[i]);
        assert(out_mods[i] == modval);
    }

    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 1u);
    assert(n == 1);
    assert(fcc[0] == formats[0] && out_mods[0] == modval);
    assert(g_get_plane_calls == 0);
    printf("PASS max_pairs_truncation\n");
}

static void test_bad_version(uint64_t id) {
    const uint32_t formats[2] = { 0x34325258u, 0x34325241u };
    MockMod mods = { 0x3ULL, 0x1234ULL, 0u };
    uint32_t fcc[8];
    uint64_t out_mods[8];

    setup_blob(formats, 2u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->version = 99u;
    int32_t n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    check_fallback_arrays(fcc, out_mods, 8u);
    assert(g_get_plane_calls == 1);

    setup_blob(formats, 2u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->version = 0u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    check_fallback_arrays(fcc, out_mods, 8u);
    assert(g_get_plane_calls == 1);

    /* Fallback also honors max_pairs truncation. */
    setup_blob(formats, 2u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->version = 99u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 2u);
    assert_fallback(n, 2u);
    check_fallback_arrays(fcc, out_mods, 2u);
    assert(g_get_plane_calls == 1);
    printf("PASS bad_version\n");
}

static void test_bad_offsets(uint64_t id) {
    const uint32_t formats[4] = { 0x34325258u, 0x34325241u, 0x34324241u, 0x34324258u };
    MockMod mods = { 0xFULL, 0x4444ULL, 0u };
    uint32_t fcc[8];
    uint64_t out_mods[8];

    /* zero formats_offset -> fallback */
    setup_blob(formats, 4u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->formats_offset = 0u;
    int32_t n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    check_fallback_arrays(fcc, out_mods, 8u);

    /* zero modifiers_offset -> fallback */
    setup_blob(formats, 4u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->modifiers_offset = 0u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    check_fallback_arrays(fcc, out_mods, 8u);

    /* small nonzero offsets below header size -> fallback */
    setup_blob(formats, 4u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->formats_offset = 8u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    setup_blob(formats, 4u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->modifiers_offset = 8u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);

    /* misaligned formats_offset (mod 4) -> fallback */
    setup_blob(formats, 4u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->formats_offset =
        (uint32_t)sizeof(struct drm_format_modifier_blob) + 1u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);

    /* misaligned modifiers_offset (mod 8) -> fallback */
    setup_blob(formats, 4u, &mods, 1u);
    uint32_t aligned_mods = ((struct drm_format_modifier_blob *)g_blob)->modifiers_offset;
    ((struct drm_format_modifier_blob *)g_blob)->modifiers_offset = aligned_mods + 4u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);

    /* offsets beyond blob_len -> fallback */
    setup_blob(formats, 4u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->modifiers_offset = 9999u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    setup_blob(formats, 4u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->formats_offset = 9999u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);

    /* blob shorter than the fixed header -> fallback */
    setup_blob(formats, 4u, &mods, 1u);
    g_blob_len = sizeof(struct drm_format_modifier_blob) - 1u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    check_fallback_arrays(fcc, out_mods, 8u);
    printf("PASS bad_offsets\n");
}

static void test_overflowing_counts(uint64_t id) {
    const uint32_t formats[2] = { 0x34325258u, 0x34325241u };
    MockMod mods = { 0x3ULL, 0x5555ULL, 0u };
    uint32_t fcc[8];
    uint64_t out_mods[8];

    /* count_formats * 4 overflows 32-bit arithmetic if not widened. */
    setup_blob(formats, 2u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->count_formats = 0x40000000u;
    int32_t n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    assert(g_get_plane_calls >= 1);

    /* UINT32_MAX formats. */
    setup_blob(formats, 2u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->count_formats = 0xFFFFFFFFu;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);

    /* UINT32_MAX modifiers. */
    setup_blob(formats, 2u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->count_modifiers = 0xFFFFFFFFu;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);

    /* Near-UINT32 offsets plus counts (sum must not wrap). */
    setup_blob(formats, 2u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->formats_offset = 0xFFFFFFFCu;
    ((struct drm_format_modifier_blob *)g_blob)->count_formats = 2u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);

    setup_blob(formats, 2u, &mods, 1u);
    ((struct drm_format_modifier_blob *)g_blob)->modifiers_offset = 0xFFFFFFF8u;
    ((struct drm_format_modifier_blob *)g_blob)->count_modifiers = 2u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    check_fallback_arrays(fcc, out_mods, 8u);
    printf("PASS overflowing_counts\n");
}

static void test_missing_in_formats_fallback(uint64_t id) {
    uint32_t fcc[8];
    uint64_t out_mods[8];

    /* Property absent entirely. */
    setup_blob(NULL, 0u, NULL, 0u);
    g_in_formats_present = 0;
    int32_t n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    check_fallback_arrays(fcc, out_mods, 8u);
    assert(g_get_plane_calls == 1);

    /* Property present but blob id is 0. */
    setup_blob(NULL, 0u, NULL, 0u);
    g_in_formats_blob_id = 0u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    assert(g_get_plane_calls == 1);

    /* Blob lookup returns NULL. */
    setup_blob(NULL, 0u, NULL, 0u);
    g_blob_null = 1;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    assert(g_get_plane_calls == 1);

    /* Blob exists but is zero-length. */
    setup_blob(NULL, 0u, NULL, 0u);
    g_blob_len = 0u;
    n = vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, out_mods, 8u);
    assert_fallback(n, 8u);
    assert(g_get_plane_calls == 1);
    printf("PASS missing_in_formats_fallback\n");
}

static void test_invalid_args(uint64_t id) {
    uint32_t fcc[4];
    uint64_t mods[4];
    setup_blob(NULL, 0u, NULL, 0u);

    assert(vein_drm_enum_plane_formats(0u, MOCK_PLANE_ID, fcc, mods, 4u) == -EINVAL);
    assert(vein_drm_enum_plane_formats(id ^ (1ULL << 40), MOCK_PLANE_ID, fcc, mods, 4u) == -EINVAL);
    assert(vein_drm_enum_plane_formats(id, 0u, fcc, mods, 4u) == -EINVAL);
    assert(vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, NULL, mods, 4u) == -EINVAL);
    assert(vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, NULL, 4u) == -EINVAL);
    assert(vein_drm_enum_plane_formats(id, MOCK_PLANE_ID, fcc, mods, 0u) == -EINVAL);
    printf("PASS invalid_args\n");
}

int main(void) {
    reset_mocks();
    uint64_t id = open_mock_drm();

    test_valid_in_formats(id);
    test_bit63_masks(id);
    test_max_pairs_truncation(id);
    test_bad_version(id);
    test_bad_offsets(id);
    test_overflowing_counts(id);
    test_missing_in_formats_fallback(id);
    test_invalid_args(id);

    close_mock_drm(id);
    printf("ALL PLANE FORMATS ASAN TESTS PASSED\n");
    return 0;
}
