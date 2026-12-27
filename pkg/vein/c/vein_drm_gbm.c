#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "vein_drm_gbm.h"

#include <drm.h>
#include <drm_fourcc.h>
#include <drm_mode.h>
#include <errno.h>
#include <fcntl.h>
#include <gbm.h>
#include <poll.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <xf86drm.h>
#include <xf86drmMode.h>

#define VEIN_MAX_DRM_CTXS  8u
#define VEIN_MAX_GBM_DEVS  8u
#define VEIN_MAX_GBM_BOS   256u
#define VEIN_FLIP_RING_CAP 64u
#define VEIN_MAX_PROP_SNAP 512u
#define VEIN_MAX_DUMB_OUTS 8u
#define VEIN_MAX_DMABUF_FBS 64u

typedef struct {
    uint32_t handle;
    uint32_t fb_id;
    uint32_t pitch;
    uint64_t size;
    uint8_t *map;
} DumbBuf;

typedef struct {
    uint32_t in_use;
    uint32_t connector_id;
    uint32_t crtc_id;
    uint32_t width;
    uint32_t height;
    uint32_t modeset_done;
    uint32_t cur_buf;
    DumbBuf  bufs[2];
} DumbOutSlot;

typedef struct {
    uint32_t obj_id;
    uint32_t obj_type;
    uint32_t prop_id;
    uint32_t _pad;
    uint64_t value;
} PropSnap;

typedef struct {
    uint32_t crtc_id;
    uint32_t handle;
    uint32_t w;
    uint32_t h;
    uint32_t pitch;
    int32_t  hot_x;
    int32_t  hot_y;
    int32_t  last_x;
    int32_t  last_y;
    int32_t  has_pos;
    uint8_t  vis_state;  // 0 = unknown, 1 = visible, 2 = hidden
    uint8_t  has_image;  // 1 once pixels + image_sig have been written
    uint64_t image_sig;
    uint64_t size;
    uint8_t *map;
} CursorBuf;

typedef struct {
    uint32_t fb_id;
    uint32_t gem_handles[4];
} DmabufFbEntry;

typedef struct {
    uint32_t in_use;
    uint32_t connector_id;
    uint32_t crtc_id;
    uint32_t mode_index;
    uint32_t modeset_done;
    uint32_t flip_pending;
    uint32_t primary_plane_id;
    uint32_t prop_fb_id;
} FbOutSlot;

typedef struct {
    int32_t fd;
    int32_t atomic_ok;
    uint32_t gen;
    uint8_t restored;
    PropSnap snaps[VEIN_MAX_PROP_SNAP];
    uint32_t snap_count;
    VeinDrmFlipEvent flips[VEIN_FLIP_RING_CAP];
    uint32_t flip_head;
    uint32_t flip_tail;
    uint32_t flip_count;
    DumbOutSlot dumb_outs[VEIN_MAX_DUMB_OUTS];
    CursorBuf cursor_bufs[VEIN_MAX_DUMB_OUTS];
    uint32_t cursor_crtc_set[VEIN_MAX_DUMB_OUTS];
    DmabufFbEntry dmabuf_fbs[VEIN_MAX_DMABUF_FBS];
    FbOutSlot fb_outs[VEIN_MAX_DUMB_OUTS];
} VeinDrmCtx;

typedef struct {
    uint64_t id;
    struct gbm_bo *bo;
} GbmBoEntry;

typedef struct {
    struct gbm_device *dev;
    uint64_t next_bo_id;
    uint32_t gen;
    GbmBoEntry bos[VEIN_MAX_GBM_BOS];
} VeinGbmCtx;

static VeinDrmCtx *g_drms[VEIN_MAX_DRM_CTXS];
static VeinGbmCtx *g_gbms[VEIN_MAX_GBM_DEVS];
static uint32_t g_drm_gens[VEIN_MAX_DRM_CTXS];
static uint32_t g_gbm_gens[VEIN_MAX_GBM_DEVS];
static _Thread_local VeinDrmCtx *g_active_flip_ctx = NULL;

static uint32_t next_handle_gen(uint32_t *counter) {
    uint32_t gen = *counter + 1u;
    if (gen == 0u) gen = 1u;
    *counter = gen;
    return gen;
}

// libdrm functions return either -1 with errno set or a negative errno directly
// (sometimes without setting errno). Prefer an explicit negative rc so a zero
// errno can never masquerade as success.
static inline int32_t drm_neg_err(int rc, int err) {
    if (rc < 0 && !(rc == -1 && err != 0)) {
        return (int32_t)rc;
    }
    return -(err ? err : EIO);
}

static VeinDrmCtx *drm_lookup(uint64_t drm_id) {
    uint32_t slot = (uint32_t)(drm_id & 0xFFFFFFFFull);
    uint32_t gen = (uint32_t)(drm_id >> 32);
    if (gen == 0u || slot == 0u || slot > VEIN_MAX_DRM_CTXS) return NULL;
    VeinDrmCtx *ctx = g_drms[slot - 1u];
    if (!ctx || ctx->gen != gen) return NULL;
    return ctx;
}

static VeinGbmCtx *gbm_lookup(uint64_t gbm_id) {
    uint32_t slot = (uint32_t)(gbm_id & 0xFFFFFFFFull);
    uint32_t gen = (uint32_t)(gbm_id >> 32);
    if (gen == 0u || slot == 0u || slot > VEIN_MAX_GBM_DEVS) return NULL;
    VeinGbmCtx *ctx = g_gbms[slot - 1u];
    if (!ctx || ctx->gen != gen) return NULL;
    return ctx;
}

static void copy_str_z(uint8_t *dst, size_t cap, const char *src) {
    if (!dst || cap == 0) return;
    memset(dst, 0, cap);
    if (!src) return;
    size_t n = strlen(src);
    if (n >= cap) n = cap - 1;
    memcpy(dst, src, n);
}

static uint32_t calc_refresh_mhz(const drmModeModeInfo *m) {
    if (!m || m->htotal == 0 || m->vtotal == 0) return 0u;
    uint64_t denom = (uint64_t)m->htotal * (uint64_t)m->vtotal;
    if (m->flags & DRM_MODE_FLAG_INTERLACE) denom /= 2u;
    if (m->flags & DRM_MODE_FLAG_DBLSCAN) denom *= 2u;
    if (m->vscan > 1u) denom *= (uint64_t)m->vscan;
    if (denom == 0u) return 0u;
    uint64_t mhz = ((uint64_t)m->clock * 1000000ull + (denom / 2u)) / denom;
    return (uint32_t)mhz;
}

static uint32_t find_prop_id(int fd, uint32_t obj_id, uint32_t obj_type, const char *name) {
    drmModeObjectProperties *props = drmModeObjectGetProperties(fd, obj_id, obj_type);
    if (!props) return 0u;
    uint32_t found = 0u;
    for (uint32_t i = 0; i < props->count_props; i++) {
        drmModePropertyRes *p = drmModeGetProperty(fd, props->props[i]);
        if (!p) continue;
        if (strcmp(p->name, name) == 0) {
            found = p->prop_id;
            drmModeFreeProperty(p);
            break;
        }
        drmModeFreeProperty(p);
    }
    drmModeFreeObjectProperties(props);
    return found;
}

static uint64_t get_prop_val(int fd, uint32_t obj_id, uint32_t obj_type, const char *name) {
    drmModeObjectProperties *props = drmModeObjectGetProperties(fd, obj_id, obj_type);
    if (!props) return 0u;
    uint64_t val = 0u;
    for (uint32_t i = 0; i < props->count_props; i++) {
        drmModePropertyRes *p = drmModeGetProperty(fd, props->props[i]);
        if (!p) continue;
        if (strcmp(p->name, name) == 0) {
            val = props->prop_values[i];
            drmModeFreeProperty(p);
            break;
        }
        drmModeFreeProperty(p);
    }
    drmModeFreeObjectProperties(props);
    return val;
}

static int get_prop_blob(int fd, uint32_t obj_id, uint32_t obj_type, const char *name, uint8_t **out_data, size_t *out_len) {
    *out_data = NULL;
    *out_len = 0;
    uint64_t blob_id = get_prop_val(fd, obj_id, obj_type, name);
    if (blob_id == 0u) return 0;
    drmModePropertyBlobRes *blob = drmModeGetPropertyBlob(fd, (uint32_t)blob_id);
    if (!blob || !blob->data || blob->length == 0u) {
        if (blob) drmModeFreePropertyBlob(blob);
        return 0;
    }
    uint8_t *copy = (uint8_t *)malloc(blob->length);
    if (!copy) {
        drmModeFreePropertyBlob(blob);
        return -ENOMEM;
    }
    memcpy(copy, blob->data, blob->length);
    *out_data = copy;
    *out_len = blob->length;
    drmModeFreePropertyBlob(blob);
    return 1;
}

static uint32_t hdr_luma_code_to_cdm2(uint8_t code) {
    // CTA-861.3 max luminance approximation: 50 * 2^(code / 32)
    // Fixed lookup table avoids libm pow() rounding differences.
    if (code == 0u) return 0u;
    double step = (double)code / 32.0;
    double val = 50.0;
    int whole = (int)step;
    for (int i = 0; i < whole; i++) val *= 2.0;
    double frac = step - (double)whole;
    // 2^frac ≈ 1 + ln(2)*frac + (ln(2)*frac)^2/2
    double x = 0.69314718056 * frac;
    val *= (1.0 + x + 0.5 * x * x + (x * x * x) / 6.0);
    return (uint32_t)(val + 0.5);
}

static int edid_block_checksum_ok(const uint8_t *block) {
    uint8_t sum = 0u;
    for (size_t i = 0; i < 128u; i++) sum = (uint8_t)(sum + block[i]);
    return sum == 0u;
}

int32_t vein_drm_parse_edid(const uint8_t *edid, size_t len, VeinDrmConnectorInfo *out_info) {
    if (!out_info) return -EINVAL;
    memset(out_info, 0, sizeof(*out_info));
    if (!edid || len < 128u) return -EINVAL;
    // Check EDID header and base block checksum
    static const uint8_t hdr[8] = {0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00};
    if (memcmp(edid, hdr, 8) != 0) return -EINVAL;
    if (!edid_block_checksum_ok(edid)) return -EINVAL;

    // Manufacturer PNP 3-letter ID (bytes 8..9): each 5-bit code must be 1..26 (A..Z)
    uint16_t mfg = ((uint16_t)edid[8] << 8) | (uint16_t)edid[9];
    uint32_t pnp0 = (uint32_t)((mfg >> 10) & 0x1Fu);
    uint32_t pnp1 = (uint32_t)((mfg >> 5) & 0x1Fu);
    uint32_t pnp2 = (uint32_t)(mfg & 0x1Fu);
    if (pnp0 < 1u || pnp0 > 26u || pnp1 < 1u || pnp1 > 26u || pnp2 < 1u || pnp2 > 26u) {
        return -EINVAL;
    }
    char make[4] = {
        (char)(pnp0 + 'A' - 1u),
        (char)(pnp1 + 'A' - 1u),
        (char)(pnp2 + 'A' - 1u),
        '\0',
    };
    copy_str_z(out_info->make, sizeof(out_info->make), make);

    // Physical size in cm -> mm (bytes 21..22)
    out_info->physical_w_mm = (uint32_t)edid[21] * 10u;
    out_info->physical_h_mm = (uint32_t)edid[22] * 10u;

    // Detailed descriptors (bytes 54..125, 4 x 18 bytes)
    for (size_t i = 0; i < 4u; i++) {
        size_t off = 54u + i * 18u;
        if (edid[off] == 0x00 && edid[off + 1u] == 0x00 && edid[off + 2u] == 0x00) {
            uint8_t tag = edid[off + 3u];
            if (tag == 0xFCu || tag == 0xFFu) {
                if (edid[off + 4u] != 0x00u) {
                    memset(out_info, 0, sizeof(*out_info));
                    return -EINVAL;
                }
                for (size_t j = 0; j < 13u; j++) {
                    uint8_t c = edid[off + 5u + j];
                    if (c == 0x0A || c == 0x00) break;
                    if (c < 0x20u || c > 0x7Eu) {
                        memset(out_info, 0, sizeof(*out_info));
                        return -EINVAL;
                    }
                }
            }
            char tmp[14];
            size_t tlen = 0u;
            for (size_t j = 0; j < 13u; j++) {
                uint8_t c = edid[off + 5u + j];
                if (c == 0x0A || c == 0x00) break;
                tmp[tlen++] = (char)c;
            }
            while (tlen > 0u && tmp[tlen - 1u] == ' ') tlen--;
            tmp[tlen] = '\0';
            if (tag == 0xFCu) {
                copy_str_z(out_info->model, sizeof(out_info->model), tmp);
            } else if (tag == 0xFFu) {
                copy_str_z(out_info->serial, sizeof(out_info->serial), tmp);
            }
        }
    }

    // CTA-861 extension blocks for HDR static metadata (tag 0x07, ext tag 0x06)
    uint8_t ext_count = edid[126];
    for (uint8_t b = 0; b < ext_count; b++) {
        size_t base = 128u + (size_t)b * 128u;
        if (base + 128u > len) {
            memset(out_info, 0, sizeof(*out_info));
            return -EINVAL;
        }
        if (edid[base] != 0x02u) continue; // CTA-861 extension
        if (!edid_block_checksum_ok(edid + base)) {
            memset(out_info, 0, sizeof(*out_info));
            return -EINVAL;
        }
        uint8_t dtd = edid[base + 2u];
        if (dtd <= 4u || dtd > 127u) continue;
        size_t pos = base + 4u;
        size_t end = base + dtd;
        while (pos < end) {
            uint8_t hdr_b = edid[pos];
            uint8_t tag = (uint8_t)((hdr_b >> 5) & 0x07u);
            uint8_t dlen = (uint8_t)(hdr_b & 0x1Fu);
            if (pos + 1u + dlen > end) break;
            if (tag == 7u && dlen >= 3u) {
                uint8_t ext_tag = edid[pos + 1u];
                if (ext_tag == 0x06u) { // HDR Static Metadata Data Block
                    uint8_t eotf = edid[pos + 2u];
                    if (eotf & 0x04u) { // SMPTE ST 2084 (PQ)
                        out_info->has_hdr_metadata = 1u;
                        // Luminance fields are only valid when Static Metadata Type 1 (bit 0) is set
                        if (edid[pos + 3u] & 0x01u) {
                            if (dlen >= 4u) out_info->hdr_max_cll = hdr_luma_code_to_cdm2(edid[pos + 4u]);
                            if (dlen >= 5u) out_info->hdr_max_fall = hdr_luma_code_to_cdm2(edid[pos + 5u]);
                            if (dlen >= 6u && out_info->hdr_max_cll > 0u) {
                                double min_norm = (double)edid[pos + 6u] / 255.0;
                                double min_cdm2 = (double)out_info->hdr_max_cll * (min_norm * min_norm) / 100.0;
                                out_info->hdr_min_luma_0001 = (uint32_t)(min_cdm2 * 10000.0 + 0.5);
                            }
                        }
                    }
                }
            }
            pos += 1u + dlen;
        }
    }
    return 0;
}

static int prop_is_transient(const char *name) {
    return strcmp(name, "FB_ID") == 0
        || strcmp(name, "MODE_ID") == 0
        || strcmp(name, "IN_FENCE_FD") == 0
        || strcmp(name, "OUT_FENCE_PTR") == 0;
}

static int snap_object_props(VeinDrmCtx *ctx, uint32_t obj_id, uint32_t obj_type) {
    drmModeObjectProperties *props = drmModeObjectGetProperties(ctx->fd, obj_id, obj_type);
    if (!props) return 0;
    int rc = 0;
    for (uint32_t i = 0; i < props->count_props; i++) {
        drmModePropertyRes *p = drmModeGetProperty(ctx->fd, props->props[i]);
        if (!p) continue;
        if (!(p->flags & DRM_MODE_PROP_IMMUTABLE) && !prop_is_transient(p->name)) {
            if (ctx->snap_count >= VEIN_MAX_PROP_SNAP) {
                rc = -ENOSPC;
                drmModeFreeProperty(p);
                break;
            }
            PropSnap *s = &ctx->snaps[ctx->snap_count++];
            s->obj_id = obj_id;
            s->obj_type = obj_type;
            s->prop_id = p->prop_id;
            s->value = props->prop_values[i];
        }
        drmModeFreeProperty(p);
    }
    drmModeFreeObjectProperties(props);
    return rc;
}

int32_t vein_drm_snapshot_state(uint64_t drm_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0) return -EINVAL;
    ctx->snap_count = 0u;
    drmModeRes *res = drmModeGetResources(ctx->fd);
    if (!res) return -(errno ? errno : EIO);
    int src = 0;
    for (int i = 0; i < res->count_connectors && src == 0; i++) {
        src = snap_object_props(ctx, res->connectors[i], DRM_MODE_OBJECT_CONNECTOR);
    }
    for (int i = 0; i < res->count_crtcs && src == 0; i++) {
        src = snap_object_props(ctx, res->crtcs[i], DRM_MODE_OBJECT_CRTC);
    }
    drmModeFreeResources(res);
    if (src != 0) {
        ctx->snap_count = 0u;
        return src;
    }

    drmModePlaneRes *pres = drmModeGetPlaneResources(ctx->fd);
    if (pres) {
        for (uint32_t i = 0; i < pres->count_planes; i++) {
            src = snap_object_props(ctx, pres->planes[i], DRM_MODE_OBJECT_PLANE);
            if (src != 0) break;
        }
        drmModeFreePlaneResources(pres);
        if (src != 0) {
            ctx->snap_count = 0u;
            return src;
        }
    }
    return (int32_t)ctx->snap_count;
}

int32_t vein_drm_restore_state(uint64_t drm_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0) return -EINVAL;
    if (!ctx->atomic_ok) return -ENOTSUP;
    if (ctx->snap_count > VEIN_MAX_PROP_SNAP) return -EINVAL;
    if (ctx->snap_count == 0u) return 0;

    drmModeAtomicReq *req = drmModeAtomicAlloc();
    if (!req) return -ENOMEM;
    for (uint32_t i = 0; i < ctx->snap_count; i++) {
        PropSnap *s = &ctx->snaps[i];
        if (s->prop_id == 0u) continue;
        int arc = drmModeAtomicAddProperty(req, s->obj_id, s->prop_id, s->value);
        if (arc < 0) {
            int err = errno;
            drmModeAtomicFree(req);
            return drm_neg_err(arc, err);
        }
    }
    int rc = drmModeAtomicCommit(ctx->fd, req, DRM_MODE_ATOMIC_TEST_ONLY | DRM_MODE_ATOMIC_ALLOW_MODESET, NULL);
    int err = errno;
    if (rc == 0) {
        rc = drmModeAtomicCommit(ctx->fd, req, DRM_MODE_ATOMIC_ALLOW_MODESET, NULL);
        err = errno;
    }
    drmModeAtomicFree(req);
    if (rc < 0) return drm_neg_err(rc, err);
    ctx->restored = 1u;
    return 0;
}

uint64_t vein_drm_open_fd(int32_t fd) {
    if (fd < 0) return 0u;
    uint32_t slot = VEIN_MAX_DRM_CTXS;
    for (uint32_t i = 0; i < VEIN_MAX_DRM_CTXS; i++) {
        if (!g_drms[i]) {
            slot = i;
            break;
        }
    }
    if (slot == VEIN_MAX_DRM_CTXS) return 0u;

    int owned_fd = fcntl(fd, F_DUPFD_CLOEXEC, 0);
    if (owned_fd < 0) return 0u;

    VeinDrmCtx *ctx = (VeinDrmCtx *)calloc(1, sizeof(VeinDrmCtx));
    if (!ctx) {
        close(owned_fd);
        return 0u;
    }
    ctx->fd = owned_fd;
    ctx->gen = next_handle_gen(&g_drm_gens[slot]);
    drmSetClientCap(owned_fd, DRM_CLIENT_CAP_UNIVERSAL_PLANES, 1);
    if (drmSetClientCap(owned_fd, DRM_CLIENT_CAP_ATOMIC, 1) == 0) {
        ctx->atomic_ok = 1;
    }
    uint64_t drm_id = ((uint64_t)ctx->gen << 32) | (uint64_t)(slot + 1u);
    g_drms[slot] = ctx;
    if (vein_drm_snapshot_state(drm_id) < 0) {
        vein_drm_close(drm_id);
        return 0u;
    }
    return drm_id;
}

static void destroy_cursor_buf(int fd, CursorBuf *cb);
static void destroy_dumb_buf(int fd, DumbBuf *b);

void vein_drm_close(uint64_t drm_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx) return;
    uint32_t slot = (uint32_t)(drm_id & 0xFFFFFFFFull) - 1u;
    if (!ctx->restored) {
        vein_drm_restore_state(drm_id);
    }
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        destroy_dumb_buf(ctx->fd, &ctx->dumb_outs[i].bufs[0]);
        destroy_dumb_buf(ctx->fd, &ctx->dumb_outs[i].bufs[1]);
        destroy_cursor_buf(ctx->fd, &ctx->cursor_bufs[i]);
    }
    for (uint32_t i = 0; i < VEIN_MAX_DMABUF_FBS; i++) {
        if (ctx->dmabuf_fbs[i].fb_id != 0u) {
            vein_drm_rm_fb(drm_id, ctx->dmabuf_fbs[i].fb_id);
        }
    }
    g_drms[slot] = NULL;
    if (ctx->fd >= 0) {
        close(ctx->fd);
        ctx->fd = -1;
    }
    free(ctx);
}

int32_t vein_drm_get_fd(uint64_t drm_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx) return -1;
    return ctx->fd;
}

static uint64_t find_enum_value(int fd, uint32_t obj_id, uint32_t obj_type, const char *prop_name, const char *enum_name, int *found);

int32_t vein_drm_enum_connectors(uint64_t drm_id, VeinDrmConnectorInfo *out_conns, uint32_t max_conns) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || !out_conns || max_conns == 0) return -EINVAL;
    drmModeRes *res = drmModeGetResources(ctx->fd);
    if (!res) return -(errno ? errno : EIO);

    uint32_t count = 0u;
    for (int i = 0; i < res->count_connectors && count < max_conns; i++) {
        drmModeConnector *c = drmModeGetConnector(ctx->fd, res->connectors[i]);
        if (!c) continue;
        VeinDrmConnectorInfo *dst = &out_conns[count++];
        memset(dst, 0, sizeof(*dst));
        dst->connector_id = c->connector_id;
        dst->connector_type = c->connector_type;
        dst->connector_type_id = c->connector_type_id;
        dst->connected = (c->connection == DRM_MODE_CONNECTED) ? 1u : 0u;
        dst->physical_w_mm = c->mmWidth;
        dst->physical_h_mm = c->mmHeight;
        dst->mode_count = (uint32_t)(c->count_modes > 0 ? c->count_modes : 0);
        dst->non_desktop = (uint32_t)get_prop_val(ctx->fd, c->connector_id, DRM_MODE_OBJECT_CONNECTOR, "non-desktop");
        dst->vrr_capable = (get_prop_val(ctx->fd, c->connector_id, DRM_MODE_OBJECT_CONNECTOR, "vrr_capable") != 0u) ? 1u : 0u;
        if (c->encoder_id != 0u) {
            drmModeEncoder *enc = drmModeGetEncoder(ctx->fd, c->encoder_id);
            if (enc) {
                dst->crtc_id = enc->crtc_id;
                drmModeFreeEncoder(enc);
            }
        }
        uint8_t *edid = NULL;
        size_t edid_len = 0u;
        int has_edid = 0;
        if (get_prop_blob(ctx->fd, c->connector_id, DRM_MODE_OBJECT_CONNECTOR, "EDID", &edid, &edid_len) > 0) {
            has_edid = 1;
            // Parse into a temporary struct because vein_drm_parse_edid zeroes its
            // output parameter; copying only EDID-derived fields preserves the
            // connector identity, connection state, mode_count, CRTC, and VRR flags.
            VeinDrmConnectorInfo edid_info;
            if (vein_drm_parse_edid(edid, edid_len, &edid_info) == 0) {
                if (edid_info.physical_w_mm > 0u) dst->physical_w_mm = edid_info.physical_w_mm;
                if (edid_info.physical_h_mm > 0u) dst->physical_h_mm = edid_info.physical_h_mm;
                dst->has_hdr_metadata = edid_info.has_hdr_metadata;
                dst->hdr_max_cll = edid_info.hdr_max_cll;
                dst->hdr_max_fall = edid_info.hdr_max_fall;
                dst->hdr_min_luma_0001 = edid_info.hdr_min_luma_0001;
                memcpy(dst->make, edid_info.make, sizeof(dst->make));
                memcpy(dst->model, edid_info.model, sizeof(dst->model));
                memcpy(dst->serial, edid_info.serial, sizeof(dst->serial));
            }
            free(edid);
        }
        // Require the connector's DRM driver to actually expose Colorspace(BT2020_RGB)
        // and HDR_OUTPUT_METADATA (matching Viewport hdr::capable); when an EDID is present,
        // also require the display's HDR metadata block so SDR monitors on amdgpu are not
        // misclassified as HDR-capable.
        int cs_bt2020_ok = 0;
        (void)find_enum_value(ctx->fd, c->connector_id, DRM_MODE_OBJECT_CONNECTOR, "Colorspace", "BT2020_RGB", &cs_bt2020_ok);
        uint32_t hdr_meta_prop = find_prop_id(ctx->fd, c->connector_id, DRM_MODE_OBJECT_CONNECTOR, "HDR_OUTPUT_METADATA");
        int props_hdr_ok = (cs_bt2020_ok && hdr_meta_prop != 0u) ? 1 : 0;
        if (!props_hdr_ok) {
            dst->has_hdr_metadata = 0u;
        } else if (!has_edid) {
            dst->has_hdr_metadata = 1u;
        }
        drmModeFreeConnector(c);
    }
    drmModeFreeResources(res);
    return (int32_t)count;
}

int32_t vein_drm_get_connector_modes(uint64_t drm_id, uint32_t connector_id, VeinDrmMode *out_modes, uint32_t max_modes) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || !out_modes || max_modes == 0) return -EINVAL;
    drmModeConnector *c = drmModeGetConnector(ctx->fd, connector_id);
    if (!c) return -(errno ? errno : EIO);
    uint32_t count = 0u;
    for (int i = 0; i < c->count_modes && count < max_modes; i++) {
        drmModeModeInfo *m = &c->modes[i];
        VeinDrmMode *dst = &out_modes[count++];
        memset(dst, 0, sizeof(*dst));
        dst->width = m->hdisplay;
        dst->height = m->vdisplay;
        dst->refresh_mhz = calc_refresh_mhz(m);
        dst->flags = m->flags;
        dst->type = m->type;
        dst->preferred = (m->type & DRM_MODE_TYPE_PREFERRED) ? 1u : 0u;
        dst->clock_khz = m->clock;
        copy_str_z(dst->name, sizeof(dst->name), m->name);
    }
    drmModeFreeConnector(c);
    return (int32_t)count;
}

int32_t vein_drm_enum_crtcs(uint64_t drm_id, VeinDrmCrtcInfo *out_crtcs, uint32_t max_crtcs) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || !out_crtcs || max_crtcs == 0) return -EINVAL;
    drmModeRes *res = drmModeGetResources(ctx->fd);
    if (!res) return -(errno ? errno : EIO);
    uint32_t count = 0u;
    for (int i = 0; i < res->count_crtcs && count < max_crtcs; i++) {
        drmModeCrtc *c = drmModeGetCrtc(ctx->fd, res->crtcs[i]);
        if (!c) continue;
        VeinDrmCrtcInfo *dst = &out_crtcs[count++];
        memset(dst, 0, sizeof(*dst));
        dst->crtc_id = c->crtc_id;
        dst->active = (uint32_t)get_prop_val(ctx->fd, c->crtc_id, DRM_MODE_OBJECT_CRTC, "ACTIVE");
        dst->mode_valid = (uint32_t)c->mode_valid;
        if (c->mode_valid) {
            dst->width = c->mode.hdisplay;
            dst->height = c->mode.vdisplay;
            dst->refresh_mhz = calc_refresh_mhz(&c->mode);
        }
        drmModeFreeCrtc(c);
    }
    drmModeFreeResources(res);
    return (int32_t)count;
}

int32_t vein_drm_enum_planes(uint64_t drm_id, VeinDrmPlaneInfo *out_planes, uint32_t max_planes) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || !out_planes || max_planes == 0) return -EINVAL;
    drmModePlaneRes *pres = drmModeGetPlaneResources(ctx->fd);
    if (!pres) return -(errno ? errno : EIO);
    uint32_t count = 0u;
    for (uint32_t i = 0; i < pres->count_planes && count < max_planes; i++) {
        drmModePlane *p = drmModeGetPlane(ctx->fd, pres->planes[i]);
        if (!p) continue;
        VeinDrmPlaneInfo *dst = &out_planes[count++];
        dst->plane_id = p->plane_id;
        dst->possible_crtcs = p->possible_crtcs;
        dst->plane_type = (uint32_t)get_prop_val(ctx->fd, p->plane_id, DRM_MODE_OBJECT_PLANE, "type");
        dst->crtc_id = p->crtc_id;
        drmModeFreePlane(p);
    }
    drmModeFreePlaneResources(pres);
    return (int32_t)count;
}

int32_t vein_drm_enum_plane_formats(
    uint64_t drm_id,
    uint32_t plane_id,
    uint32_t *out_fourccs,
    uint64_t *out_mods,
    uint32_t max_pairs
) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || plane_id == 0u || !out_fourccs || !out_mods || max_pairs == 0u) {
        return -EINVAL;
    }
    uint8_t *blob_data = NULL;
    size_t blob_len = 0u;
    int got_blob = get_prop_blob(ctx->fd, plane_id, DRM_MODE_OBJECT_PLANE, "IN_FORMATS", &blob_data, &blob_len);
    uint32_t count = 0u;
    if (got_blob > 0 && blob_data && blob_len >= sizeof(struct drm_format_modifier_blob)) {
        const struct drm_format_modifier_blob *hdr = (const struct drm_format_modifier_blob *)blob_data;
        uint64_t fmts_end = (uint64_t)hdr->formats_offset + (uint64_t)hdr->count_formats * sizeof(uint32_t);
        uint64_t mods_end = (uint64_t)hdr->modifiers_offset + (uint64_t)hdr->count_modifiers * sizeof(struct drm_format_modifier);
        if (hdr->version == FORMAT_BLOB_CURRENT
            && hdr->formats_offset >= sizeof(struct drm_format_modifier_blob)
            && hdr->modifiers_offset >= sizeof(struct drm_format_modifier_blob)
            && fmts_end <= (uint64_t)blob_len
            && mods_end <= (uint64_t)blob_len
            && (hdr->formats_offset % sizeof(uint32_t)) == 0u
            && (hdr->modifiers_offset % sizeof(uint64_t)) == 0u) {
            const uint32_t *formats = (const uint32_t *)(blob_data + hdr->formats_offset);
            const struct drm_format_modifier *mods = (const struct drm_format_modifier *)(blob_data + hdr->modifiers_offset);
            for (uint32_t mi = 0; mi < hdr->count_modifiers && count < max_pairs; mi++) {
                uint64_t mask = mods[mi].formats;
                uint32_t base = mods[mi].offset;
                for (uint32_t bit = 0; bit < 64u && count < max_pairs; bit++) {
                    if ((mask & (1ull << bit)) == 0u) continue;
                    uint64_t fi = (uint64_t)base + (uint64_t)bit;
                    if (fi < (uint64_t)hdr->count_formats) {
                        out_fourccs[count] = formats[fi];
                        out_mods[count] = mods[mi].modifier;
                        count++;
                    }
                }
            }
            free(blob_data);
            return (int32_t)count;
        }
    }
    if (blob_data) free(blob_data);

    drmModePlane *p = drmModeGetPlane(ctx->fd, plane_id);
    if (!p) return -(errno ? errno : EIO);
    for (uint32_t i = 0; i < p->count_formats && count < max_pairs; i++) {
        out_fourccs[count] = p->formats[i];
        out_mods[count] = DRM_FORMAT_MOD_LINEAR;
        count++;
    }
    drmModeFreePlane(p);
    return (int32_t)count;
}

int32_t vein_drm_set_vrr(uint64_t drm_id, uint32_t crtc_id, uint32_t enabled) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || crtc_id == 0u) return -EINVAL;
    if (!ctx->atomic_ok) return -ENOTSUP;
    uint32_t prop = find_prop_id(ctx->fd, crtc_id, DRM_MODE_OBJECT_CRTC, "VRR_ENABLED");
    if (prop == 0u) return -ENOTSUP;
    drmModeAtomicReq *req = drmModeAtomicAlloc();
    if (!req) return -ENOMEM;
    int arc = drmModeAtomicAddProperty(req, crtc_id, prop, enabled ? 1u : 0u);
    if (arc < 0) {
        int err = errno;
        drmModeAtomicFree(req);
        return drm_neg_err(arc, err);
    }
    int rc = drmModeAtomicCommit(ctx->fd, req, DRM_MODE_ATOMIC_TEST_ONLY, NULL);
    int err = errno;
    if (rc == 0) {
        rc = drmModeAtomicCommit(ctx->fd, req, 0, NULL);
        err = errno;
    }
    drmModeAtomicFree(req);
    return rc < 0 ? drm_neg_err(rc, err) : 0;
}

static uint64_t find_enum_value(int fd, uint32_t obj_id, uint32_t obj_type, const char *prop_name, const char *enum_name, int *found) {
    *found = 0;
    drmModeObjectProperties *props = drmModeObjectGetProperties(fd, obj_id, obj_type);
    if (!props) return 0u;
    uint64_t out = 0u;
    for (uint32_t i = 0; i < props->count_props; i++) {
        drmModePropertyRes *p = drmModeGetProperty(fd, props->props[i]);
        if (!p) continue;
        if (strcmp(p->name, prop_name) == 0 && (p->flags & DRM_MODE_PROP_ENUM)) {
            for (int j = 0; j < p->count_enums; j++) {
                if (strcmp(p->enums[j].name, enum_name) == 0) {
                    out = p->enums[j].value;
                    *found = 1;
                    break;
                }
            }
            drmModeFreeProperty(p);
            break;
        }
        drmModeFreeProperty(p);
    }
    drmModeFreeObjectProperties(props);
    return out;
}

int32_t vein_drm_set_dpms(uint64_t drm_id, uint32_t connector_id, uint32_t crtc_id, int32_t on) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || connector_id == 0u) return -EINVAL;

    FbOutSlot *slot = NULL;
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->fb_outs[i].in_use && (ctx->fb_outs[i].crtc_id == crtc_id || ctx->fb_outs[i].connector_id == connector_id)) {
            slot = &ctx->fb_outs[i];
            break;
        }
    }

    int rc = -ENOTSUP;
    if (!on) {
        // Drain any in-flight page flip briefly so atomic ACTIVE=0 never races a pending flip.
        if (slot && slot->flip_pending) {
            struct pollfd pfd = { .fd = ctx->fd, .events = POLLIN, .revents = 0 };
            int prc;
            do {
                pfd.revents = 0;
                prc = poll(&pfd, 1, 25);
            } while (prc < 0 && errno == EINTR);
            if (prc > 0 && (pfd.revents & POLLIN)) {
                (void)vein_drm_handle_events(drm_id);
            }
        }
        if (ctx->atomic_ok) {
            if (crtc_id == 0u) return -EINVAL;
            drmModeAtomicReq *req = drmModeAtomicAlloc();
            if (!req) return -ENOMEM;
            uint32_t p_crtc_active = find_prop_id(ctx->fd, crtc_id, DRM_MODE_OBJECT_CRTC, "ACTIVE");
            if (p_crtc_active != 0u) {
                int add_rc = drmModeAtomicAddProperty(req, crtc_id, p_crtc_active, 0u);
                if (add_rc < 0) {
                    int aerr = errno;
                    drmModeAtomicFree(req);
                    return drm_neg_err(add_rc, aerr);
                }
                int arc = drmModeAtomicCommit(ctx->fd, req, DRM_MODE_ATOMIC_ALLOW_MODESET, NULL);
                int aerr = errno;
                drmModeAtomicFree(req);
                rc = (arc == 0) ? 0 : drm_neg_err(arc, aerr);
            } else {
                drmModeAtomicFree(req);
                rc = -ENOTSUP;
            }
        } else {
            uint32_t dpms_prop = find_prop_id(ctx->fd, connector_id, DRM_MODE_OBJECT_CONNECTOR, "DPMS");
            if (dpms_prop != 0u) {
                int lrc = drmModeConnectorSetProperty(ctx->fd, connector_id, dpms_prop, DRM_MODE_DPMS_OFF);
                int lerr = errno;
                rc = (lrc == 0) ? 0 : drm_neg_err(lrc, lerr);
            } else {
                rc = -ENOTSUP;
            }
        }
        if (slot && rc == 0) {
            if (!slot->flip_pending) slot->flip_pending = 0u;
            slot->modeset_done = 0u;
        }
        if (rc == 0 && crtc_id != 0u) {
            for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
                if (ctx->cursor_crtc_set[i] == crtc_id) ctx->cursor_crtc_set[i] = 0u;
                if (ctx->cursor_bufs[i].crtc_id == crtc_id) ctx->cursor_bufs[i].vis_state = 0u;
            }
        }
        return rc;
    }

    // Waking back up: clear legacy DPMS if present and let the next present_fb perform
    // a clean atomic modeset (ACTIVE=1 + MODE_ID + primary plane FB_ID/SRC/CRTC).
    uint32_t dpms_prop = find_prop_id(ctx->fd, connector_id, DRM_MODE_OBJECT_CONNECTOR, "DPMS");
    if (dpms_prop != 0u) {
        int lrc = drmModeConnectorSetProperty(ctx->fd, connector_id, dpms_prop, DRM_MODE_DPMS_ON);
        int lerr = errno;
        rc = (lrc == 0) ? 0 : drm_neg_err(lrc, lerr);
    } else {
        rc = 0;
    }
    if (slot && rc == 0) {
        slot->flip_pending = 0u;
        slot->modeset_done = 0u;
    }
    if (rc == 0 && crtc_id != 0u) {
        for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
            if (ctx->cursor_crtc_set[i] == crtc_id) ctx->cursor_crtc_set[i] = 0u;
            if (ctx->cursor_bufs[i].crtc_id == crtc_id) ctx->cursor_bufs[i].vis_state = 0u;
        }
    }
    return rc;
}

int32_t vein_drm_set_hdr_metadata(uint64_t drm_id, uint32_t connector_id, uint32_t colorspace, const VeinHdrStaticMeta *meta) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || connector_id == 0u) return -EINVAL;
    if (!ctx->atomic_ok) return -ENOTSUP;
    uint32_t cs_prop = find_prop_id(ctx->fd, connector_id, DRM_MODE_OBJECT_CONNECTOR, "Colorspace");
    uint32_t hdr_prop = find_prop_id(ctx->fd, connector_id, DRM_MODE_OBJECT_CONNECTOR, "HDR_OUTPUT_METADATA");
    int want_hdr = (colorspace == VEIN_DRM_COLORSPACE_BT2020RGB && meta && meta->eotf != 0u) ? 1 : 0;
    if (want_hdr && (cs_prop == 0u || hdr_prop == 0u)) return -ENOTSUP;
    if (!want_hdr && cs_prop == 0u && hdr_prop == 0u) return 0;

    // Drain any in-flight page flip on this connector so ALLOW_MODESET never races with
    // a pending flip at high refresh rates (240Hz -> EBUSY).
    FbOutSlot *slot = NULL;
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->fb_outs[i].in_use && ctx->fb_outs[i].connector_id == connector_id) {
            slot = &ctx->fb_outs[i];
            break;
        }
    }
    if (slot && slot->flip_pending) {
        for (int tries = 0; tries < 5 && slot->flip_pending; tries++) {
            struct pollfd pfd = { .fd = ctx->fd, .events = POLLIN, .revents = 0 };
            int prc;
            do {
                pfd.revents = 0;
                prc = poll(&pfd, 1, 12);
            } while (prc < 0 && errno == EINTR);
            if (prc < 0) return -(errno ? errno : EIO);
            if (prc > 0 && (pfd.revents & POLLIN)) {
                int hrc = vein_drm_handle_events(drm_id);
                if (hrc < 0) return hrc;
            }
        }
    }

    drmModeAtomicReq *req = drmModeAtomicAlloc();
    if (!req) return -ENOMEM;

    uint32_t blob_id = 0u;
    uint64_t want_cs_val = 0u;
    int cs_found = 0;
    if (cs_prop != 0u) {
        const char *cs_name = want_hdr ? "BT2020_RGB" : "Default";
        want_cs_val = find_enum_value(ctx->fd, connector_id, DRM_MODE_OBJECT_CONNECTOR, "Colorspace", cs_name, &cs_found);
        if (want_hdr && !cs_found) {
            drmModeAtomicFree(req);
            return -ENOTSUP;
        }
        if (cs_found) {
            int add_rc = drmModeAtomicAddProperty(req, connector_id, cs_prop, want_cs_val);
            if (add_rc < 0) {
                int aerr = errno;
                drmModeAtomicFree(req);
                return drm_neg_err(add_rc, aerr);
            }
        }
    }
    if (hdr_prop != 0u) {
        if (want_hdr) {
            if (meta->eotf > 3u) {
                drmModeAtomicFree(req);
                return -EINVAL;
            }
            struct hdr_output_metadata hm;
            memset(&hm, 0, sizeof(hm));
            hm.metadata_type = 0u; // HDMI_STATIC_METADATA_TYPE1
            hm.hdmi_metadata_type1.eotf = (uint8_t)meta->eotf;
            hm.hdmi_metadata_type1.metadata_type = 0u;
            hm.hdmi_metadata_type1.max_display_mastering_luminance = meta->max_luma > UINT16_MAX ? UINT16_MAX : (uint16_t)meta->max_luma;
            hm.hdmi_metadata_type1.min_display_mastering_luminance = meta->min_luma_0001 > UINT16_MAX ? UINT16_MAX : (uint16_t)meta->min_luma_0001;
            hm.hdmi_metadata_type1.max_cll = meta->max_cll > UINT16_MAX ? UINT16_MAX : (uint16_t)meta->max_cll;
            hm.hdmi_metadata_type1.max_fall = meta->max_fall > UINT16_MAX ? UINT16_MAX : (uint16_t)meta->max_fall;
            int brc = drmModeCreatePropertyBlob(ctx->fd, &hm, sizeof(hm), &blob_id);
            int berr = errno;
            if (brc != 0 || blob_id == 0u) {
                if (blob_id != 0u) drmModeDestroyPropertyBlob(ctx->fd, blob_id);
                drmModeAtomicFree(req);
                return drm_neg_err(brc, berr);
            }
            int add_rc = drmModeAtomicAddProperty(req, connector_id, hdr_prop, blob_id);
            if (add_rc < 0) {
                int aerr = errno;
                drmModeDestroyPropertyBlob(ctx->fd, blob_id);
                drmModeAtomicFree(req);
                return drm_neg_err(add_rc, aerr);
            }
        } else {
            int add_rc = drmModeAtomicAddProperty(req, connector_id, hdr_prop, 0u);
            if (add_rc < 0) {
                int aerr = errno;
                drmModeAtomicFree(req);
                return drm_neg_err(add_rc, aerr);
            }
        }
    }

    int rc = drmModeAtomicCommit(ctx->fd, req, DRM_MODE_ATOMIC_TEST_ONLY | DRM_MODE_ATOMIC_ALLOW_MODESET, NULL);
    int err = errno;
    if (rc == 0) {
        rc = drmModeAtomicCommit(ctx->fd, req, DRM_MODE_ATOMIC_ALLOW_MODESET, NULL);
        err = errno;
    }
    drmModeAtomicFree(req);
    if (rc < 0) {
        if (blob_id != 0u) drmModeDestroyPropertyBlob(ctx->fd, blob_id);
        return drm_neg_err(rc, err);
    }
    uint64_t rb_cs = get_prop_val(ctx->fd, connector_id, DRM_MODE_OBJECT_CONNECTOR, "Colorspace");
    uint64_t rb_hdr = get_prop_val(ctx->fd, connector_id, DRM_MODE_OBJECT_CONNECTOR, "HDR_OUTPUT_METADATA");
    if (blob_id != 0u) drmModeDestroyPropertyBlob(ctx->fd, blob_id);
    if (want_hdr) {
        if ((cs_found && rb_cs != want_cs_val) || rb_hdr == 0u) {
            return -EIO;
        }
    } else {
        if (hdr_prop != 0u && rb_hdr != 0u) {
            return -EIO;
        }
    }
    return 0;
}

int32_t vein_drm_set_gamma_lut(uint64_t drm_id, uint32_t crtc_id, const uint16_t *rgb, uint32_t lut_size) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || crtc_id == 0u || (!rgb && lut_size > 0u)) return -EINVAL;
    if (!ctx->atomic_ok) return -ENOTSUP;
    uint32_t prop = find_prop_id(ctx->fd, crtc_id, DRM_MODE_OBJECT_CRTC, "GAMMA_LUT");
    if (prop == 0u) return -ENOTSUP;
    // Reject lut_size values whose byte size or interleaved RGB index would
    // overflow uint32_t (blob size) or size_t (calloc).
    if ((uint64_t)lut_size > (uint64_t)(SIZE_MAX / sizeof(struct drm_color_lut)) ||
        (uint64_t)lut_size * sizeof(struct drm_color_lut) > (uint64_t)UINT32_MAX ||
        (uint64_t)lut_size * 3u > (uint64_t)UINT32_MAX) {
        return -EINVAL;
    }

    uint32_t blob_id = 0u;
    if (lut_size > 0u) {
        int32_t gamma_size = vein_drm_get_gamma_size(drm_id, crtc_id);
        if (gamma_size <= 0) return gamma_size < 0 ? gamma_size : -ENOTSUP;
        if (lut_size != (uint32_t)gamma_size) return -EINVAL;
        struct drm_color_lut *lut = (struct drm_color_lut *)calloc(lut_size, sizeof(struct drm_color_lut));
        if (!lut) return -ENOMEM;
        for (uint32_t i = 0; i < lut_size; i++) {
            size_t base = (size_t)i * 3u;
            lut[i].red = rgb[base + 0u];
            lut[i].green = rgb[base + 1u];
            lut[i].blue = rgb[base + 2u];
        }
        int brc = drmModeCreatePropertyBlob(ctx->fd, lut, (uint32_t)((uint64_t)lut_size * sizeof(struct drm_color_lut)), &blob_id);
        int berr = errno;
        free(lut);
        if (brc != 0 || blob_id == 0u) {
            if (blob_id != 0u) drmModeDestroyPropertyBlob(ctx->fd, blob_id);
            return drm_neg_err(brc, berr);
        }
    }

    drmModeAtomicReq *req = drmModeAtomicAlloc();
    if (!req) {
        if (blob_id != 0u) drmModeDestroyPropertyBlob(ctx->fd, blob_id);
        return -ENOMEM;
    }
    int arc = drmModeAtomicAddProperty(req, crtc_id, prop, blob_id);
    if (arc < 0) {
        int err = errno;
        if (blob_id != 0u) drmModeDestroyPropertyBlob(ctx->fd, blob_id);
        drmModeAtomicFree(req);
        return drm_neg_err(arc, err);
    }
    int rc = drmModeAtomicCommit(ctx->fd, req, DRM_MODE_ATOMIC_TEST_ONLY, NULL);
    int err = errno;
    if (rc == 0) {
        rc = drmModeAtomicCommit(ctx->fd, req, 0, NULL);
        err = errno;
    }
    if (blob_id != 0u) drmModeDestroyPropertyBlob(ctx->fd, blob_id);
    drmModeAtomicFree(req);
    return rc < 0 ? drm_neg_err(rc, err) : 0;
}

int32_t vein_drm_set_ctm(uint64_t drm_id, uint32_t crtc_id, const int64_t *matrix9) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || crtc_id == 0u || !matrix9) return -EINVAL;
    if (!ctx->atomic_ok) return -ENOTSUP;
    uint32_t prop = find_prop_id(ctx->fd, crtc_id, DRM_MODE_OBJECT_CRTC, "CTM");
    if (prop == 0u) return -ENOTSUP;

    struct drm_color_ctm ctm;
    for (int i = 0; i < 9; i++) {
        // S31.32 sign-magnitude format
        int64_t v = matrix9[i];
        if (v < 0) ctm.matrix[i] = ((uint64_t)0u - (uint64_t)v) | (1ull << 63);
        else ctm.matrix[i] = (uint64_t)v;
    }
    uint32_t blob_id = 0u;
    int brc = drmModeCreatePropertyBlob(ctx->fd, &ctm, sizeof(ctm), &blob_id);
    int berr = errno;
    if (brc != 0 || blob_id == 0u) {
        if (blob_id != 0u) drmModeDestroyPropertyBlob(ctx->fd, blob_id);
        return drm_neg_err(brc, berr);
    }

    drmModeAtomicReq *req = drmModeAtomicAlloc();
    if (!req) {
        drmModeDestroyPropertyBlob(ctx->fd, blob_id);
        return -ENOMEM;
    }
    int arc = drmModeAtomicAddProperty(req, crtc_id, prop, blob_id);
    if (arc < 0) {
        int err = errno;
        drmModeDestroyPropertyBlob(ctx->fd, blob_id);
        drmModeAtomicFree(req);
        return drm_neg_err(arc, err);
    }
    int rc = drmModeAtomicCommit(ctx->fd, req, DRM_MODE_ATOMIC_TEST_ONLY, NULL);
    int err = errno;
    if (rc == 0) {
        rc = drmModeAtomicCommit(ctx->fd, req, 0, NULL);
        err = errno;
    }
    drmModeDestroyPropertyBlob(ctx->fd, blob_id);
    drmModeAtomicFree(req);
    return rc < 0 ? drm_neg_err(rc, err) : 0;
}

int32_t vein_drm_atomic_modeset_commit(
    uint64_t drm_id,
    uint32_t connector_id,
    uint32_t crtc_id,
    uint32_t plane_id,
    uint32_t fb_id,
    uint32_t mode_index,
    uint32_t test_only,
    uint32_t allow_modeset,
    uint64_t user_data
) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || !ctx->atomic_ok) return -ENOTSUP;

    drmModeConnector *conn = drmModeGetConnector(ctx->fd, connector_id);
    if (!conn || conn->count_modes <= 0 || mode_index >= (uint32_t)conn->count_modes) {
        if (conn) drmModeFreeConnector(conn);
        return -EINVAL;
    }
    drmModeModeInfo mode = conn->modes[mode_index];
    drmModeFreeConnector(conn);

    uint32_t mode_blob = 0u;
    int brc = drmModeCreatePropertyBlob(ctx->fd, &mode, sizeof(mode), &mode_blob);
    if (brc != 0 || mode_blob == 0u) {
        if (mode_blob != 0u) drmModeDestroyPropertyBlob(ctx->fd, mode_blob);
        return drm_neg_err(brc, errno);
    }

    drmModeAtomicReq *req = drmModeAtomicAlloc();
    if (!req) {
        drmModeDestroyPropertyBlob(ctx->fd, mode_blob);
        return -ENOMEM;
    }

    uint32_t p_conn_crtc = find_prop_id(ctx->fd, connector_id, DRM_MODE_OBJECT_CONNECTOR, "CRTC_ID");
    uint32_t p_crtc_active = find_prop_id(ctx->fd, crtc_id, DRM_MODE_OBJECT_CRTC, "ACTIVE");
    uint32_t p_crtc_mode = find_prop_id(ctx->fd, crtc_id, DRM_MODE_OBJECT_CRTC, "MODE_ID");
    uint32_t p_plane_fb = find_prop_id(ctx->fd, plane_id, DRM_MODE_OBJECT_PLANE, "FB_ID");
    uint32_t p_plane_crtc = find_prop_id(ctx->fd, plane_id, DRM_MODE_OBJECT_PLANE, "CRTC_ID");
    uint32_t p_plane_sx = find_prop_id(ctx->fd, plane_id, DRM_MODE_OBJECT_PLANE, "SRC_X");
    uint32_t p_plane_sy = find_prop_id(ctx->fd, plane_id, DRM_MODE_OBJECT_PLANE, "SRC_Y");
    uint32_t p_plane_sw = find_prop_id(ctx->fd, plane_id, DRM_MODE_OBJECT_PLANE, "SRC_W");
    uint32_t p_plane_sh = find_prop_id(ctx->fd, plane_id, DRM_MODE_OBJECT_PLANE, "SRC_H");
    uint32_t p_plane_cx = find_prop_id(ctx->fd, plane_id, DRM_MODE_OBJECT_PLANE, "CRTC_X");
    uint32_t p_plane_cy = find_prop_id(ctx->fd, plane_id, DRM_MODE_OBJECT_PLANE, "CRTC_Y");
    uint32_t p_plane_cw = find_prop_id(ctx->fd, plane_id, DRM_MODE_OBJECT_PLANE, "CRTC_W");
    uint32_t p_plane_ch = find_prop_id(ctx->fd, plane_id, DRM_MODE_OBJECT_PLANE, "CRTC_H");

    if (p_conn_crtc == 0u || p_crtc_active == 0u || p_crtc_mode == 0u ||
        p_plane_fb == 0u || p_plane_crtc == 0u ||
        p_plane_sx == 0u || p_plane_sy == 0u || p_plane_sw == 0u || p_plane_sh == 0u ||
        p_plane_cx == 0u || p_plane_cy == 0u || p_plane_cw == 0u || p_plane_ch == 0u) {
        drmModeDestroyPropertyBlob(ctx->fd, mode_blob);
        drmModeAtomicFree(req);
        return -ENOTSUP;
    }

    drmModeAtomicAddProperty(req, connector_id, p_conn_crtc, crtc_id);
    drmModeAtomicAddProperty(req, crtc_id, p_crtc_active, 1u);
    drmModeAtomicAddProperty(req, crtc_id, p_crtc_mode, mode_blob);
    drmModeAtomicAddProperty(req, plane_id, p_plane_fb, fb_id);
    drmModeAtomicAddProperty(req, plane_id, p_plane_crtc, crtc_id);
    drmModeAtomicAddProperty(req, plane_id, p_plane_sx, 0u);
    drmModeAtomicAddProperty(req, plane_id, p_plane_sy, 0u);
    drmModeAtomicAddProperty(req, plane_id, p_plane_sw, (uint64_t)mode.hdisplay << 16);
    drmModeAtomicAddProperty(req, plane_id, p_plane_sh, (uint64_t)mode.vdisplay << 16);
    drmModeAtomicAddProperty(req, plane_id, p_plane_cx, 0u);
    drmModeAtomicAddProperty(req, plane_id, p_plane_cy, 0u);
    drmModeAtomicAddProperty(req, plane_id, p_plane_cw, mode.hdisplay);
    drmModeAtomicAddProperty(req, plane_id, p_plane_ch, mode.vdisplay);

    // Always pre-check with TEST_ONLY before committing.
    uint32_t flags = DRM_MODE_ATOMIC_TEST_ONLY;
    if (allow_modeset) flags |= DRM_MODE_ATOMIC_ALLOW_MODESET;
    int rc = drmModeAtomicCommit(ctx->fd, req, flags, NULL);
    int err = errno;
    if (rc == 0 && !test_only) {
        uint32_t commit_flags = DRM_MODE_PAGE_FLIP_EVENT | DRM_MODE_ATOMIC_NONBLOCK;
        if (allow_modeset) commit_flags |= DRM_MODE_ATOMIC_ALLOW_MODESET;
        rc = drmModeAtomicCommit(ctx->fd, req, commit_flags, (void *)(uintptr_t)user_data);
        err = errno;
    }

    drmModeDestroyPropertyBlob(ctx->fd, mode_blob);
    drmModeAtomicFree(req);
    return rc < 0 ? drm_neg_err(rc, err) : 0;
}

static void on_page_flip(int fd, unsigned int frame, unsigned int sec, unsigned int usec, unsigned int crtc_id, void *data) {
    (void)fd;
    VeinDrmCtx *ctx = g_active_flip_ctx;
    if (!ctx) return;
    if (ctx->flip_count == VEIN_FLIP_RING_CAP) {
        ctx->flip_head = (ctx->flip_head + 1u) % VEIN_FLIP_RING_CAP;
        ctx->flip_count--;
    }
    VeinDrmFlipEvent *ev = &ctx->flips[ctx->flip_tail];
    ev->crtc_id = crtc_id;
    ev->frame = frame;
    ev->sec = sec;
    ev->usec = usec;
    ev->user_data = (uint64_t)(uintptr_t)data;
    ctx->flip_tail = (ctx->flip_tail + 1u) % VEIN_FLIP_RING_CAP;
    ctx->flip_count++;
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->fb_outs[i].in_use && ctx->fb_outs[i].crtc_id == crtc_id) {
            ctx->fb_outs[i].flip_pending = 0u;
        }
    }
}

int32_t vein_drm_handle_events(uint64_t drm_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0) return -EINVAL;
    struct pollfd pfd = { .fd = ctx->fd, .events = POLLIN, .revents = 0 };
    int prc = poll(&pfd, 1, 0);
    if (prc < 0) {
        if (errno == EINTR) return 0;
        return -(errno ? errno : EIO);
    }
    if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) {
        return -(errno ? errno : EIO);
    }
    if (prc == 0 || !(pfd.revents & POLLIN)) return 0;

    drmEventContext evctx;
    memset(&evctx, 0, sizeof(evctx));
    evctx.version = 3;
    evctx.page_flip_handler2 = on_page_flip;
    g_active_flip_ctx = ctx;
    int rc = drmHandleEvent(ctx->fd, &evctx);
    int err = errno;
    g_active_flip_ctx = NULL;
    return rc != 0 ? (rc < 0 ? drm_neg_err(rc, err) : rc) : 1;
}

int32_t vein_drm_pop_flip_event(uint64_t drm_id, VeinDrmFlipEvent *out_ev) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || !out_ev) return -1;
    if (ctx->flip_count == 0u) return 0;
    *out_ev = ctx->flips[ctx->flip_head];
    ctx->flip_head = (ctx->flip_head + 1u) % VEIN_FLIP_RING_CAP;
    ctx->flip_count--;
    return 1;
}

int32_t vein_drm_create_lease(uint64_t drm_id, const uint32_t *object_ids, uint32_t object_count, uint32_t *out_lessee_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || !object_ids || object_count == 0u || !out_lessee_id) return -EINVAL;
    uint32_t lessee_id = 0u;
    int lease_fd = drmModeCreateLease(ctx->fd, object_ids, (int)object_count, O_CLOEXEC, &lessee_id);
    if (lease_fd < 0) return drm_neg_err(lease_fd, errno);
    *out_lessee_id = lessee_id;
    return (int32_t)lease_fd;
}

int32_t vein_drm_revoke_lease(uint64_t drm_id, uint32_t lessee_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx) return -EINVAL;
    int rc = drmModeRevokeLease(ctx->fd, lessee_id);
    int err = errno;
    return rc < 0 ? drm_neg_err(rc, err) : 0;
}

// Tolerates both EINVAL and EACCES on kernel 7.1+ amdgpu when dropping master.
int32_t vein_drm_drop_master_safe(uint64_t drm_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx) return -EINVAL;
    int rc = drmDropMaster(ctx->fd);
    if (rc == 0) return 0;
    if (errno == EINVAL || errno == EACCES) {
        return VEIN_DRM_MASTER_DROP_DENIED;
    }
    return drm_neg_err(rc, errno);
}

static void destroy_dumb_buf(int fd, DumbBuf *b) {
    if (b->map && b->map != MAP_FAILED) {
        munmap(b->map, (size_t)b->size);
    }
    if (b->fb_id != 0u) {
        drmModeRmFB(fd, b->fb_id);
    }
    if (b->handle != 0u) {
        struct drm_mode_destroy_dumb dreq;
        memset(&dreq, 0, sizeof(dreq));
        dreq.handle = b->handle;
        drmIoctl(fd, DRM_IOCTL_MODE_DESTROY_DUMB, &dreq);
    }
    memset(b, 0, sizeof(*b));
}

static int create_dumb_buf(int fd, uint32_t width, uint32_t height, DumbBuf *b) {
    memset(b, 0, sizeof(*b));
    struct drm_mode_create_dumb creq;
    memset(&creq, 0, sizeof(creq));
    creq.width = width;
    creq.height = height;
    creq.bpp = 32;
    int ioc_rc = drmIoctl(fd, DRM_IOCTL_MODE_CREATE_DUMB, &creq);
    if (ioc_rc < 0) {
        return drm_neg_err(ioc_rc, errno);
    }
    uint32_t fb_id = 0;
    if (drmModeAddFB(fd, width, height, 24, 32, creq.pitch, creq.handle, &fb_id) != 0) {
        int err = errno ? errno : EIO;
        struct drm_mode_destroy_dumb dreq;
        memset(&dreq, 0, sizeof(dreq));
        dreq.handle = creq.handle;
        drmIoctl(fd, DRM_IOCTL_MODE_DESTROY_DUMB, &dreq);
        return -err;
    }
    struct drm_mode_map_dumb mreq;
    memset(&mreq, 0, sizeof(mreq));
    mreq.handle = creq.handle;
    if (drmIoctl(fd, DRM_IOCTL_MODE_MAP_DUMB, &mreq) < 0) {
        int err = errno ? errno : EIO;
        drmModeRmFB(fd, fb_id);
        struct drm_mode_destroy_dumb dreq;
        memset(&dreq, 0, sizeof(dreq));
        dreq.handle = creq.handle;
        drmIoctl(fd, DRM_IOCTL_MODE_DESTROY_DUMB, &dreq);
        return -err;
    }
    void *map = mmap(NULL, (size_t)creq.size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, (off_t)mreq.offset);
    if (map == MAP_FAILED) {
        int err = errno ? errno : ENOMEM;
        drmModeRmFB(fd, fb_id);
        struct drm_mode_destroy_dumb dreq;
        memset(&dreq, 0, sizeof(dreq));
        dreq.handle = creq.handle;
        drmIoctl(fd, DRM_IOCTL_MODE_DESTROY_DUMB, &dreq);
        return -err;
    }
    b->handle = creq.handle;
    b->fb_id = fb_id;
    b->pitch = creq.pitch;
    b->size = creq.size;
    b->map = (uint8_t *)map;
    return 0;
}

int32_t vein_drm_present_dumb_region(
    uint64_t drm_id,
    uint32_t connector_id,
    uint32_t crtc_id,
    uint32_t mode_index,
    const uint8_t *bgra,
    uint32_t fb_width,
    uint32_t fb_height,
    uint32_t fb_stride,
    uint32_t src_x,
    uint32_t src_y,
    uint32_t out_w,
    uint32_t out_h
) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || !bgra || fb_width == 0u || fb_height == 0u || out_w == 0 || out_h == 0 ||
        (uint64_t)fb_stride < (uint64_t)fb_width * 4u) {
        return -EINVAL;
    }

    DumbOutSlot *slot = NULL;
    int claimed_new_slot = 0;
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->dumb_outs[i].in_use && ctx->dumb_outs[i].connector_id == connector_id && ctx->dumb_outs[i].crtc_id == crtc_id) {
            slot = &ctx->dumb_outs[i];
            break;
        }
    }
    if (!slot) {
        for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
            if (!ctx->dumb_outs[i].in_use) {
                slot = &ctx->dumb_outs[i];
                memset(slot, 0, sizeof(*slot));
                slot->in_use = 1u;
                slot->connector_id = connector_id;
                slot->crtc_id = crtc_id;
                claimed_new_slot = 1;
                break;
            }
        }
    }
    if (!slot) return -ENOSPC;

    if (slot->bufs[0].fb_id == 0u || slot->width != out_w || slot->height != out_h) {
        destroy_dumb_buf(ctx->fd, &slot->bufs[0]);
        destroy_dumb_buf(ctx->fd, &slot->bufs[1]);
        int rc0 = create_dumb_buf(ctx->fd, out_w, out_h, &slot->bufs[0]);
        if (rc0 != 0) {
            if (claimed_new_slot) slot->in_use = 0u;
            return rc0;
        }
        int rc1 = create_dumb_buf(ctx->fd, out_w, out_h, &slot->bufs[1]);
        if (rc1 != 0) {
            destroy_dumb_buf(ctx->fd, &slot->bufs[0]);
            slot->width = 0u;
            slot->height = 0u;
            slot->modeset_done = 0u;
            slot->cur_buf = 0u;
            if (claimed_new_slot) slot->in_use = 0u;
            return rc1;
        }
        slot->width = out_w;
        slot->height = out_h;
        slot->modeset_done = 0u;
        slot->cur_buf = 0u;
    }

    uint32_t next = slot->cur_buf ^ 1u;
    DumbBuf *dst = &slot->bufs[next];
    uint32_t copy_w = out_w;
    if ((uint64_t)src_x >= (uint64_t)fb_width) {
        copy_w = 0u;
    } else if ((uint64_t)src_x + (uint64_t)copy_w > (uint64_t)fb_width) {
        copy_w = fb_width - src_x;
    }
    size_t copy_bytes = (size_t)copy_w * 4u;
    for (uint32_t y = 0; y < out_h; y++) {
        uint8_t *dst_row = dst->map + (size_t)y * dst->pitch;
        if (copy_bytes > 0 && (uint64_t)src_y + (uint64_t)y < (uint64_t)fb_height) {
            const uint8_t *src_row = bgra + (size_t)((uint64_t)src_y + (uint64_t)y) * fb_stride + (size_t)src_x * 4u;
            memcpy(dst_row, src_row, copy_bytes);
            if (copy_bytes < dst->pitch) {
                memset(dst_row + copy_bytes, 0, dst->pitch - copy_bytes);
            }
        } else {
            memset(dst_row, 0, dst->pitch);
        }
    }

    if (!slot->modeset_done) {
        drmModeConnector *conn = drmModeGetConnector(ctx->fd, connector_id);
        if (!conn || conn->count_modes <= 0) {
            if (conn) drmModeFreeConnector(conn);
            return -ENODEV;
        }
        uint32_t mi = mode_index < (uint32_t)conn->count_modes ? mode_index : 0u;
        uint32_t cid = connector_id;
        int rc = drmModeSetCrtc(ctx->fd, crtc_id, dst->fb_id, 0, 0, &cid, 1, &conn->modes[mi]);
        int err = errno;
        drmModeFreeConnector(conn);
        if (rc != 0) {
            return -(err ? err : EIO);
        }
        slot->modeset_done = 1u;
        slot->cur_buf = next;
        return 0;
    }

    int frc = drmModePageFlip(ctx->fd, crtc_id, dst->fb_id, 0, NULL);
    if (frc == 0) {
        slot->cur_buf = next;
        return 0;
    }
    if (errno == EBUSY) {
        return 1;
    }
    /* Fallback to SetCrtc on drivers that reject async PageFlip without event */
    drmModeConnector *conn = drmModeGetConnector(ctx->fd, connector_id);
    if (!conn || conn->count_modes <= 0) {
        if (conn) drmModeFreeConnector(conn);
        return -ENODEV;
    }
    uint32_t mi = mode_index < (uint32_t)conn->count_modes ? mode_index : 0u;
    uint32_t cid = connector_id;
    int src = drmModeSetCrtc(ctx->fd, crtc_id, dst->fb_id, 0, 0, &cid, 1, &conn->modes[mi]);
    int serr = errno;
    drmModeFreeConnector(conn);
    if (src != 0) {
        return drm_neg_err(src, serr);
    }
    slot->cur_buf = next;
    return 0;
}

int32_t vein_drm_present_dumb(
    uint64_t drm_id,
    uint32_t connector_id,
    uint32_t crtc_id,
    uint32_t mode_index,
    const uint8_t *bgra,
    uint32_t width,
    uint32_t height,
    uint32_t stride
) {
    return vein_drm_present_dumb_region(
        drm_id, connector_id, crtc_id, mode_index,
        bgra, width, height, stride,
        0u, 0u, width, height
    );
}

static void destroy_cursor_buf(int fd, CursorBuf *cb) {
    if (!cb) return;
    if (cb->map && cb->map != MAP_FAILED) {
        munmap(cb->map, (size_t)cb->size);
    }
    if (cb->handle != 0u) {
        struct drm_mode_destroy_dumb dreq;
        memset(&dreq, 0, sizeof(dreq));
        dreq.handle = cb->handle;
        drmIoctl(fd, DRM_IOCTL_MODE_DESTROY_DUMB, &dreq);
    }
    memset(cb, 0, sizeof(*cb));
}

static void draw_default_cursor_pixels(CursorBuf *cb) {
    memset(cb->map, 0, (size_t)cb->size);
    /* Crisp 16x16 white pointer with black 1px border (ARGB8888 little-endian B,G,R,A) */
    for (int y = 0; y < 16 && (uint32_t)y < cb->h; y++) {
        for (int x = 0; x < (16 - y) && (uint32_t)x < cb->w; x++) {
            int border = (x == 0 || y == 0 || x == (15 - y));
            uint8_t col = border ? 0x00u : 0xffu;
            uint8_t *p = cb->map + (size_t)y * cb->pitch + (size_t)x * 4u;
            p[0] = col; p[1] = col; p[2] = col; p[3] = 0xffu;
        }
    }
}

static void cursor_crtc_mark_set(VeinDrmCtx *ctx, uint32_t crtc_id) {
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->cursor_crtc_set[i] == crtc_id) return;
    }
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->cursor_crtc_set[i] == 0u) {
            ctx->cursor_crtc_set[i] = crtc_id;
            return;
        }
    }
}

static void cursor_crtc_clear(VeinDrmCtx *ctx, uint32_t crtc_id) {
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->cursor_crtc_set[i] == crtc_id) {
            ctx->cursor_crtc_set[i] = 0u;
        }
    }
}

static int cursor_crtc_is_set(const VeinDrmCtx *ctx, uint32_t crtc_id) {
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->cursor_crtc_set[i] == crtc_id) return 1;
    }
    return 0;
}

static CursorBuf *ensure_crtc_cursor(VeinDrmCtx *ctx, uint32_t crtc_id, int *out_created) {
    if (out_created) *out_created = 0;
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->cursor_bufs[i].crtc_id == crtc_id && ctx->cursor_bufs[i].handle != 0u) {
            return &ctx->cursor_bufs[i];
        }
    }
    CursorBuf *cb = NULL;
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->cursor_bufs[i].crtc_id == 0u) {
            cb = &ctx->cursor_bufs[i];
            break;
        }
    }
    if (!cb) return NULL;

    uint64_t cap_w = 64, cap_h = 64;
    if (drmGetCap(ctx->fd, DRM_CAP_CURSOR_WIDTH, &cap_w) != 0 || cap_w == 0 || cap_w > 512) cap_w = 64;
    if (drmGetCap(ctx->fd, DRM_CAP_CURSOR_HEIGHT, &cap_h) != 0 || cap_h == 0 || cap_h > 512) cap_h = 64;
    uint32_t cw = (uint32_t)cap_w;
    uint32_t ch = (uint32_t)cap_h;

    struct drm_mode_create_dumb creq;
    memset(&creq, 0, sizeof(creq));
    creq.width = cw;
    creq.height = ch;
    creq.bpp = 32;
    if (drmIoctl(ctx->fd, DRM_IOCTL_MODE_CREATE_DUMB, &creq) < 0) {
        return NULL;
    }
    struct drm_mode_map_dumb mreq;
    memset(&mreq, 0, sizeof(mreq));
    mreq.handle = creq.handle;
    if (drmIoctl(ctx->fd, DRM_IOCTL_MODE_MAP_DUMB, &mreq) < 0) {
        struct drm_mode_destroy_dumb dreq;
        memset(&dreq, 0, sizeof(dreq));
        dreq.handle = creq.handle;
        drmIoctl(ctx->fd, DRM_IOCTL_MODE_DESTROY_DUMB, &dreq);
        return NULL;
    }
    uint8_t *map = (uint8_t *)mmap(NULL, (size_t)creq.size, PROT_READ | PROT_WRITE, MAP_SHARED, ctx->fd, (off_t)mreq.offset);
    if (map == MAP_FAILED) {
        struct drm_mode_destroy_dumb dreq;
        memset(&dreq, 0, sizeof(dreq));
        dreq.handle = creq.handle;
        drmIoctl(ctx->fd, DRM_IOCTL_MODE_DESTROY_DUMB, &dreq);
        return NULL;
    }

    cb->crtc_id = crtc_id;
    cb->handle = creq.handle;
    cb->w = cw;
    cb->h = ch;
    cb->pitch = creq.pitch;
    cb->hot_x = 0;
    cb->hot_y = 0;
    cb->size = creq.size;
    cb->map = map;
    if (out_created) *out_created = 1;
    return cb;
}

static int32_t cursor_pos_minus_hot(int32_t pos, int32_t hot) {
    int64_t d = (int64_t)pos - (int64_t)hot;
    if (d < (int64_t)INT32_MIN) return INT32_MIN;
    if (d > (int64_t)INT32_MAX) return INT32_MAX;
    return (int32_t)d;
}

static uint64_t cursor_image_signature(
    const uint8_t *bgra,
    uint32_t width,
    uint32_t height,
    uint32_t max_w,
    uint32_t max_h,
    int32_t hot_x,
    int32_t hot_y
) {
    uint64_t h = 14695981039346656037ULL;
    const uint64_t prime = 1099511628211ULL;
    if (!bgra || width == 0u || height == 0u) {
        h ^= 1ULL; h *= prime;
        return h;
    }
    uint32_t cw = width < max_w ? width : max_w;
    uint32_t ch = height < max_h ? height : max_h;
    uint64_t meta[4] = { (uint64_t)cw, (uint64_t)ch, (uint64_t)(uint32_t)hot_x, (uint64_t)(uint32_t)hot_y };
    for (int i = 0; i < 4; i++) {
        h ^= meta[i];
        h *= prime;
    }
    size_t copy_bytes = (size_t)cw * 4u;
    size_t src_stride = (size_t)width * 4u;
    for (uint32_t y = 0; y < ch; y++) {
        const uint8_t *row = bgra + (size_t)y * src_stride;
        for (size_t x = 0; x < copy_bytes; x++) {
            h ^= (uint64_t)row[x];
            h *= prime;
        }
    }
    return h;
}

int32_t vein_drm_set_cursor_image(
    uint64_t drm_id,
    uint32_t crtc_id,
    const uint8_t *bgra,
    uint32_t width,
    uint32_t height,
    int32_t hot_x,
    int32_t hot_y
) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || crtc_id == 0u) return -EINVAL;
    if (bgra && width != 0u && height != 0u && (size_t)width > SIZE_MAX / 4u) return -EINVAL;
    CursorBuf *cb = ensure_crtc_cursor(ctx, crtc_id, NULL);
    if (!cb) return -ENODEV;

    uint64_t sig = cursor_image_signature(bgra, width, height, cb->w, cb->h, hot_x, hot_y);
    if (cb->has_image && cb->image_sig == sig) {
        return 0;
    }

    memset(cb->map, 0, (size_t)cb->size);
    if (!bgra || width == 0u || height == 0u) {
        draw_default_cursor_pixels(cb);
        cb->hot_x = 0;
        cb->hot_y = 0;
    } else {
        uint32_t cw = width < cb->w ? width : cb->w;
        uint32_t ch = height < cb->h ? height : cb->h;
        if ((size_t)cw > SIZE_MAX / 4u || (size_t)width > SIZE_MAX / 4u) return -EINVAL;
        size_t copy_bytes = (size_t)cw * 4u;
        size_t src_stride = (size_t)width * 4u;
        for (uint32_t y = 0; y < ch; y++) {
            uint8_t *dst_row = cb->map + (size_t)y * cb->pitch;
            const uint8_t *src_row = bgra + (size_t)y * src_stride;
            memcpy(dst_row, src_row, copy_bytes);
        }
        cb->hot_x = hot_x;
        cb->hot_y = hot_y;
    }
    cb->has_image = 1u;
    cb->image_sig = sig;

    // Only push drmModeSetCursor2 immediately if the cursor is currently visible on this CRTC;
    // otherwise keep the updated BO ready for the next vein_drm_move_cursor(..., visible=1) call
    // so inactive monitors never show a frozen ghost cursor.
    if (!cursor_crtc_is_set(ctx, crtc_id)) {
        return 0;
    }
    int rc = drmModeSetCursor2(ctx->fd, crtc_id, cb->handle, cb->w, cb->h, cb->hot_x, cb->hot_y);
    if (rc != 0) {
        rc = drmModeSetCursor(ctx->fd, crtc_id, cb->handle, cb->w, cb->h);
    }
    if (rc != 0) {
        cursor_crtc_clear(ctx, crtc_id);
        cb->vis_state = 0u;
        return -(errno ? errno : EIO);
    }
    cursor_crtc_mark_set(ctx, crtc_id);
    cb->vis_state = 1u;
    if (cb->has_pos) {
        (void)drmModeMoveCursor(ctx->fd, crtc_id,
            cursor_pos_minus_hot(cb->last_x, cb->hot_x),
            cursor_pos_minus_hot(cb->last_y, cb->hot_y));
    }
    return 0;
}

int32_t vein_drm_move_cursor(uint64_t drm_id, uint32_t crtc_id, int32_t x, int32_t y, int32_t visible) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || crtc_id == 0u) return -EINVAL;
    int created = 0;
    CursorBuf *cb = ensure_crtc_cursor(ctx, crtc_id, &created);
    if (!cb) return -ENODEV;
    if (created) {
        draw_default_cursor_pixels(cb);
        cb->has_image = 1u;
        cb->image_sig = cursor_image_signature(NULL, 0u, 0u, cb->w, cb->h, 0, 0);
    }
    if (!visible) {
        // Avoid calling drmModeSetCursor(0) on every mouse move for inactive monitors:
        // on atomic KMS drivers (amdgpu), disabling the cursor plane is a synchronous
        // commit that stalls until the inactive monitor's vblank (throttling cursor Hz).
        if (cb->vis_state == 2u && !cursor_crtc_is_set(ctx, crtc_id)) {
            return 0;
        }
        cursor_crtc_clear(ctx, crtc_id);
        int crc = drmModeSetCursor(ctx->fd, crtc_id, 0u, 0u, 0u);
        if (crc == 0) {
            cb->vis_state = 2u;
            return 0;
        }
        cb->vis_state = 0u;
        return drm_neg_err(crc, errno);
    }
    if (cb->vis_state == 1u && cursor_crtc_is_set(ctx, crtc_id)
        && cb->has_pos && cb->last_x == x && cb->last_y == y) {
        return 0;
    }
    cb->last_x = x;
    cb->last_y = y;
    cb->has_pos = 1;
    int32_t mx = cursor_pos_minus_hot(x, cb->hot_x);
    int32_t my = cursor_pos_minus_hot(y, cb->hot_y);
    if (!cursor_crtc_is_set(ctx, crtc_id) || cb->vis_state != 1u) {
        int rc = drmModeSetCursor2(ctx->fd, crtc_id, cb->handle, cb->w, cb->h, cb->hot_x, cb->hot_y);
        if (rc != 0) {
            rc = drmModeSetCursor(ctx->fd, crtc_id, cb->handle, cb->w, cb->h);
        }
        if (rc != 0) {
            cb->vis_state = 0u;
            return -(errno ? errno : EIO);
        }
        cursor_crtc_mark_set(ctx, crtc_id);
        cb->vis_state = 1u;
    }
    if (drmModeMoveCursor(ctx->fd, crtc_id, mx, my) != 0) {
        int rc = drmModeSetCursor2(ctx->fd, crtc_id, cb->handle, cb->w, cb->h, cb->hot_x, cb->hot_y);
        if (rc != 0) {
            rc = drmModeSetCursor(ctx->fd, crtc_id, cb->handle, cb->w, cb->h);
        }
        if (rc != 0) {
            cursor_crtc_clear(ctx, crtc_id);
            cb->vis_state = 0u;
            return -(errno ? errno : EIO);
        }
        cursor_crtc_mark_set(ctx, crtc_id);
        cb->vis_state = 1u;
        if (drmModeMoveCursor(ctx->fd, crtc_id, mx, my) != 0) {
            cb->vis_state = 0u;
            return -(errno ? errno : EIO);
        }
    }
    cb->vis_state = 1u;
    return 0;
}

int32_t vein_drm_get_gamma_size(uint64_t drm_id, uint32_t crtc_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || crtc_id == 0u) return -EINVAL;
    drmModeCrtc *c = drmModeGetCrtc(ctx->fd, crtc_id);
    if (!c) return -(errno ? errno : ENOENT);
    int32_t gs = (int32_t)c->gamma_size;
    drmModeFreeCrtc(c);
    return gs;
}

uint64_t vein_drm_device_rdev(uint64_t drm_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0) return 0u;
    struct stat st;
    if (fstat(ctx->fd, &st) != 0) return 0u;
    return (uint64_t)st.st_rdev;
}

static int gem_handle_in_use(const VeinDrmCtx *ctx, uint32_t gem_handle) {
    if (gem_handle == 0u) return 0;
    for (uint32_t i = 0; i < VEIN_MAX_DMABUF_FBS; i++) {
        if (ctx->dmabuf_fbs[i].fb_id != 0u) {
            for (uint32_t p = 0; p < 4u; p++) {
                if (ctx->dmabuf_fbs[i].gem_handles[p] == gem_handle) return 1;
            }
        }
    }
    return 0;
}

uint32_t vein_drm_add_fb_from_dmabuf_planes(
    uint64_t drm_id,
    uint32_t width,
    uint32_t height,
    uint32_t fourcc,
    uint32_t plane_count,
    const uint32_t *strides,
    const uint32_t *offsets,
    const uint64_t *modifiers,
    const int32_t *fds
) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || width == 0u || height == 0u || plane_count == 0u || plane_count > 4u || !strides || !offsets || !modifiers || !fds) return 0u;

    uint32_t slot = VEIN_MAX_DMABUF_FBS;
    for (uint32_t i = 0; i < VEIN_MAX_DMABUF_FBS; i++) {
        if (ctx->dmabuf_fbs[i].fb_id == 0u) {
            slot = i;
            break;
        }
    }
    if (slot == VEIN_MAX_DMABUF_FBS) return 0u;

    uint32_t handles[4] = { 0u, 0u, 0u, 0u };
    uint32_t pitches[4] = { 0u, 0u, 0u, 0u };
    uint32_t offs[4] = { 0u, 0u, 0u, 0u };
    uint64_t mods[4] = { 0u, 0u, 0u, 0u };
    int has_mod = 0;

    uint64_t first_mod = 0u;
    for (uint32_t p = 0; p < plane_count; p++) {
        if (strides[p] == 0u) goto fail_close;
        if (fds[p] < 0) goto fail_close;
        if (drmPrimeFDToHandle(ctx->fd, fds[p], &handles[p]) != 0 || handles[p] == 0u) {
            goto fail_close;
        }
        pitches[p] = strides[p];
        offs[p] = offsets[p];
        mods[p] = modifiers[p];
        if (mods[p] != 0u && mods[p] != DRM_FORMAT_MOD_INVALID) {
            has_mod = 1;
        }
        if (p == 0u) first_mod = mods[p];
    }

    if (has_mod) {
        for (uint32_t p = 0; p < plane_count; p++) {
            if (mods[p] == DRM_FORMAT_MOD_INVALID || mods[p] != first_mod) goto fail_close;
        }
    }

    uint32_t fb_id = 0u;
    int rc = -1;
    if (has_mod) {
        rc = drmModeAddFB2WithModifiers(
            ctx->fd, width, height, fourcc,
            handles, pitches, offs, mods,
            &fb_id, DRM_MODE_FB_MODIFIERS
        );
        if (rc != 0 && mods[0] == DRM_FORMAT_MOD_LINEAR && (errno == EOPNOTSUPP || errno == ENOSYS)) {
            rc = drmModeAddFB2(
                ctx->fd, width, height, fourcc,
                handles, pitches, offs,
                &fb_id, 0u
            );
        }
    } else {
        rc = drmModeAddFB2(
            ctx->fd, width, height, fourcc,
            handles, pitches, offs,
            &fb_id, 0u
        );
    }
    if (rc != 0 || fb_id == 0u) {
        goto fail_close;
    }

    ctx->dmabuf_fbs[slot].fb_id = fb_id;
    for (uint32_t p = 0; p < 4u; p++) {
        ctx->dmabuf_fbs[slot].gem_handles[p] = handles[p];
    }
    return fb_id;

fail_close:
    for (uint32_t p = 0; p < 4u; p++) {
        uint32_t h = handles[p];
        if (h == 0u) continue;
        int dup_earlier = 0;
        for (uint32_t q = 0; q < p; q++) {
            if (handles[q] == h) { dup_earlier = 1; break; }
        }
        if (!dup_earlier && !gem_handle_in_use(ctx, h)) {
            struct drm_gem_close cl;
            memset(&cl, 0, sizeof(cl));
            cl.handle = h;
            drmIoctl(ctx->fd, DRM_IOCTL_GEM_CLOSE, &cl);
        }
    }
    return 0u;
}

uint32_t vein_drm_add_fb_from_dmabuf(
    uint64_t drm_id,
    uint32_t width,
    uint32_t height,
    uint32_t fourcc,
    uint32_t stride,
    uint32_t offset,
    uint64_t modifier,
    int32_t dmabuf_fd
) {
    return vein_drm_add_fb_from_dmabuf_planes(
        drm_id, width, height, fourcc, 1u,
        &stride, &offset, &modifier, &dmabuf_fd
    );
}

void vein_drm_rm_fb(uint64_t drm_id, uint32_t fb_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || fb_id == 0u) return;

    drmModeRmFB(ctx->fd, fb_id);

    uint32_t saved[4] = { 0u, 0u, 0u, 0u };
    for (uint32_t i = 0; i < VEIN_MAX_DMABUF_FBS; i++) {
        if (ctx->dmabuf_fbs[i].fb_id == fb_id) {
            for (uint32_t p = 0; p < 4u; p++) {
                saved[p] = ctx->dmabuf_fbs[i].gem_handles[p];
                ctx->dmabuf_fbs[i].gem_handles[p] = 0u;
            }
            ctx->dmabuf_fbs[i].fb_id = 0u;
            break;
        }
    }
    for (uint32_t p = 0; p < 4u; p++) {
        uint32_t h = saved[p];
        if (h == 0u) continue;
        int dup_earlier = 0;
        for (uint32_t q = 0; q < p; q++) {
            if (saved[q] == h) { dup_earlier = 1; break; }
        }
        if (!dup_earlier && !gem_handle_in_use(ctx, h)) {
            struct drm_gem_close cl;
            memset(&cl, 0, sizeof(cl));
            cl.handle = h;
            drmIoctl(ctx->fd, DRM_IOCTL_GEM_CLOSE, &cl);
        }
    }
}

static int ensure_primary_plane(VeinDrmCtx *ctx, FbOutSlot *slot) {
    if (slot->primary_plane_id != 0u && slot->prop_fb_id != 0u) return 0;
    if (!ctx || !ctx->atomic_ok) return -1;
    drmModeRes *res = drmModeGetResources(ctx->fd);
    if (!res) return -1;
    int crtc_idx = -1;
    for (int i = 0; i < res->count_crtcs; i++) {
        if (res->crtcs[i] == slot->crtc_id) { crtc_idx = i; break; }
    }
    drmModeFreeResources(res);
    if (crtc_idx < 0 || crtc_idx >= 32) return -1;
    uint32_t crtc_bit = 1u << (uint32_t)crtc_idx;
    drmModePlaneRes *pres = drmModeGetPlaneResources(ctx->fd);
    if (!pres) return -1;
    uint32_t found_plane = 0u;
    for (uint32_t i = 0; i < pres->count_planes; i++) {
        drmModePlane *p = drmModeGetPlane(ctx->fd, pres->planes[i]);
        if (!p) continue;
        uint64_t ptype = get_prop_val(ctx->fd, p->plane_id, DRM_MODE_OBJECT_PLANE, "type");
        if (ptype == DRM_PLANE_TYPE_PRIMARY && (p->possible_crtcs & crtc_bit)) {
            if (p->crtc_id == slot->crtc_id || found_plane == 0u) {
                found_plane = p->plane_id;
                if (p->crtc_id == slot->crtc_id) {
                    drmModeFreePlane(p);
                    break;
                }
            }
        }
        drmModeFreePlane(p);
    }
    drmModeFreePlaneResources(pres);
    if (found_plane == 0u) return -1;
    uint32_t p_fb = find_prop_id(ctx->fd, found_plane, DRM_MODE_OBJECT_PLANE, "FB_ID");
    if (p_fb == 0u) return -1;
    slot->primary_plane_id = found_plane;
    slot->prop_fb_id = p_fb;
    return 0;
}

static int atomic_flip_fb_ex(VeinDrmCtx *ctx, FbOutSlot *slot, uint32_t fb_id, int32_t allow_tearing) {
    if (ensure_primary_plane(ctx, slot) != 0) return -ENOTSUP;
    drmModeAtomicReq *req = drmModeAtomicAlloc();
    if (!req) return -ENOMEM;
    drmModeAtomicAddProperty(req, slot->primary_plane_id, slot->prop_fb_id, fb_id);
    uint32_t flags = DRM_MODE_ATOMIC_NONBLOCK | DRM_MODE_PAGE_FLIP_EVENT;
    if (allow_tearing) flags |= DRM_MODE_PAGE_FLIP_ASYNC;
    int rc = drmModeAtomicCommit(
        ctx->fd, req,
        flags,
        (void *)(uintptr_t)slot->crtc_id
    );
    int err = errno;
    drmModeAtomicFree(req);
    if (rc == 0) {
        slot->flip_pending = 1u;
        return 0;
    }
    if (err == EBUSY) return 1;
    return -(err ? err : EINVAL);
}

static int atomic_flip_fb(VeinDrmCtx *ctx, FbOutSlot *slot, uint32_t fb_id) {
    return atomic_flip_fb_ex(ctx, slot, fb_id, 0);
}

int32_t vein_drm_present_fb(
    uint64_t drm_id,
    uint32_t connector_id,
    uint32_t crtc_id,
    uint32_t mode_index,
    uint32_t fb_id
) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || connector_id == 0u || crtc_id == 0u) {
        return -EINVAL;
    }

    FbOutSlot *slot = NULL;
    int claimed_new = 0;
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->fb_outs[i].in_use && ctx->fb_outs[i].crtc_id == crtc_id) {
            slot = &ctx->fb_outs[i];
            break;
        }
    }
    // Query-only mode (fb_id == 0): return 1 if flip still in flight, 0 if ready.
    // Do NOT drain the DRM fd here; poll_drm_flips owns draining so flip events
    // always wake epoll and run frame-callback / wp_fifo_v1 barrier release.
    if (fb_id == 0u) {
        return (slot && slot->flip_pending) ? 1 : 0;
    }
    if (!slot) {
        for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
            if (!ctx->fb_outs[i].in_use) {
                slot = &ctx->fb_outs[i];
                memset(slot, 0, sizeof(*slot));
                slot->in_use = 1u;
                slot->crtc_id = crtc_id;
                claimed_new = 1;
                break;
            }
        }
    }
    if (!slot) return -ENOSPC;

    int need_modeset = (!slot->modeset_done || slot->connector_id != connector_id || slot->mode_index != mode_index);
    if (!need_modeset) {
        // Never overwrite an active front buffer while a vblank page-flip is still in flight;
        // let poll_drm_flips drain the DRM fd via epoll so callbacks/barriers never strand.
        if (slot->flip_pending) {
            return 1;
        }
        int frc = drmModePageFlip(ctx->fd, crtc_id, fb_id, DRM_MODE_PAGE_FLIP_EVENT, (void *)(uintptr_t)crtc_id);
        if (frc == 0) {
            slot->flip_pending = 1u;
            return 0;
        }
        if (errno == EBUSY) return 1;
        if (ctx->atomic_ok) {
            int arc = atomic_flip_fb(ctx, slot, fb_id);
            if (arc == 0 || arc == 1) return arc;
        }
    }

    // Drain any in-flight page flip on this slot before modesetting so ALLOW_MODESET
    // does not race a pending flip at high refresh rates.
    if (slot->flip_pending) {
        for (int tries = 0; tries < 5 && slot->flip_pending; tries++) {
            struct pollfd pfd;
            pfd.fd = ctx->fd;
            pfd.events = POLLIN;
            pfd.revents = 0;
            if (poll(&pfd, 1, 12) > 0 && (pfd.revents & POLLIN)) {
                vein_drm_handle_events(drm_id);
            }
        }
    }

    uint32_t dpms_prop = find_prop_id(ctx->fd, connector_id, DRM_MODE_OBJECT_CONNECTOR, "DPMS");
    if (dpms_prop != 0u) {
        (void)drmModeConnectorSetProperty(ctx->fd, connector_id, dpms_prop, DRM_MODE_DPMS_ON);
    }
    drmModeConnector *conn = drmModeGetConnector(ctx->fd, connector_id);
    if (!conn || conn->count_modes <= 0) {
        if (conn) drmModeFreeConnector(conn);
        if (claimed_new) slot->in_use = 0u;
        return -ENODEV;
    }
    uint32_t mi = mode_index < (uint32_t)conn->count_modes ? mode_index : 0u;
    drmModeModeInfo mode = conn->modes[mi];
    drmModeFreeConnector(conn);

    // Prefer full atomic modeset when atomic KMS is enabled (cleanly restores ACTIVE=1
    // and primary plane FB/SRC/CRTC geometry after DPMS off on amdgpu).
    if (ctx->atomic_ok && ensure_primary_plane(ctx, slot) == 0) {
        uint32_t mode_blob = 0u;
        if (drmModeCreatePropertyBlob(ctx->fd, &mode, sizeof(mode), &mode_blob) == 0 && mode_blob != 0u) {
            drmModeAtomicReq *req = drmModeAtomicAlloc();
            if (req) {
                uint32_t p_conn_crtc = find_prop_id(ctx->fd, connector_id, DRM_MODE_OBJECT_CONNECTOR, "CRTC_ID");
                uint32_t p_crtc_active = find_prop_id(ctx->fd, crtc_id, DRM_MODE_OBJECT_CRTC, "ACTIVE");
                uint32_t p_crtc_mode = find_prop_id(ctx->fd, crtc_id, DRM_MODE_OBJECT_CRTC, "MODE_ID");
                uint32_t p_pcrtc = find_prop_id(ctx->fd, slot->primary_plane_id, DRM_MODE_OBJECT_PLANE, "CRTC_ID");
                uint32_t p_sx = find_prop_id(ctx->fd, slot->primary_plane_id, DRM_MODE_OBJECT_PLANE, "SRC_X");
                uint32_t p_sy = find_prop_id(ctx->fd, slot->primary_plane_id, DRM_MODE_OBJECT_PLANE, "SRC_Y");
                uint32_t p_sw = find_prop_id(ctx->fd, slot->primary_plane_id, DRM_MODE_OBJECT_PLANE, "SRC_W");
                uint32_t p_sh = find_prop_id(ctx->fd, slot->primary_plane_id, DRM_MODE_OBJECT_PLANE, "SRC_H");
                uint32_t p_cx = find_prop_id(ctx->fd, slot->primary_plane_id, DRM_MODE_OBJECT_PLANE, "CRTC_X");
                uint32_t p_cy = find_prop_id(ctx->fd, slot->primary_plane_id, DRM_MODE_OBJECT_PLANE, "CRTC_Y");
                uint32_t p_cw = find_prop_id(ctx->fd, slot->primary_plane_id, DRM_MODE_OBJECT_PLANE, "CRTC_W");
                uint32_t p_ch = find_prop_id(ctx->fd, slot->primary_plane_id, DRM_MODE_OBJECT_PLANE, "CRTC_H");

                if (p_conn_crtc) drmModeAtomicAddProperty(req, connector_id, p_conn_crtc, crtc_id);
                if (p_crtc_active) drmModeAtomicAddProperty(req, crtc_id, p_crtc_active, 1u);
                if (p_crtc_mode) drmModeAtomicAddProperty(req, crtc_id, p_crtc_mode, mode_blob);
                drmModeAtomicAddProperty(req, slot->primary_plane_id, slot->prop_fb_id, fb_id);
                if (p_pcrtc) drmModeAtomicAddProperty(req, slot->primary_plane_id, p_pcrtc, crtc_id);
                if (p_sx) drmModeAtomicAddProperty(req, slot->primary_plane_id, p_sx, 0u);
                if (p_sy) drmModeAtomicAddProperty(req, slot->primary_plane_id, p_sy, 0u);
                if (p_sw) drmModeAtomicAddProperty(req, slot->primary_plane_id, p_sw, ((uint64_t)mode.hdisplay) << 16);
                if (p_sh) drmModeAtomicAddProperty(req, slot->primary_plane_id, p_sh, ((uint64_t)mode.vdisplay) << 16);
                if (p_cx) drmModeAtomicAddProperty(req, slot->primary_plane_id, p_cx, 0u);
                if (p_cy) drmModeAtomicAddProperty(req, slot->primary_plane_id, p_cy, 0u);
                if (p_cw) drmModeAtomicAddProperty(req, slot->primary_plane_id, p_cw, (uint64_t)mode.hdisplay);
                if (p_ch) drmModeAtomicAddProperty(req, slot->primary_plane_id, p_ch, (uint64_t)mode.vdisplay);

                int arc = -1;
                uint32_t test_flags = DRM_MODE_ATOMIC_TEST_ONLY | DRM_MODE_ATOMIC_ALLOW_MODESET;
                if (drmModeAtomicCommit(ctx->fd, req, test_flags, NULL) == 0) {
                    arc = drmModeAtomicCommit(ctx->fd, req, DRM_MODE_ATOMIC_ALLOW_MODESET, NULL);
                }
                drmModeAtomicFree(req);
                drmModeDestroyPropertyBlob(ctx->fd, mode_blob);
                if (arc == 0) {
                    slot->connector_id = connector_id;
                    slot->mode_index = mode_index;
                    slot->modeset_done = 1u;
                    slot->flip_pending = 0u;
                    return 0;
                }
            } else {
                drmModeDestroyPropertyBlob(ctx->fd, mode_blob);
            }
        }
    }

    uint32_t cid = connector_id;
    int rc = drmModeSetCrtc(ctx->fd, crtc_id, fb_id, 0, 0, &cid, 1, &mode);
    int err = errno;
    if (rc != 0) {
        if (claimed_new) slot->in_use = 0u;
        return -(err ? err : EIO);
    }
    slot->connector_id = connector_id;
    slot->mode_index = mode_index;
    slot->modeset_done = 1u;
    slot->flip_pending = 0u;
    return 0;
}

int32_t vein_drm_has_async_page_flip(uint64_t drm_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0) return 0;
    uint64_t cap = 0u;
    if (ctx->atomic_ok) {
        if (drmGetCap(ctx->fd, DRM_CAP_ATOMIC_ASYNC_PAGE_FLIP, &cap) == 0 && cap != 0u) {
            return 1;
        }
    }
    cap = 0u;
    if (drmGetCap(ctx->fd, DRM_CAP_ASYNC_PAGE_FLIP, &cap) == 0 && cap != 0u) {
        return 1;
    }
    return 0;
}

int32_t vein_drm_try_page_flip_ex(uint64_t drm_id, uint32_t crtc_id, uint32_t fb_id, int32_t allow_tearing) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || crtc_id == 0u || fb_id == 0u) {
        return -EINVAL;
    }
    FbOutSlot *slot = NULL;
    for (uint32_t i = 0; i < VEIN_MAX_DUMB_OUTS; i++) {
        if (ctx->fb_outs[i].in_use && ctx->fb_outs[i].crtc_id == crtc_id) {
            slot = &ctx->fb_outs[i];
            break;
        }
    }
    if (!slot || !slot->modeset_done) {
        return -EINVAL;
    }
    if (slot->flip_pending) {
        return 1;
    }
    uint32_t flip_flags = DRM_MODE_PAGE_FLIP_EVENT | (allow_tearing ? DRM_MODE_PAGE_FLIP_ASYNC : 0u);
    int frc = drmModePageFlip(ctx->fd, crtc_id, fb_id, flip_flags, (void *)(uintptr_t)crtc_id);
    if (frc == 0) {
        slot->flip_pending = 1u;
        return 0;
    }
    if (errno == EBUSY) return 1;
    if (ctx->atomic_ok) {
        return atomic_flip_fb_ex(ctx, slot, fb_id, allow_tearing);
    }
    return -(errno ? errno : EINVAL);
}

int32_t vein_drm_try_page_flip(uint64_t drm_id, uint32_t crtc_id, uint32_t fb_id) {
    return vein_drm_try_page_flip_ex(drm_id, crtc_id, fb_id, 0);
}

uint64_t vein_gbm_create_device(int32_t drm_fd) {
    if (drm_fd < 0) return 0u;
    uint32_t slot = VEIN_MAX_GBM_DEVS;
    for (uint32_t i = 0; i < VEIN_MAX_GBM_DEVS; i++) {
        if (!g_gbms[i]) {
            slot = i;
            break;
        }
    }
    if (slot == VEIN_MAX_GBM_DEVS) return 0u;

    struct gbm_device *dev = gbm_create_device(drm_fd);
    if (!dev) return 0u;

    VeinGbmCtx *ctx = (VeinGbmCtx *)calloc(1, sizeof(VeinGbmCtx));
    if (!ctx) {
        gbm_device_destroy(dev);
        return 0u;
    }
    ctx->dev = dev;
    ctx->next_bo_id = 1u;
    ctx->gen = next_handle_gen(&g_gbm_gens[slot]);
    g_gbms[slot] = ctx;
    return ((uint64_t)ctx->gen << 32) | (uint64_t)(slot + 1u);
}

void vein_gbm_destroy_device(uint64_t gbm_id) {
    VeinGbmCtx *ctx = gbm_lookup(gbm_id);
    if (!ctx) return;
    uint32_t slot = (uint32_t)(gbm_id & 0xFFFFFFFFull) - 1u;
    g_gbms[slot] = NULL;
    for (uint32_t i = 0; i < VEIN_MAX_GBM_BOS; i++) {
        if (ctx->bos[i].bo) {
            gbm_bo_destroy(ctx->bos[i].bo);
            ctx->bos[i].bo = NULL;
        }
    }
    if (ctx->dev) gbm_device_destroy(ctx->dev);
    free(ctx);
}

uint64_t vein_gbm_bo_create(
    uint64_t gbm_id,
    uint32_t width,
    uint32_t height,
    uint32_t format,
    const uint64_t *modifiers,
    uint32_t modifier_count,
    uint32_t flags,
    VeinGbmExport *out_export
) {
    VeinGbmCtx *ctx = gbm_lookup(gbm_id);
    if (!ctx || !ctx->dev || !out_export || width == 0u || height == 0u) return 0u;

    uint32_t slot = VEIN_MAX_GBM_BOS;
    for (uint32_t i = 0; i < VEIN_MAX_GBM_BOS; i++) {
        if (!ctx->bos[i].bo) {
            slot = i;
            break;
        }
    }
    if (slot == VEIN_MAX_GBM_BOS) return 0u;

    struct gbm_bo *bo = NULL;
    if (modifiers && modifier_count > 0u) {
        bo = gbm_bo_create_with_modifiers2(ctx->dev, width, height, format, modifiers, modifier_count, flags);
    } else {
        bo = gbm_bo_create(ctx->dev, width, height, format, flags);
    }
    if (!bo) return 0u;

    memset(out_export, 0, sizeof(*out_export));
    for (uint32_t i = 0; i < VEIN_MAX_DMABUF_PLANES; i++) out_export->fds[i] = -1;

    int nplanes = gbm_bo_get_plane_count(bo);
    if (nplanes < 1 || nplanes > (int)VEIN_MAX_DMABUF_PLANES) {
        gbm_bo_destroy(bo);
        return 0u;
    }

    for (int i = 0; i < nplanes; i++) {
        int fd = gbm_bo_get_fd_for_plane(bo, i);
        uint32_t stride = gbm_bo_get_stride_for_plane(bo, i);
        if (fd >= 0) {
            int fflags = fcntl(fd, F_GETFD);
            if (fflags < 0 || fcntl(fd, F_SETFD, fflags | FD_CLOEXEC) != 0) {
                close(fd);
                fd = -1;
            }
        }
        if (fd < 0 || stride == 0u) {
            if (fd >= 0) close(fd);
            for (int j = 0; j < i; j++) {
                if (out_export->fds[j] >= 0) close(out_export->fds[j]);
                out_export->fds[j] = -1;
            }
            gbm_bo_destroy(bo);
            memset(out_export, 0, sizeof(*out_export));
            for (uint32_t j = 0; j < VEIN_MAX_DMABUF_PLANES; j++) out_export->fds[j] = -1;
            return 0u;
        }
        out_export->fds[i] = (int32_t)fd;
        out_export->strides[i] = stride;
        out_export->offsets[i] = gbm_bo_get_offset(bo, i);
    }

    if (ctx->next_bo_id == 0u) ctx->next_bo_id = 1u;
    uint64_t handle = ctx->next_bo_id++;
    if (ctx->next_bo_id == 0u) ctx->next_bo_id = 1u;
    ctx->bos[slot].id = handle;
    ctx->bos[slot].bo = bo;

    out_export->bo_handle = handle;
    out_export->width = gbm_bo_get_width(bo);
    out_export->height = gbm_bo_get_height(bo);
    out_export->format = gbm_bo_get_format(bo);
    out_export->modifier = gbm_bo_get_modifier(bo);
    out_export->num_planes = (uint32_t)nplanes;
    return handle;
}

void vein_gbm_bo_destroy(uint64_t gbm_id, uint64_t bo_handle) {
    VeinGbmCtx *ctx = gbm_lookup(gbm_id);
    if (!ctx || bo_handle == 0u) return;
    for (uint32_t i = 0; i < VEIN_MAX_GBM_BOS; i++) {
        if (ctx->bos[i].id == bo_handle && ctx->bos[i].bo) {
            gbm_bo_destroy(ctx->bos[i].bo);
            ctx->bos[i].bo = NULL;
            ctx->bos[i].id = 0u;
            return;
        }
    }
}

int32_t vein_drm_has_syncobj_timeline(uint64_t drm_id) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0) return 0;
    uint64_t cap = 0u;
    if (drmGetCap(ctx->fd, DRM_CAP_SYNCOBJ_TIMELINE, &cap) != 0 || cap == 0u) {
        return 0;
    }
    // Probe DRM_IOCTL_SYNCOBJ_EVENTFD so callers know export_eventfd is supported.
    uint32_t tmp_handle = 0u;
    if (drmSyncobjCreate(ctx->fd, 0u, &tmp_handle) != 0 || tmp_handle == 0u) {
        return 0;
    }
    int efd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
    if (efd < 0) {
        (void)drmSyncobjDestroy(ctx->fd, tmp_handle);
        return 0;
    }
    struct drm_syncobj_eventfd args;
    memset(&args, 0, sizeof(args));
    args.handle = tmp_handle;
    args.flags = 0u;
    args.point = 0u;
    args.fd = efd;
    int rc = drmIoctl(ctx->fd, DRM_IOCTL_SYNCOBJ_EVENTFD, &args);
    close(efd);
    (void)drmSyncobjDestroy(ctx->fd, tmp_handle);
    return rc == 0 ? 1 : 0;
}

uint32_t vein_drm_syncobj_import(uint64_t drm_id, int32_t syncobj_fd) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || syncobj_fd < 0) return 0u;
    uint32_t handle = 0u;
    if (drmSyncobjFDToHandle(ctx->fd, syncobj_fd, &handle) != 0) {
        return 0u;
    }
    return handle;
}

void vein_drm_syncobj_destroy(uint64_t drm_id, uint32_t handle) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || handle == 0u) return;
    (void)drmSyncobjDestroy(ctx->fd, handle);
}

int32_t vein_drm_syncobj_wait(uint64_t drm_id, uint32_t handle, uint64_t point, int64_t timeout_ms) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || handle == 0u) return -1;
    if (timeout_ms < 0) return -EINVAL;
    struct timespec ts;
    memset(&ts, 0, sizeof(ts));
    clock_gettime(CLOCK_MONOTONIC, &ts);
    int64_t now_ns = (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
    int64_t deadline = 0LL;
    if (timeout_ms > 0) {
        // Clamp timeout_ms before scaling to ns and saturate the addition
        // against INT64_MAX so huge timeouts mean "effectively infinite".
        int64_t max_ms = now_ns < 0 ? INT64_MAX / 1000000LL : (INT64_MAX - now_ns) / 1000000LL;
        if (timeout_ms > max_ms) {
            deadline = INT64_MAX;
        } else {
            deadline = now_ns + timeout_ms * 1000000LL;
        }
    }
    uint32_t h = handle;
    uint64_t p = point;
    int rc = drmSyncobjTimelineWait(
        ctx->fd,
        &h,
        &p,
        1u,
        deadline,
        DRM_SYNCOBJ_WAIT_FLAGS_WAIT_ALL | DRM_SYNCOBJ_WAIT_FLAGS_WAIT_FOR_SUBMIT,
        NULL
    );
    if (rc == 0) return 0;
    if (rc == -ETIME || errno == ETIME) return 1;
    return -(errno ? errno : EIO);
}

int32_t vein_drm_syncobj_wait_poll(uint64_t drm_id, uint32_t handle, uint64_t point) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || handle == 0u) return -EINVAL;
    uint32_t h = handle;
    uint64_t p = point;
    int rc = drmSyncobjTimelineWait(
        ctx->fd,
        &h,
        &p,
        1u,
        0LL,
        DRM_SYNCOBJ_WAIT_FLAGS_WAIT_ALL | DRM_SYNCOBJ_WAIT_FLAGS_WAIT_FOR_SUBMIT,
        NULL
    );
    if (rc == 0) return 1;
    if (rc == -ETIME || (rc < 0 && errno == ETIME)) return 0;
    return drm_neg_err(rc, errno);
}

int32_t vein_drm_syncobj_export_eventfd(uint64_t drm_id, uint32_t handle, uint64_t point) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || handle == 0u) return -EINVAL;
    int efd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
    if (efd < 0) return -(errno ? errno : EMFILE);
    struct drm_syncobj_eventfd args;
    memset(&args, 0, sizeof(args));
    args.handle = handle;
    args.flags = 0u;
    args.point = point;
    args.fd = efd;
    if (drmIoctl(ctx->fd, DRM_IOCTL_SYNCOBJ_EVENTFD, &args) != 0) {
        int err = errno;
        close(efd);
        return -(err ? err : ENOTSUP);
    }
    return (int32_t)efd;
}

int32_t vein_drm_syncobj_signal(uint64_t drm_id, uint32_t handle, uint64_t point) {
    VeinDrmCtx *ctx = drm_lookup(drm_id);
    if (!ctx || ctx->fd < 0 || handle == 0u) return -1;
    uint32_t h = handle;
    uint64_t p = point;
    return drmSyncobjTimelineSignal(ctx->fd, &h, &p, 1u) == 0 ? 0 : -1;
}
