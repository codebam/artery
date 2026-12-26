/*
 * ASan/UBSan harness for vein_drm_parse_edid().
 *
 * Compiles the production DRM/GBM shim translation unit directly so the pure
 * EDID parser is exercised under ASan/UBSan with no libdrm/GBM runtime
 * dependency.  All libdrm/GBM entry points referenced by the rest of the
 * translation unit are stubbed below; the EDID parser itself never calls them.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <assert.h>
#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "vein_drm_gbm.c"

/* ------------------------------------------------------------------------- */
/* libdrm / GBM link stubs (with optional mock mode for enum_connectors test) */
/* ------------------------------------------------------------------------- */

static int g_mock_enum = 0;
static uint8_t g_mock_edid[256];
static size_t g_mock_edid_len = 0u;
static uint32_t g_mock_conn_ids[1] = { 431u };
static uint32_t g_mock_prop_ids[1] = { 99u };
static uint64_t g_mock_prop_vals[1] = { 77u };
static drmModeModeInfo g_mock_modes[1];
static drmModeRes g_mock_res;
static drmModeConnector g_mock_conn;
static drmModeEncoder g_mock_enc;
static drmModeObjectProperties g_mock_obj_props;
static drmModePropertyRes g_mock_prop_res;
static drmModePropertyBlobRes g_mock_blob_res;

int drmSetClientCap(int fd, uint64_t capability, uint64_t value) {
    (void)fd; (void)capability; (void)value;
    return -1;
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
    (void)fd;
    if (g_mock_enum && connector_id == g_mock_conn.connector_id) return &g_mock_conn;
    return NULL;
}
void drmModeFreeEncoder(drmModeEncoder *ptr) { (void)ptr; }
drmModeEncoder *drmModeGetEncoder(int fd, uint32_t encoder_id) {
    (void)fd;
    if (g_mock_enum && encoder_id == g_mock_enc.encoder_id) return &g_mock_enc;
    return NULL;
}
void drmModeFreePlane(drmModePlane *ptr) { (void)ptr; }
drmModePlane *drmModeGetPlane(int fd, uint32_t plane_id) {
    (void)fd; (void)plane_id;
    return NULL;
}
drmModePropertyBlobRes *drmModeGetPropertyBlob(int fd, uint32_t blob_id) {
    (void)fd;
    if (g_mock_enum && blob_id == 77u && g_mock_edid_len > 0u) return &g_mock_blob_res;
    return NULL;
}
void drmModeFreePropertyBlob(drmModePropertyBlobRes *ptr) { (void)ptr; }
void drmModeFreeCrtc(drmModeCrtc *ptr) { (void)ptr; }
drmModeCrtc *drmModeGetCrtc(int fd, uint32_t crtcId) {
    (void)fd; (void)crtcId;
    return NULL;
}
int drmModeConnectorSetProperty(int fd, uint32_t connector_id, uint32_t property_id, uint64_t value) {
    (void)fd; (void)connector_id; (void)property_id; (void)value;
    return -1;
}
void drmModeFreeResources(drmModeRes *ptr) { (void)ptr; }
drmModeRes *drmModeGetResources(int fd) {
    (void)fd;
    if (g_mock_enum) return &g_mock_res;
    return NULL;
}
void drmModeFreePlaneResources(drmModePlaneRes *ptr) { (void)ptr; }
drmModePlaneRes *drmModeGetPlaneResources(int fd) { (void)fd; return NULL; }
void drmModeFreeObjectProperties(drmModeObjectProperties *ptr) { (void)ptr; }
drmModeObjectProperties *drmModeObjectGetProperties(int fd, uint32_t object_id, uint32_t object_type) {
    (void)fd;
    if (g_mock_enum && object_id == g_mock_conn.connector_id && object_type == DRM_MODE_OBJECT_CONNECTOR) {
        return &g_mock_obj_props;
    }
    return NULL;
}
void drmModeFreeProperty(drmModePropertyRes *ptr) { (void)ptr; }
drmModePropertyRes *drmModeGetProperty(int fd, uint32_t propertyId) {
    (void)fd;
    if (g_mock_enum && propertyId == 99u) return &g_mock_prop_res;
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
/* EDID builders                                                              */
/* ------------------------------------------------------------------------- */

static const uint8_t k_edid_hdr[8] = { 0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00 };

static void fix_checksum(uint8_t *block) {
    block[127] = 0u;
    unsigned sum = 0u;
    for (size_t i = 0; i < 127u; i++) sum += block[i];
    block[127] = (uint8_t)((256u - (sum & 0xFFu)) & 0xFFu);
}

static void make_base(uint8_t edid[128], uint8_t pnp0, uint8_t pnp1, uint8_t pnp2,
                      uint8_t w_cm, uint8_t h_cm) {
    memset(edid, 0, 128u);
    memcpy(edid, k_edid_hdr, sizeof(k_edid_hdr));
    uint16_t mfg = (uint16_t)(((uint16_t)(pnp0 & 0x1Fu) << 10)
                            | ((uint16_t)(pnp1 & 0x1Fu) << 5)
                            | (uint16_t)(pnp2 & 0x1Fu));
    edid[8] = (uint8_t)(mfg >> 8);
    edid[9] = (uint8_t)(mfg & 0xFFu);
    edid[21] = w_cm;
    edid[22] = h_cm;
    edid[126] = 0u;
    fix_checksum(edid);
}

static void put_str_descriptor(uint8_t edid[128], int idx, uint8_t tag, const uint8_t data[13]) {
    size_t off = 54u + (size_t)idx * 18u;
    memset(edid + off, 0, 18u);
    edid[off + 3u] = tag;
    edid[off + 4u] = 0x00u;
    memcpy(edid + off + 5u, data, 13u);
    fix_checksum(edid);
}

static size_t make_hdr_block(uint8_t *out, uint8_t eotf, uint8_t sm1, uint8_t dlen,
                             uint8_t max_cll, uint8_t max_fall, uint8_t min_luma) {
    memset(out, 0, 32u);
    out[0] = (uint8_t)(0xE0u | (dlen & 0x1Fu));
    out[1] = 0x06u;
    out[2] = eotf;
    out[3] = sm1;
    if (dlen >= 4u) out[4] = max_cll;
    if (dlen >= 5u) out[5] = max_fall;
    if (dlen >= 6u) out[6] = min_luma;
    for (uint8_t i = 7u; i < dlen; i++) out[1u + i] = 0xAAu;
    return (size_t)1u + (size_t)dlen;
}

static void make_cta_ext(uint8_t ext[128], const uint8_t *blocks, size_t blocks_len) {
    memset(ext, 0, 128u);
    ext[0] = 0x02u; /* CTA-861 extension */
    ext[2] = (uint8_t)(4u + blocks_len);
    memcpy(ext + 4u, blocks, blocks_len);
    fix_checksum(ext);
}

static void make_ext_edid(uint8_t out[256], uint8_t pnp0, uint8_t pnp1, uint8_t pnp2,
                          const uint8_t *blocks, size_t blocks_len) {
    make_base(out, pnp0, pnp1, pnp2, 0u, 0u);
    out[126] = 1u;
    fix_checksum(out);
    make_cta_ext(out + 128u, blocks, blocks_len);
}

static int all_zero(const void *p, size_t n) {
    const uint8_t *b = (const uint8_t *)p;
    for (size_t i = 0; i < n; i++) {
        if (b[i] != 0u) return 0;
    }
    return 1;
}

/* ------------------------------------------------------------------------- */
/* Tests                                                                      */
/* ------------------------------------------------------------------------- */

static void test_null_and_short(void) {
    uint8_t edid[128];
    make_base(edid, 1u, 1u, 1u, 10u, 20u);
    VeinDrmConnectorInfo info;

    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(NULL, 128u, &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));

    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, 0u, &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));

    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, 127u, &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));

    assert(vein_drm_parse_edid(edid, 128u, NULL) == -EINVAL);
    printf("PASS null_and_short\n");
}

static void test_bad_header(void) {
    uint8_t edid[128];
    VeinDrmConnectorInfo info;

    make_base(edid, 1u, 1u, 1u, 10u, 20u);
    edid[0] = 0x01u;
    fix_checksum(edid);
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));

    make_base(edid, 1u, 1u, 1u, 10u, 20u);
    edid[7] = 0x01u;
    fix_checksum(edid);
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));
    printf("PASS bad_header\n");
}

static void test_pnp_and_physical(void) {
    uint8_t edid[128];
    VeinDrmConnectorInfo info;

    /* Valid edge codes: A=1, Z=26, middle letters. */
    make_base(edid, 1u, 1u, 1u, 53u, 30u);
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == 0);
    assert(strcmp((const char *)info.make, "AAA") == 0);
    assert(info.physical_w_mm == 530u);
    assert(info.physical_h_mm == 300u);

    make_base(edid, 26u, 26u, 26u, 0u, 255u);
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == 0);
    assert(strcmp((const char *)info.make, "ZZZ") == 0);
    assert(info.physical_w_mm == 0u);
    assert(info.physical_h_mm == 2550u);

    make_base(edid, 4u, 5u, 12u, 1u, 1u);
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == 0);
    assert(strcmp((const char *)info.make, "DEL") == 0);
    assert(info.physical_w_mm == 10u);
    assert(info.physical_h_mm == 10u);

    /* Out-of-range 5-bit PNP codes (0 and 27..31) are rejected. */
    const uint8_t bad0[][3] = {
        { 0u, 1u, 1u }, { 1u, 0u, 1u }, { 1u, 1u, 0u },
        { 27u, 1u, 1u }, { 1u, 27u, 1u }, { 1u, 1u, 31u },
    };
    for (size_t i = 0; i < sizeof(bad0) / sizeof(bad0[0]); i++) {
        make_base(edid, bad0[i][0], bad0[i][1], bad0[i][2], 10u, 20u);
        memset(&info, 0xA5, sizeof(info));
        assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == -EINVAL);
        assert(all_zero(&info, sizeof(info)));
    }
    printf("PASS pnp_and_physical\n");
}

static void test_descriptors(void) {
    uint8_t edid[128];
    VeinDrmConnectorInfo info;

    const uint8_t model[13] = { 'M','O','D','E','L',' ',' ','X',' ',' ',' ',' ',' ' };
    const uint8_t serial[13] = { 'S','N','1','2',' ',' ',' ', 0x0Au, 0, 0, 0, 0, 0 };
    const uint8_t nul_early[13] = { 'A','B', 0x00u, 'C','D','E','F','G','H','I','J','K','L' };
    const uint8_t max13[13] = { 'A','B','C','D','E','F','G','H','I','J','K','L','M' };

    make_base(edid, 1u, 1u, 1u, 10u, 20u);
    put_str_descriptor(edid, 0, 0xFCu, model);
    put_str_descriptor(edid, 1, 0xFFu, serial);
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == 0);
    assert(strcmp((const char *)info.model, "MODEL  X") == 0);
    assert(strcmp((const char *)info.serial, "SN12") == 0);

    make_base(edid, 1u, 1u, 1u, 10u, 20u);
    put_str_descriptor(edid, 2, 0xFCu, nul_early);
    put_str_descriptor(edid, 3, 0xFFu, max13);
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == 0);
    assert(strcmp((const char *)info.model, "AB") == 0);
    assert(strcmp((const char *)info.serial, "ABCDEFGHIJKLM") == 0);

    /* 0xFC/0xFF validation: byte 4 must be zero and data must be printable. */
    make_base(edid, 1u, 1u, 1u, 10u, 20u);
    put_str_descriptor(edid, 0, 0xFCu, model);
    edid[54u + 4u] = 0x01u;
    fix_checksum(edid);
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));

    const uint8_t nonprint[13] = { 'A', 0x1Fu, 'C','D','E','F','G','H','I','J','K','L','M' };
    make_base(edid, 1u, 1u, 1u, 10u, 20u);
    put_str_descriptor(edid, 0, 0xFFu, nonprint);
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));
    printf("PASS descriptors\n");
}

static void run_hdr_case(uint8_t dlen, uint8_t eotf, uint8_t sm1,
                         uint8_t max_cll, uint8_t max_fall, uint8_t min_luma,
                         uint32_t exp_has_hdr, uint32_t exp_cll,
                         uint32_t exp_fall, uint32_t exp_min) {
    uint8_t edid[256];
    uint8_t block[32];
    size_t blen = make_hdr_block(block, eotf, sm1, dlen, max_cll, max_fall, min_luma);
    make_ext_edid(edid, 1u, 1u, 1u, block, blen);
    VeinDrmConnectorInfo info;
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == 0);
    assert(info.has_hdr_metadata == exp_has_hdr);
    assert(info.hdr_max_cll == exp_cll);
    assert(info.hdr_max_fall == exp_fall);
    assert(info.hdr_min_luma_0001 == exp_min);
}

static void test_hdr_extensions(void) {
    /* dlen 3: only ext_tag, EOTF, static-metadata type bytes -> no luma. */
    run_hdr_case(3u, 0x04u, 0x00u, 0u, 0u, 0u, 1u, 0u, 0u, 0u);
    /* dlen 4: max_cll present. */
    run_hdr_case(4u, 0x04u, 0x01u, 32u, 0u, 0u, 1u, 100u, 0u, 0u);
    /* dlen 4: SM1 bit 0 clear gates luma fields off. */
    run_hdr_case(4u, 0x04u, 0x00u, 32u, 0u, 0u, 1u, 0u, 0u, 0u);
    /* dlen 5: max_cll + max_fall. */
    run_hdr_case(5u, 0x04u, 0x01u, 32u, 64u, 0u, 1u, 100u, 200u, 0u);
    /* dlen 6: max_cll + max_fall + min luma code 128. */
    run_hdr_case(6u, 0x04u, 0x01u, 32u, 64u, 128u, 1u, 100u, 200u, 2520u);
    /* dlen 8: extra trailing bytes are skipped cleanly. */
    run_hdr_case(8u, 0x04u, 0x01u, 32u, 64u, 128u, 1u, 100u, 200u, 2520u);
    /* Non-PQ EOTF bit does not set has_hdr_metadata. */
    run_hdr_case(6u, 0x01u, 0x01u, 32u, 64u, 128u, 0u, 0u, 0u, 0u);
    /* PQ + SM1 clear with full dlen still reports HDR but zero luma. */
    run_hdr_case(6u, 0x04u, 0x00u, 32u, 64u, 128u, 1u, 0u, 0u, 0u);

    /* Invalid CTA extension checksum rejects the whole EDID. */
    uint8_t edid[256];
    uint8_t block[32];
    size_t blen = make_hdr_block(block, 0x04u, 0x01u, 6u, 32u, 64u, 128u);
    make_ext_edid(edid, 1u, 1u, 1u, block, blen);
    edid[128u + 127u] ^= 0x01u;
    VeinDrmConnectorInfo info;
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));
    printf("PASS hdr_extensions\n");
}

static void test_truncated_ext_count(void) {
    uint8_t edid[256];
    VeinDrmConnectorInfo info;

    /* ext_count = 255 but only the base block is present. */
    make_base(edid, 1u, 1u, 1u, 10u, 20u);
    edid[126] = 255u;
    fix_checksum(edid);
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, 128u, &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));

    /* ext_count = 255 with exactly one extension: block 1 is truncated. */
    uint8_t block[32];
    size_t blen = make_hdr_block(block, 0x04u, 0x01u, 6u, 32u, 64u, 128u);
    make_ext_edid(edid, 1u, 1u, 1u, block, blen);
    edid[126] = 255u;
    fix_checksum(edid);
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, 256u, &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));

    /* Truncated second extension at a partial length still fails cleanly. */
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, 256u + 64u, &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));
    printf("PASS truncated_ext_count\n");
}

static void test_base_checksum(void) {
    uint8_t edid[128];
    VeinDrmConnectorInfo info;

    make_base(edid, 2u, 3u, 4u, 10u, 20u);
    assert(edid[127] != 0u || (edid[0] == 0u)); /* checksum byte present */
    uint8_t sum = 0u;
    for (size_t i = 0; i < 128u; i++) sum = (uint8_t)(sum + edid[i]);
    assert(sum == 0u);

    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == 0);
    assert(strcmp((const char *)info.make, "BCD") == 0);

    /* Flipping the checksum byte is rejected and zeroes out_info. */
    edid[127] ^= 0x55u;
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));

    /* Changing payload after checksum generation is also rejected. */
    make_base(edid, 2u, 3u, 4u, 10u, 20u);
    edid[21] = 99u;
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));
    printf("PASS base_checksum\n");
}

static void test_poisoned_zero_init(void) {
    uint8_t edid[128];
    VeinDrmConnectorInfo info, expected;

    make_base(edid, 1u, 1u, 1u, 10u, 20u);
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == 0);

    memset(&expected, 0, sizeof(expected));
    memcpy(expected.make, "AAA", 4u);
    expected.physical_w_mm = 100u;
    expected.physical_h_mm = 200u;
    assert(memcmp(&info, &expected, sizeof(info)) == 0);
    assert(all_zero(info.model, sizeof(info.model)));
    assert(all_zero(info.serial, sizeof(info.serial)));
    assert(info.connector_id == 0u && info.mode_count == 0u);
    assert(info.has_hdr_metadata == 0u && info.hdr_max_cll == 0u
        && info.hdr_max_fall == 0u && info.hdr_min_luma_0001 == 0u);

    /* Invalid EDID must also fully zero a poisoned out_info. */
    edid[0] = 0x77u;
    memset(&info, 0xA5, sizeof(info));
    assert(vein_drm_parse_edid(edid, sizeof(edid), &info) == -EINVAL);
    assert(all_zero(&info, sizeof(info)));
    printf("PASS poisoned_zero_init\n");
}

static void test_enum_connectors_preserves_fields_with_edid(void) {
    memset(&g_mock_res, 0, sizeof(g_mock_res));
    g_mock_res.count_connectors = 1;
    g_mock_res.connectors = g_mock_conn_ids;

    memset(&g_mock_conn, 0, sizeof(g_mock_conn));
    g_mock_conn.connector_id = 431u;
    g_mock_conn.encoder_id = 430u;
    g_mock_conn.connector_type = 10u; /* DP */
    g_mock_conn.connector_type_id = 1u;
    g_mock_conn.connection = DRM_MODE_CONNECTED;
    g_mock_conn.mmWidth = 600u;
    g_mock_conn.mmHeight = 340u;
    g_mock_conn.count_modes = 1;
    g_mock_conn.modes = g_mock_modes;

    memset(&g_mock_enc, 0, sizeof(g_mock_enc));
    g_mock_enc.encoder_id = 430u;
    g_mock_enc.crtc_id = 411u;

    memset(&g_mock_obj_props, 0, sizeof(g_mock_obj_props));
    g_mock_obj_props.count_props = 1u;
    g_mock_obj_props.props = g_mock_prop_ids;
    g_mock_obj_props.prop_values = g_mock_prop_vals;

    memset(&g_mock_prop_res, 0, sizeof(g_mock_prop_res));
    g_mock_prop_res.prop_id = 99u;
    g_mock_prop_res.flags = DRM_MODE_PROP_BLOB | DRM_MODE_PROP_IMMUTABLE;
    memcpy(g_mock_prop_res.name, "EDID", 5u);

    /* Valid EDID: connector metadata must survive while EDID fields populate. */
    make_base(g_mock_edid, 19u, 1u, 13u, 60u, 34u); /* "SAM" */
    const uint8_t model[13] = { 'O','d','y','s','s','e','y',' ','G','6', 0x0Au, 0, 0 };
    put_str_descriptor(g_mock_edid, 0, 0xFCu, model);
    g_mock_edid_len = 128u;
    g_mock_blob_res.id = 77u;
    g_mock_blob_res.length = 128u;
    g_mock_blob_res.data = g_mock_edid;

    g_mock_enum = 1;
    uint64_t drm_id = vein_drm_open_fd(0);
    assert(drm_id != 0u);

    VeinDrmConnectorInfo out[4];
    int32_t n = vein_drm_enum_connectors(drm_id, out, 4u);
    assert(n == 1);
    assert(out[0].connector_id == 431u);
    assert(out[0].connector_type == 10u);
    assert(out[0].connector_type_id == 1u);
    assert(out[0].connected == 1u);
    assert(out[0].crtc_id == 411u);
    assert(out[0].mode_count == 1u);
    assert(out[0].physical_w_mm == 600u);
    assert(out[0].physical_h_mm == 340u);
    assert(strcmp((const char *)out[0].make, "SAM") == 0);
    assert(strcmp((const char *)out[0].model, "Odyssey G6") == 0);

    /* Corrupt EDID: connector metadata & DRM physical size must still survive. */
    g_mock_edid[0] = 0x99u;
    n = vein_drm_enum_connectors(drm_id, out, 4u);
    assert(n == 1);
    assert(out[0].connector_id == 431u);
    assert(out[0].connected == 1u);
    assert(out[0].crtc_id == 411u);
    assert(out[0].mode_count == 1u);
    assert(out[0].physical_w_mm == 600u);
    assert(out[0].physical_h_mm == 340u);
    assert(out[0].make[0] == '\0');

    vein_drm_close(drm_id);
    g_mock_enum = 0;
    printf("PASS enum_connectors_preserves_fields_with_edid\n");
}

int main(void) {
    test_null_and_short();
    test_bad_header();
    test_pnp_and_physical();
    test_descriptors();
    test_hdr_extensions();
    test_truncated_ext_count();
    test_base_checksum();
    test_poisoned_zero_init();
    test_enum_connectors_preserves_fields_with_edid();
    printf("ALL EDID ASAN TESTS PASSED\n");
    return 0;
}
