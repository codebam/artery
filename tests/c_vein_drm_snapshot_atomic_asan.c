/*
 * ASan/UBSan harness for vein_drm_snapshot_state(), vein_drm_restore_state()
 * and the atomic DRM property setters (VRR, DPMS, HDR metadata, gamma LUT,
 * CTM), using mocked libdrm atomic/property/object entry points.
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
/* Mock property/object state                                                 */
/* ------------------------------------------------------------------------- */

#define MOCK_MAX_OBJS 16
#define MOCK_MAX_PROPS 800
#define MOCK_MAX_ADDED 4096

#define MOCK_CONN 10u
#define MOCK_CRTC 20u
#define MOCK_PLANE 30u

typedef struct {
    uint32_t id;
    char name[32];
    uint32_t flags;
    uint64_t value;
} MockProp;

typedef struct {
    uint32_t obj_id;
    uint32_t obj_type;
    int count;
    MockProp props[MOCK_MAX_PROPS];
} MockObj;

static MockObj g_objs[MOCK_MAX_OBJS];
static int g_obj_count = 0;
static uint32_t g_next_prop_id = 100u;
static int g_gamma_size = 256;

static struct {
    int test_rc, test_err;
    int commit_rc, commit_err;
    int test_commits, commits;
    uint32_t last_test_flags, last_commit_flags;
    uint32_t added_prop_ids[MOCK_MAX_ADDED];
    uint64_t added_vals[MOCK_MAX_ADDED];
    int added_count;
    int add_fail_at, add_fail_rc, add_fail_errno;
    int blob_fail, blob_fail_rc, blob_fail_errno;
    int created_blobs, destroyed_blobs;
    uint64_t last_blob_size;
    uint8_t last_blob[4096];
    int legacy_calls, legacy_rc, legacy_errno;
    uint64_t last_legacy_val;
} M;

static void reset_mocks(void) {
    memset(g_objs, 0, sizeof(g_objs));
    g_obj_count = 0;
    g_next_prop_id = 100u;
    g_gamma_size = 256;
    memset(&M, 0, sizeof(M));
    M.add_fail_at = -1;
}

static void reset_atomic_mocks(void) {
    M.test_rc = 0; M.test_err = 0;
    M.commit_rc = 0; M.commit_err = 0;
    M.test_commits = 0; M.commits = 0;
    M.last_test_flags = 0u; M.last_commit_flags = 0u;
    M.added_count = 0;
    M.add_fail_at = -1; M.add_fail_rc = 0; M.add_fail_errno = 0;
    M.blob_fail = 0; M.blob_fail_rc = 0; M.blob_fail_errno = 0;
    M.created_blobs = 0; M.destroyed_blobs = 0;
    M.last_blob_size = 0u;
    memset(M.last_blob, 0, sizeof(M.last_blob));
    M.legacy_calls = 0; M.legacy_rc = 0; M.legacy_errno = 0;
    M.last_legacy_val = 0u;
}

static MockObj *mobj_get(uint32_t obj_id, uint32_t obj_type) {
    for (int i = 0; i < g_obj_count; i++) {
        if (g_objs[i].obj_id == obj_id && g_objs[i].obj_type == obj_type) return &g_objs[i];
    }
    return NULL;
}

static MockProp *mprop_add(uint32_t obj_id, uint32_t obj_type, const char *name,
                           uint64_t val, uint32_t flags) {
    MockObj *o = mobj_get(obj_id, obj_type);
    if (!o) {
        assert(g_obj_count < MOCK_MAX_OBJS);
        o = &g_objs[g_obj_count++];
        o->obj_id = obj_id;
        o->obj_type = obj_type;
    }
    assert(o->count < MOCK_MAX_PROPS);
    MockProp *p = &o->props[o->count++];
    memset(p, 0, sizeof(*p));
    p->id = g_next_prop_id++;
    snprintf(p->name, sizeof(p->name), "%s", name);
    p->flags = flags;
    p->value = val;
    return p;
}

static MockProp *mprop_by_name(uint32_t obj_id, uint32_t obj_type, const char *name) {
    MockObj *o = mobj_get(obj_id, obj_type);
    if (!o) return NULL;
    for (int i = 0; i < o->count; i++) {
        if (strcmp(o->props[i].name, name) == 0) return &o->props[i];
    }
    return NULL;
}

static void mprop_remove(uint32_t obj_id, uint32_t obj_type, const char *name) {
    MockObj *o = mobj_get(obj_id, obj_type);
    assert(o != NULL);
    for (int i = 0; i < o->count; i++) {
        if (strcmp(o->props[i].name, name) == 0) {
            for (int j = i + 1; j < o->count; j++) o->props[j - 1] = o->props[j];
            o->count--;
            return;
        }
    }
    assert(0 && "prop not found");
}

static uint32_t prop_id_of(uint32_t obj_id, uint32_t obj_type, const char *name) {
    MockProp *p = mprop_by_name(obj_id, obj_type, name);
    assert(p != NULL);
    return p->id;
}

static void setup_default_props(void) {
    mprop_add(MOCK_CONN, DRM_MODE_OBJECT_CONNECTOR, "CRTC_ID", 20u, 0u);
    mprop_add(MOCK_CONN, DRM_MODE_OBJECT_CONNECTOR, "DPMS", 1u, 0u);
    mprop_add(MOCK_CONN, DRM_MODE_OBJECT_CONNECTOR, "Colorspace", 0u, DRM_MODE_PROP_ENUM);
    mprop_add(MOCK_CONN, DRM_MODE_OBJECT_CONNECTOR, "HDR_OUTPUT_METADATA", 0u, DRM_MODE_PROP_BLOB);
    mprop_add(MOCK_CONN, DRM_MODE_OBJECT_CONNECTOR, "IMMUTABLE_PROP", 5u, DRM_MODE_PROP_IMMUTABLE);

    mprop_add(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "ACTIVE", 1u, 0u);
    mprop_add(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "MODE_ID", 55u, DRM_MODE_PROP_BLOB);
    mprop_add(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "VRR_ENABLED", 0u, 0u);
    mprop_add(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "GAMMA_LUT", 0u, DRM_MODE_PROP_BLOB);
    mprop_add(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "CTM", 0u, DRM_MODE_PROP_BLOB);

    mprop_add(MOCK_PLANE, DRM_MODE_OBJECT_PLANE, "FB_ID", 99u, 0u);
    mprop_add(MOCK_PLANE, DRM_MODE_OBJECT_PLANE, "IN_FENCE_FD", (uint64_t)-1, 0u);
    mprop_add(MOCK_PLANE, DRM_MODE_OBJECT_PLANE, "OUT_FENCE_PTR", 0u, 0u);
}

/* ------------------------------------------------------------------------- */
/* libdrm / GBM mocks                                                         */
/* ------------------------------------------------------------------------- */

int drmSetClientCap(int fd, uint64_t capability, uint64_t value) {
    (void)fd; (void)capability; (void)value;
    return 0;
}

drmModeAtomicReq *drmModeAtomicAlloc(void) {
    return (drmModeAtomicReq *)calloc(1, 64u);
}
void drmModeAtomicFree(drmModeAtomicReq *req) { free(req); }

int drmModeAtomicAddProperty(drmModeAtomicReq *req, uint32_t object_id,
                             uint32_t property_id, uint64_t value) {
    assert(req != NULL);
    (void)object_id;
    int idx = M.added_count;
    if (M.added_count < MOCK_MAX_ADDED) {
        M.added_prop_ids[M.added_count] = property_id;
        M.added_vals[M.added_count] = value;
    }
    M.added_count++;
    if (M.add_fail_at >= 0 && idx == M.add_fail_at) {
        errno = M.add_fail_errno;
        return M.add_fail_rc;
    }
    return 0;
}

int drmModeAtomicCommit(int fd, drmModeAtomicReq *req, uint32_t flags, void *user_data) {
    (void)fd; (void)req; (void)user_data;
    if (flags & DRM_MODE_ATOMIC_TEST_ONLY) {
        M.test_commits++;
        M.last_test_flags = flags;
        errno = M.test_err;
        return M.test_rc;
    }
    M.commits++;
    M.last_commit_flags = flags;
    errno = M.commit_err;
    if (M.commit_rc == 0) {
        for (int i = 0; i < M.added_count && i < MOCK_MAX_ADDED; i++) {
            uint32_t pid = M.added_prop_ids[i];
            for (int o = 0; o < g_obj_count; o++) {
                for (int j = 0; j < g_objs[o].count; j++) {
                    if (g_objs[o].props[j].id == pid) {
                        g_objs[o].props[j].value = M.added_vals[i];
                    }
                }
            }
        }
    }
    return M.commit_rc;
}

drmModeObjectProperties *drmModeObjectGetProperties(int fd, uint32_t object_id, uint32_t object_type) {
    (void)fd;
    MockObj *o = mobj_get(object_id, object_type);
    if (!o) return NULL;
    drmModeObjectProperties *p = (drmModeObjectProperties *)calloc(1, sizeof(*p));
    assert(p != NULL);
    p->count_props = (uint32_t)o->count;
    p->props = (uint32_t *)calloc(o->count ? (size_t)o->count : 1u, sizeof(uint32_t));
    p->prop_values = (uint64_t *)calloc(o->count ? (size_t)o->count : 1u, sizeof(uint64_t));
    assert(p->props != NULL && p->prop_values != NULL);
    for (int i = 0; i < o->count; i++) {
        p->props[i] = o->props[i].id;
        p->prop_values[i] = o->props[i].value;
    }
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
    for (int i = 0; i < g_obj_count; i++) {
        for (int j = 0; j < g_objs[i].count; j++) {
            MockProp *mp = &g_objs[i].props[j];
            if (mp->id != propertyId) continue;
            drmModePropertyRes *r = (drmModePropertyRes *)calloc(1, sizeof(*r));
            assert(r != NULL);
            r->prop_id = mp->id;
            r->flags = mp->flags;
            snprintf(r->name, sizeof(r->name), "%s", mp->name);
            if (strcmp(mp->name, "Colorspace") == 0) {
                r->count_enums = 2;
                r->enums = (struct drm_mode_property_enum *)calloc(2u, sizeof(*r->enums));
                assert(r->enums != NULL);
                r->enums[0].value = 0u;
                snprintf(r->enums[0].name, sizeof(r->enums[0].name), "Default");
                r->enums[1].value = 1u;
                snprintf(r->enums[1].name, sizeof(r->enums[1].name), "BT2020_RGB");
            }
            return r;
        }
    }
    return NULL;
}
void drmModeFreeProperty(drmModePropertyRes *ptr) {
    if (!ptr) return;
    free(ptr->values);
    free(ptr->enums);
    free(ptr->blob_ids);
    free(ptr);
}

drmModePropertyBlobRes *drmModeGetPropertyBlob(int fd, uint32_t blob_id) {
    (void)fd; (void)blob_id;
    return NULL;
}
void drmModeFreePropertyBlob(drmModePropertyBlobRes *ptr) { (void)ptr; }

int drmModeCreatePropertyBlob(int fd, const void *data, size_t length, uint32_t *id) {
    (void)fd;
    M.last_blob_size = (uint64_t)length;
    memset(M.last_blob, 0, sizeof(M.last_blob));
    if (data && length > 0u) {
        size_t n = length < sizeof(M.last_blob) ? length : sizeof(M.last_blob);
        memcpy(M.last_blob, data, n);
    }
    if (M.blob_fail) {
        if (id) *id = 0u;
        errno = M.blob_fail_errno;
        return M.blob_fail_rc;
    }
    assert(id != NULL);
    *id = 900u + (uint32_t)M.created_blobs;
    M.created_blobs++;
    return 0;
}

int drmModeDestroyPropertyBlob(int fd, uint32_t id) {
    (void)fd;
    if (id != 0u) M.destroyed_blobs++;
    return 0;
}

drmModeCrtc *drmModeGetCrtc(int fd, uint32_t crtcId) {
    (void)fd;
    drmModeCrtc *c = (drmModeCrtc *)calloc(1, sizeof(*c));
    assert(c != NULL);
    c->crtc_id = crtcId;
    c->gamma_size = g_gamma_size;
    return c;
}
void drmModeFreeCrtc(drmModeCrtc *ptr) { free(ptr); }

int drmModeConnectorSetProperty(int fd, uint32_t connector_id, uint32_t property_id, uint64_t value) {
    (void)fd; (void)connector_id; (void)property_id;
    M.legacy_calls++;
    M.last_legacy_val = value;
    errno = M.legacy_errno;
    return M.legacy_rc;
}

drmModeRes *drmModeGetResources(int fd) {
    (void)fd;
    drmModeRes *r = (drmModeRes *)calloc(1, sizeof(*r));
    assert(r != NULL);
    r->count_connectors = 1;
    r->connectors = (uint32_t *)calloc(1, sizeof(uint32_t));
    r->count_crtcs = 1;
    r->crtcs = (uint32_t *)calloc(1, sizeof(uint32_t));
    assert(r->connectors != NULL && r->crtcs != NULL);
    r->connectors[0] = MOCK_CONN;
    r->crtcs[0] = MOCK_CRTC;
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
    pr->count_planes = 1;
    pr->planes = (uint32_t *)calloc(1, sizeof(uint32_t));
    assert(pr->planes != NULL);
    pr->planes[0] = MOCK_PLANE;
    return pr;
}
void drmModeFreePlaneResources(drmModePlaneRes *ptr) {
    if (!ptr) return;
    free(ptr->planes);
    free(ptr);
}

/* Remaining symbols referenced by the production translation unit. */
drmModePlane *drmModeGetPlane(int fd, uint32_t plane_id) {
    (void)fd; (void)plane_id;
    return NULL;
}
void drmModeFreePlane(drmModePlane *ptr) { (void)ptr; }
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
/* Fixtures                                                                   */
/* ------------------------------------------------------------------------- */

static uint64_t open_default_drm(void) {
    reset_mocks();
    setup_default_props();
    int fd = open("/dev/null", O_RDONLY | O_CLOEXEC);
    assert(fd >= 0);
    uint64_t id = vein_drm_open_fd(fd);
    close(fd);
    assert(id != 0u);
    reset_atomic_mocks();
    return id;
}

static void close_default_drm(uint64_t id) {
    VeinDrmCtx *ctx = drm_lookup(id);
    assert(ctx != NULL);
    ctx->restored = 1u;
    vein_drm_close(id);
}

static int added_value_for(uint32_t prop_id, uint64_t *out_val) {
    for (int i = M.added_count - 1; i >= 0; i--) {
        if (M.added_prop_ids[i] == prop_id) {
            *out_val = M.added_vals[i];
            return 1;
        }
    }
    return 0;
}

/* ------------------------------------------------------------------------- */
/* Tests                                                                      */
/* ------------------------------------------------------------------------- */

static void test_snapshot_truncation(void) {
    uint64_t id = open_default_drm();
    VeinDrmCtx *ctx = drm_lookup(id);
    assert(ctx != NULL && ctx->atomic_ok);

    int sc = vein_drm_snapshot_state(id);
    assert(sc == 8);
    assert(ctx->snap_count == 8u);

    uint32_t mode_id = prop_id_of(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "MODE_ID");
    uint32_t fb_id = prop_id_of(MOCK_PLANE, DRM_MODE_OBJECT_PLANE, "FB_ID");
    uint32_t in_fence = prop_id_of(MOCK_PLANE, DRM_MODE_OBJECT_PLANE, "IN_FENCE_FD");
    uint32_t out_fence = prop_id_of(MOCK_PLANE, DRM_MODE_OBJECT_PLANE, "OUT_FENCE_PTR");
    uint32_t immut = prop_id_of(MOCK_CONN, DRM_MODE_OBJECT_CONNECTOR, "IMMUTABLE_PROP");
    for (uint32_t i = 0; i < ctx->snap_count; i++) {
        uint32_t pid = ctx->snaps[i].prop_id;
        assert(pid != mode_id && pid != fb_id && pid != in_fence
            && pid != out_fence && pid != immut);
    }

    /* Invalid drm_id / wrong generation. */
    assert(vein_drm_snapshot_state(0u) == -EINVAL);
    assert(vein_drm_snapshot_state(id ^ (1ULL << 40)) == -EINVAL);

    /* More than VEIN_MAX_PROP_SNAP mutable properties -> explicit -ENOSPC. */
    char name[32];
    for (int i = 0; i < 550; i++) {
        snprintf(name, sizeof(name), "EXTRA_%d", i);
        mprop_add(MOCK_CONN, DRM_MODE_OBJECT_CONNECTOR, name, (uint64_t)i, 0u);
    }
    int rc = vein_drm_snapshot_state(id);
    assert(rc == -ENOSPC);
    assert(ctx->snap_count == 0u);

    reset_atomic_mocks();
    close_default_drm(id);
    printf("PASS snapshot_truncation\n");
}

static void test_restore_state(void) {
    uint64_t id = open_default_drm();
    VeinDrmCtx *ctx = drm_lookup(id);
    assert(ctx != NULL && ctx->atomic_ok && ctx->snap_count == 8u);
    ctx->restored = 0u;

    /* TEST_ONLY failure with rc = -EBUSY and errno == 0. */
    reset_atomic_mocks();
    M.test_rc = -EBUSY; M.test_err = 0;
    int rc = vein_drm_restore_state(id);
    assert(rc == -EBUSY);
    assert(ctx->restored == 0u);
    assert(M.test_commits == 1 && M.commits == 0);
    assert((M.last_test_flags & DRM_MODE_ATOMIC_TEST_ONLY) != 0u);

    /* TEST_ONLY succeeds, real commit fails with -1/EACCES. */
    reset_atomic_mocks();
    M.commit_rc = -1; M.commit_err = EACCES;
    rc = vein_drm_restore_state(id);
    assert(rc == -EACCES);
    assert(ctx->restored == 0u);
    assert(M.test_commits == 1 && M.commits == 1);

    /* Real commit fails with direct -EINVAL and errno == 0. */
    reset_atomic_mocks();
    M.commit_rc = -EINVAL; M.commit_err = 0;
    rc = vein_drm_restore_state(id);
    assert(rc == -EINVAL);
    assert(ctx->restored == 0u);

    /* AddProperty failure stops before commit and leaves restored == 0. */
    reset_atomic_mocks();
    M.add_fail_at = 1; M.add_fail_rc = -ENOMEM; M.add_fail_errno = 0;
    rc = vein_drm_restore_state(id);
    assert(rc == -ENOMEM);
    assert(ctx->restored == 0u);
    assert(M.test_commits == 0 && M.commits == 0);

    /* Non-atomic context rejects restore. */
    reset_atomic_mocks();
    ctx->atomic_ok = 0;
    rc = vein_drm_restore_state(id);
    assert(rc == -ENOTSUP);
    assert(ctx->restored == 0u);
    ctx->atomic_ok = 1;

    /* Success preflights with TEST_ONLY, commits, and marks restored. */
    reset_atomic_mocks();
    rc = vein_drm_restore_state(id);
    assert(rc == 0);
    assert(ctx->restored == 1u);
    assert(M.test_commits == 1 && M.commits == 1);
    assert((M.last_test_flags & DRM_MODE_ATOMIC_TEST_ONLY) != 0u);
    assert((M.last_test_flags & DRM_MODE_ATOMIC_ALLOW_MODESET) != 0u);
    assert((M.last_commit_flags & DRM_MODE_ATOMIC_ALLOW_MODESET) != 0u);
    uint32_t mode_id = prop_id_of(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "MODE_ID");
    uint32_t fb_id = prop_id_of(MOCK_PLANE, DRM_MODE_OBJECT_PLANE, "FB_ID");
    uint32_t in_fence = prop_id_of(MOCK_PLANE, DRM_MODE_OBJECT_PLANE, "IN_FENCE_FD");
    uint32_t out_fence = prop_id_of(MOCK_PLANE, DRM_MODE_OBJECT_PLANE, "OUT_FENCE_PTR");
    for (int i = 0; i < M.added_count && i < MOCK_MAX_ADDED; i++) {
        uint32_t pid = M.added_prop_ids[i];
        assert(pid != mode_id && pid != fb_id && pid != in_fence && pid != out_fence);
    }

    assert(vein_drm_restore_state(0u) == -EINVAL);
    assert(vein_drm_restore_state(id ^ (1ULL << 40)) == -EINVAL);

    reset_atomic_mocks();
    close_default_drm(id);
    printf("PASS restore_state\n");
}

static void test_set_vrr(void) {
    uint64_t id = open_default_drm();
    VeinDrmCtx *ctx = drm_lookup(id);
    assert(ctx != NULL);

    assert(vein_drm_set_vrr(0u, MOCK_CRTC, 1u) == -EINVAL);
    assert(vein_drm_set_vrr(id, 0u, 1u) == -EINVAL);
    assert(vein_drm_set_vrr(id ^ (1ULL << 40), MOCK_CRTC, 1u) == -EINVAL);
    assert(vein_drm_set_vrr(id, 999u, 1u) == -ENOTSUP);

    reset_atomic_mocks();
    ctx->atomic_ok = 0;
    assert(vein_drm_set_vrr(id, MOCK_CRTC, 1u) == -ENOTSUP);
    ctx->atomic_ok = 1;

    uint32_t vrr_id = prop_id_of(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "VRR_ENABLED");

    /* Success: TEST_ONLY preflight then real commit. */
    reset_atomic_mocks();
    assert(vein_drm_set_vrr(id, MOCK_CRTC, 1u) == 0);
    assert(M.test_commits == 1 && M.commits == 1);
    assert((M.last_test_flags & DRM_MODE_ATOMIC_TEST_ONLY) != 0u);
    uint64_t val = 0;
    assert(added_value_for(vrr_id, &val) && val == 1u);

    /* TEST_ONLY failure: direct negative rc with errno 0, no real commit. */
    reset_atomic_mocks();
    M.test_rc = -EPERM; M.test_err = 0;
    assert(vein_drm_set_vrr(id, MOCK_CRTC, 1u) == -EPERM);
    assert(M.commits == 0);

    /* Real commit failure. */
    reset_atomic_mocks();
    M.commit_rc = -1; M.commit_err = EIO;
    assert(vein_drm_set_vrr(id, MOCK_CRTC, 0u) == -EIO);

    /* AddProperty failure. */
    reset_atomic_mocks();
    M.add_fail_at = 0; M.add_fail_rc = -EINVAL; M.add_fail_errno = 0;
    assert(vein_drm_set_vrr(id, MOCK_CRTC, 1u) == -EINVAL);
    assert(M.test_commits == 0 && M.commits == 0);

    /* Missing VRR_ENABLED property -> -ENOTSUP. */
    reset_atomic_mocks();
    mprop_remove(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "VRR_ENABLED");
    assert(vein_drm_set_vrr(id, MOCK_CRTC, 1u) == -ENOTSUP);

    reset_atomic_mocks();
    close_default_drm(id);
    printf("PASS set_vrr\n");
}

static void test_set_dpms(void) {
    uint64_t id = open_default_drm();
    VeinDrmCtx *ctx = drm_lookup(id);
    assert(ctx != NULL && ctx->atomic_ok);

    assert(vein_drm_set_dpms(0u, MOCK_CONN, MOCK_CRTC, 0) == -EINVAL);
    assert(vein_drm_set_dpms(id, 0u, MOCK_CRTC, 0) == -EINVAL);
    assert(vein_drm_set_dpms(id, MOCK_CONN, 0u, 0) == -EINVAL);
    assert(vein_drm_set_dpms(id ^ (1ULL << 40), MOCK_CONN, MOCK_CRTC, 0) == -EINVAL);

    uint32_t active_id = prop_id_of(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "ACTIVE");

    /* Atomic DPMS off success. */
    reset_atomic_mocks();
    assert(vein_drm_set_dpms(id, MOCK_CONN, MOCK_CRTC, 0) == 0);
    assert(M.commits == 1 && M.test_commits == 0);
    assert((M.last_commit_flags & DRM_MODE_ATOMIC_ALLOW_MODESET) != 0u);
    uint64_t val = 1u;
    assert(added_value_for(active_id, &val) && val == 0u);
    assert(M.legacy_calls == 0);

    /* Failed atomic commit must not fall back to legacy DPMS. */
    reset_atomic_mocks();
    M.commit_rc = -EBUSY; M.commit_err = 0;
    assert(vein_drm_set_dpms(id, MOCK_CONN, MOCK_CRTC, 0) == -EBUSY);
    assert(M.legacy_calls == 0);
    assert(M.commits == 1);

    /* CRTC without ACTIVE property -> -ENOTSUP, still no legacy fallback. */
    reset_atomic_mocks();
    assert(vein_drm_set_dpms(id, MOCK_CONN, 99u, 0) == -ENOTSUP);
    assert(M.legacy_calls == 0);

    /* Non-atomic context uses legacy DPMS; failures propagate. */
    ctx->atomic_ok = 0;
    reset_atomic_mocks();
    assert(vein_drm_set_dpms(id, MOCK_CONN, MOCK_CRTC, 0) == 0);
    assert(M.legacy_calls == 1 && M.last_legacy_val == DRM_MODE_DPMS_OFF);
    reset_atomic_mocks();
    M.legacy_rc = -1; M.legacy_errno = EIO;
    assert(vein_drm_set_dpms(id, MOCK_CONN, MOCK_CRTC, 0) == -EIO);
    ctx->atomic_ok = 1;

    /* Wake path sets legacy DPMS ON. */
    reset_atomic_mocks();
    assert(vein_drm_set_dpms(id, MOCK_CONN, MOCK_CRTC, 1) == 0);
    assert(M.legacy_calls == 1 && M.last_legacy_val == DRM_MODE_DPMS_ON);
    reset_atomic_mocks();
    M.legacy_rc = -1; M.legacy_errno = EPERM;
    assert(vein_drm_set_dpms(id, MOCK_CONN, MOCK_CRTC, 1) == -EPERM);

    reset_atomic_mocks();
    close_default_drm(id);
    printf("PASS set_dpms\n");
}

static void test_set_hdr_metadata(void) {
    uint64_t id = open_default_drm();
    VeinDrmCtx *ctx = drm_lookup(id);
    assert(ctx != NULL && ctx->atomic_ok);

    VeinHdrStaticMeta meta;
    memset(&meta, 0, sizeof(meta));
    meta.eotf = 2u;
    meta.max_cll = 1000u;
    meta.max_fall = 2000u;
    meta.max_luma = 70000u;
    meta.min_luma_0001 = 90000u;

    assert(vein_drm_set_hdr_metadata(0u, MOCK_CONN, VEIN_DRM_COLORSPACE_BT2020RGB, &meta) == -EINVAL);
    assert(vein_drm_set_hdr_metadata(id, 0u, VEIN_DRM_COLORSPACE_BT2020RGB, &meta) == -EINVAL);
    assert(vein_drm_set_hdr_metadata(id ^ (1ULL << 40), MOCK_CONN, VEIN_DRM_COLORSPACE_BT2020RGB, &meta) == -EINVAL);

    reset_atomic_mocks();
    ctx->atomic_ok = 0;
    assert(vein_drm_set_hdr_metadata(id, MOCK_CONN, VEIN_DRM_COLORSPACE_BT2020RGB, &meta) == -ENOTSUP);
    ctx->atomic_ok = 1;

    /* eotf > 3 is rejected before creating a blob. */
    reset_atomic_mocks();
    meta.eotf = 4u;
    assert(vein_drm_set_hdr_metadata(id, MOCK_CONN, VEIN_DRM_COLORSPACE_BT2020RGB, &meta) == -EINVAL);
    assert(M.created_blobs == 0 && M.destroyed_blobs == 0);
    assert(M.test_commits == 0 && M.commits == 0);

    /* Valid HDR enable clamps luma fields to UINT16_MAX. */
    meta.eotf = 2u;
    reset_atomic_mocks();
    assert(vein_drm_set_hdr_metadata(id, MOCK_CONN, VEIN_DRM_COLORSPACE_BT2020RGB, &meta) == 0);
    assert(M.created_blobs == 1 && M.destroyed_blobs == 1);
    assert(M.last_blob_size == sizeof(struct hdr_output_metadata));
    struct hdr_output_metadata hm;
    memcpy(&hm, M.last_blob, sizeof(hm));
    assert(hm.metadata_type == 0u);
    assert(hm.hdmi_metadata_type1.eotf == 2u);
    assert(hm.hdmi_metadata_type1.metadata_type == 0u);
    assert(hm.hdmi_metadata_type1.max_display_mastering_luminance == UINT16_MAX);
    assert(hm.hdmi_metadata_type1.min_display_mastering_luminance == UINT16_MAX);
    assert(hm.hdmi_metadata_type1.max_cll == 1000u);
    assert(hm.hdmi_metadata_type1.max_fall == 2000u);
    assert(M.test_commits == 1 && M.commits == 1);
    assert((M.last_test_flags & DRM_MODE_ATOMIC_TEST_ONLY) != 0u);
    assert((M.last_test_flags & DRM_MODE_ATOMIC_ALLOW_MODESET) != 0u);
    assert((M.last_commit_flags & DRM_MODE_ATOMIC_ALLOW_MODESET) != 0u);
    assert(mprop_by_name(MOCK_CONN, DRM_MODE_OBJECT_CONNECTOR, "HDR_OUTPUT_METADATA")->value != 0u);

    /* Values below UINT16_MAX are preserved. */
    meta.max_luma = 1000u; meta.min_luma_0001 = 50u; meta.max_cll = 400u; meta.max_fall = 200u;
    reset_atomic_mocks();
    assert(vein_drm_set_hdr_metadata(id, MOCK_CONN, VEIN_DRM_COLORSPACE_BT2020RGB, &meta) == 0);
    memcpy(&hm, M.last_blob, sizeof(hm));
    assert(hm.hdmi_metadata_type1.max_display_mastering_luminance == 1000u);
    assert(hm.hdmi_metadata_type1.min_display_mastering_luminance == 50u);
    assert(hm.hdmi_metadata_type1.max_cll == 400u);
    assert(hm.hdmi_metadata_type1.max_fall == 200u);
    assert(M.created_blobs == 1 && M.destroyed_blobs == 1);

    /* Disable HDR (DEFAULT colorspace) clears HDR_OUTPUT_METADATA. */
    reset_atomic_mocks();
    assert(vein_drm_set_hdr_metadata(id, MOCK_CONN, VEIN_DRM_COLORSPACE_DEFAULT, NULL) == 0);
    assert(M.created_blobs == 0 && M.destroyed_blobs == 0);
    assert(mprop_by_name(MOCK_CONN, DRM_MODE_OBJECT_CONNECTOR, "HDR_OUTPUT_METADATA")->value == 0u);
    assert(mprop_by_name(MOCK_CONN, DRM_MODE_OBJECT_CONNECTOR, "Colorspace")->value == 0u);

    /* Blob creation failure propagates errno/rc and leaves no blobs. */
    reset_atomic_mocks();
    M.blob_fail = 1; M.blob_fail_rc = -ENOSPC; M.blob_fail_errno = 0;
    assert(vein_drm_set_hdr_metadata(id, MOCK_CONN, VEIN_DRM_COLORSPACE_BT2020RGB, &meta) == -ENOSPC);
    assert(M.created_blobs == 0 && M.destroyed_blobs == 0);
    assert(M.test_commits == 0 && M.commits == 0);

    /* TEST_ONLY commit failure cleans up created blob/request. */
    reset_atomic_mocks();
    M.test_rc = -EBUSY; M.test_err = 0;
    assert(vein_drm_set_hdr_metadata(id, MOCK_CONN, VEIN_DRM_COLORSPACE_BT2020RGB, &meta) == -EBUSY);
    assert(M.created_blobs == 1 && M.destroyed_blobs == 1);
    assert(M.commits == 0);

    /* Real commit failure cleans up created blob/request. */
    reset_atomic_mocks();
    M.commit_rc = -1; M.commit_err = EIO;
    assert(vein_drm_set_hdr_metadata(id, MOCK_CONN, VEIN_DRM_COLORSPACE_BT2020RGB, &meta) == -EIO);
    assert(M.created_blobs == 1 && M.destroyed_blobs == 1);

    /* HDR enable without Colorspace/HDR properties -> -ENOTSUP. */
    reset_atomic_mocks();
    mprop_remove(MOCK_CONN, DRM_MODE_OBJECT_CONNECTOR, "Colorspace");
    assert(vein_drm_set_hdr_metadata(id, MOCK_CONN, VEIN_DRM_COLORSPACE_BT2020RGB, &meta) == -ENOTSUP);
    assert(M.created_blobs == 0 && M.destroyed_blobs == 0);

    reset_atomic_mocks();
    close_default_drm(id);
    printf("PASS set_hdr_metadata\n");
}

static void test_set_gamma_lut(void) {
    uint64_t id = open_default_drm();
    VeinDrmCtx *ctx = drm_lookup(id);
    assert(ctx != NULL && ctx->atomic_ok);
    g_gamma_size = 4;
    uint16_t rgb[12];
    for (int i = 0; i < 12; i++) rgb[i] = (uint16_t)(100 + i);

    assert(vein_drm_set_gamma_lut(0u, MOCK_CRTC, rgb, 4u) == -EINVAL);
    assert(vein_drm_set_gamma_lut(id, 0u, rgb, 4u) == -EINVAL);
    assert(vein_drm_set_gamma_lut(id ^ (1ULL << 40), MOCK_CRTC, rgb, 4u) == -EINVAL);
    assert(vein_drm_set_gamma_lut(id, MOCK_CRTC, NULL, 4u) == -EINVAL);

    reset_atomic_mocks();
    ctx->atomic_ok = 0;
    assert(vein_drm_set_gamma_lut(id, MOCK_CRTC, rgb, 4u) == -ENOTSUP);
    ctx->atomic_ok = 1;

    /* Size mismatch against CRTC gamma_size is rejected before blob creation. */
    reset_atomic_mocks();
    assert(vein_drm_set_gamma_lut(id, MOCK_CRTC, rgb, 3u) == -EINVAL);
    assert(M.created_blobs == 0 && M.destroyed_blobs == 0);

    /* Zero gamma size while lut_size > 0 -> -ENOTSUP. */
    g_gamma_size = 0;
    reset_atomic_mocks();
    assert(vein_drm_set_gamma_lut(id, MOCK_CRTC, rgb, 4u) == -ENOTSUP);
    /* lut_size == 0 bypass does not query gamma size and succeeds. */
    reset_atomic_mocks();
    uint32_t gamma_id = prop_id_of(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "GAMMA_LUT");
    assert(vein_drm_set_gamma_lut(id, MOCK_CRTC, NULL, 0u) == 0);
    assert(M.created_blobs == 0 && M.destroyed_blobs == 0);
    assert(M.test_commits == 1 && M.commits == 1);
    uint64_t val = 1u;
    assert(added_value_for(gamma_id, &val) && val == 0u);
    g_gamma_size = 4;

    /* Valid LUT preserves interleaved RGB order and preflights with TEST_ONLY. */
    reset_atomic_mocks();
    assert(vein_drm_set_gamma_lut(id, MOCK_CRTC, rgb, 4u) == 0);
    assert(M.created_blobs == 1 && M.destroyed_blobs == 1);
    assert(M.last_blob_size == 4u * sizeof(struct drm_color_lut));
    struct drm_color_lut lut[4];
    memcpy(lut, M.last_blob, sizeof(lut));
    for (int i = 0; i < 4; i++) {
        assert(lut[i].red == rgb[i * 3 + 0]);
        assert(lut[i].green == rgb[i * 3 + 1]);
        assert(lut[i].blue == rgb[i * 3 + 2]);
    }
    assert(M.test_commits == 1 && M.commits == 1);
    assert((M.last_test_flags & DRM_MODE_ATOMIC_TEST_ONLY) != 0u);
    assert(M.last_commit_flags == 0u);
    assert(added_value_for(gamma_id, &val) && val != 0u);

    /* TEST_ONLY failure cleans up blob. */
    reset_atomic_mocks();
    M.test_rc = -EBUSY; M.test_err = 0;
    assert(vein_drm_set_gamma_lut(id, MOCK_CRTC, rgb, 4u) == -EBUSY);
    assert(M.created_blobs == 1 && M.destroyed_blobs == 1);
    assert(M.commits == 0);

    /* Real commit failure cleans up blob. */
    reset_atomic_mocks();
    M.commit_rc = -1; M.commit_err = EIO;
    assert(vein_drm_set_gamma_lut(id, MOCK_CRTC, rgb, 4u) == -EIO);
    assert(M.created_blobs == 1 && M.destroyed_blobs == 1);

    /* Missing GAMMA_LUT property -> -ENOTSUP. */
    reset_atomic_mocks();
    mprop_remove(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "GAMMA_LUT");
    assert(vein_drm_set_gamma_lut(id, MOCK_CRTC, rgb, 4u) == -ENOTSUP);

    g_gamma_size = 256;
    reset_atomic_mocks();
    close_default_drm(id);
    printf("PASS set_gamma_lut\n");
}

static void test_set_ctm(void) {
    uint64_t id = open_default_drm();
    VeinDrmCtx *ctx = drm_lookup(id);
    assert(ctx != NULL && ctx->atomic_ok);

    const int64_t matrix9[9] = {
        (int64_t)(1ULL << 32), 0, 0,
        -(int64_t)(1ULL << 31), (int64_t)(1ULL << 32), 0,
        0, 0, (int64_t)(1ULL << 32),
    };

    assert(vein_drm_set_ctm(0u, MOCK_CRTC, matrix9) == -EINVAL);
    assert(vein_drm_set_ctm(id, 0u, matrix9) == -EINVAL);
    assert(vein_drm_set_ctm(id ^ (1ULL << 40), MOCK_CRTC, matrix9) == -EINVAL);
    assert(vein_drm_set_ctm(id, MOCK_CRTC, NULL) == -EINVAL);

    reset_atomic_mocks();
    ctx->atomic_ok = 0;
    assert(vein_drm_set_ctm(id, MOCK_CRTC, matrix9) == -ENOTSUP);
    ctx->atomic_ok = 1;

    uint32_t ctm_id = prop_id_of(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "CTM");

    /* Success with sign-magnitude encoding and TEST_ONLY preflight. */
    reset_atomic_mocks();
    assert(vein_drm_set_ctm(id, MOCK_CRTC, matrix9) == 0);
    assert(M.created_blobs == 1 && M.destroyed_blobs == 1);
    assert(M.last_blob_size == sizeof(struct drm_color_ctm));
    struct drm_color_ctm ctm;
    memcpy(&ctm, M.last_blob, sizeof(ctm));
    assert(ctm.matrix[0] == (uint64_t)(1ULL << 32));
    assert(ctm.matrix[3] == ((uint64_t)(1ULL << 31) | (1ULL << 63)));
    assert(ctm.matrix[4] == (uint64_t)(1ULL << 32));
    assert(ctm.matrix[8] == (uint64_t)(1ULL << 32));
    assert(M.test_commits == 1 && M.commits == 1);
    assert((M.last_test_flags & DRM_MODE_ATOMIC_TEST_ONLY) != 0u);
    assert(M.last_commit_flags == 0u);
    uint64_t val = 0;
    assert(added_value_for(ctm_id, &val) && val != 0u);

    /* TEST_ONLY failure cleans up blob and blocks real commit. */
    reset_atomic_mocks();
    M.test_rc = -EINVAL; M.test_err = 0;
    assert(vein_drm_set_ctm(id, MOCK_CRTC, matrix9) == -EINVAL);
    assert(M.created_blobs == 1 && M.destroyed_blobs == 1);
    assert(M.commits == 0);

    /* Real commit failure cleans up blob. */
    reset_atomic_mocks();
    M.commit_rc = -1; M.commit_err = EPERM;
    assert(vein_drm_set_ctm(id, MOCK_CRTC, matrix9) == -EPERM);
    assert(M.created_blobs == 1 && M.destroyed_blobs == 1);

    /* Blob failure leaves no leaked mock blob. */
    reset_atomic_mocks();
    M.blob_fail = 1; M.blob_fail_rc = -ENOMEM; M.blob_fail_errno = 0;
    assert(vein_drm_set_ctm(id, MOCK_CRTC, matrix9) == -ENOMEM);
    assert(M.created_blobs == 0 && M.destroyed_blobs == 0);

    /* AddProperty failure destroys the blob. */
    reset_atomic_mocks();
    M.add_fail_at = 0; M.add_fail_rc = -EINVAL; M.add_fail_errno = 0;
    assert(vein_drm_set_ctm(id, MOCK_CRTC, matrix9) == -EINVAL);
    assert(M.created_blobs == 1 && M.destroyed_blobs == 1);
    assert(M.test_commits == 0 && M.commits == 0);

    /* Missing CTM property -> -ENOTSUP. */
    reset_atomic_mocks();
    mprop_remove(MOCK_CRTC, DRM_MODE_OBJECT_CRTC, "CTM");
    assert(vein_drm_set_ctm(id, MOCK_CRTC, matrix9) == -ENOTSUP);

    reset_atomic_mocks();
    close_default_drm(id);
    printf("PASS set_ctm\n");
}

int main(void) {
    test_snapshot_truncation();
    test_restore_state();
    test_set_vrr();
    test_set_dpms();
    test_set_hdr_metadata();
    test_set_gamma_lut();
    test_set_ctm();
    printf("ALL SNAPSHOT/ATOMIC ASAN TESTS PASSED\n");
    return 0;
}
