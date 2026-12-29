// SPDX-License-Identifier: GPL-3.0-or-later
// PipeWire video producer, notification audio playback, and optional
// libvorbisfile Ogg Vorbis decoder shim for Artery (Blood compositor).
#define _GNU_SOURCE
#include "artery_pipewire.h"

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <pipewire/pipewire.h>
#include <spa/buffer/meta.h>
#include <spa/param/audio/format-utils.h>
#include <spa/param/video/format-utils.h>
#include <spa/pod/builder.h>

#define ARTERY_PW_MAX_DAMAGE 16u
#define ARTERY_PW_MAX_CURSOR_DIM 128u
#define ARTERY_PW_MAX_CURSOR_BYTES (ARTERY_PW_MAX_CURSOR_DIM * ARTERY_PW_MAX_CURSOR_DIM * 4u)
#define ARTERY_PW_RING_BYTES (4u * 1024u * 1024u)
#define ARTERY_PW_MAX_DMABUF_FD_SLOTS 32u

static pthread_once_t g_pw_once = PTHREAD_ONCE_INIT;

static void pw_init_once(void) {
    pw_init(NULL, NULL);
}

int32_t artery_pw_init(void) {
    pthread_once(&g_pw_once, pw_init_once);
    return 0;
}

int32_t artery_pw_probe(void) {
    artery_pw_init();
    struct pw_main_loop *loop = pw_main_loop_new(NULL);
    if (!loop) return 0;
    struct pw_context *ctx = pw_context_new(pw_main_loop_get_loop(loop), NULL, 0);
    if (!ctx) {
        pw_main_loop_destroy(loop);
        return 0;
    }
    struct pw_core *core = pw_context_connect(ctx, NULL, 0);
    int ok = (core != NULL);
    if (core) pw_core_disconnect(core);
    pw_context_destroy(ctx);
    pw_main_loop_destroy(loop);
    return ok;
}

// ---------------------------------------------------------------------------
// Video stream producer
// ---------------------------------------------------------------------------

struct ArteryPwVideo {
    struct pw_thread_loop *loop;
    struct pw_context *ctx;
    struct pw_core *core;
    struct pw_stream *stream;
    struct spa_hook listener;

    uint32_t width;
    uint32_t height;
    uint32_t fps_num;
    uint32_t fps_den;
    uint32_t allow_dmabuf;
    uint32_t node_id;
    int streaming;

    int32_t crop_x;
    int32_t crop_y;
    int32_t crop_w;
    int32_t crop_h;

    int cursor_meta_enabled;
    int cursor_enabled;
    int32_t cursor_x;
    int32_t cursor_y;
    int32_t cursor_hot_x;
    int32_t cursor_hot_y;
    int cursor_visible;
    uint32_t cursor_w;
    uint32_t cursor_h;
    uint8_t *cursor_bgra;
    size_t cursor_bgra_cap;

    // Dup'd DMA-BUF fds we own per dequeued/reused PipeWire buffer.
    // Tracked separately from spa_data.fd so we never close pool-owned fds
    // and can close our dup when a buffer is reused or on stream destroy.
    struct {
        struct pw_buffer *pbuf;
        int fd;
    } dmabuf_fds[ARTERY_PW_MAX_DMABUF_FD_SLOTS];
};

static void on_video_state_changed(
    void *userdata,
    enum pw_stream_state old_state,
    enum pw_stream_state state,
    const char *error
) {
    (void)old_state;
    (void)error;
    ArteryPwVideo *v = (ArteryPwVideo *)userdata;
    if (state == PW_STREAM_STATE_STREAMING) {
        v->streaming = 1;
        v->node_id = pw_stream_get_node_id(v->stream);
    } else if (state == PW_STREAM_STATE_PAUSED) {
        v->streaming = 0;
        uint32_t id = pw_stream_get_node_id(v->stream);
        if (id != SPA_ID_INVALID) v->node_id = id;
    } else if (state == PW_STREAM_STATE_UNCONNECTED || state == PW_STREAM_STATE_ERROR) {
        v->streaming = 0;
    }
}

static void on_video_param_changed(
    void *userdata,
    uint32_t id,
    const struct spa_pod *param
) {
    ArteryPwVideo *v = (ArteryPwVideo *)userdata;
    if (!param || id != SPA_PARAM_Format) return;

    struct spa_video_info info;
    memset(&info, 0, sizeof(info));
    if (spa_format_parse(param, &info.media_type, &info.media_subtype) < 0) return;
    if (info.media_type != SPA_MEDIA_TYPE_video || info.media_subtype != SPA_MEDIA_SUBTYPE_raw) {
        return;
    }
    if (spa_format_video_raw_parse(param, &info.info.raw) < 0) return;
    if (info.info.raw.format != SPA_VIDEO_FORMAT_BGRx &&
        info.info.raw.format != SPA_VIDEO_FORMAT_BGRA) {
        return;
    }

    uint32_t width = info.info.raw.size.width;
    uint32_t height = info.info.raw.size.height;
    uint64_t stride64 = (uint64_t)width * 4u;
    uint64_t buf_size64 = stride64 * (uint64_t)height;
    // Buffer stride/size are published as SPA_POD_Int (int32_t) below, so
    // reject zero or overflowing peer-negotiated dimensions before updating.
    if (width == 0 || height == 0 ||
        stride64 > (uint64_t)INT32_MAX || buf_size64 > (uint64_t)INT32_MAX) {
        return;
    }

    v->width = width;
    v->height = height;

    uint32_t stride = (uint32_t)stride64;
    uint32_t buf_size = (uint32_t)buf_size64;
    uint32_t data_types = (1u << SPA_DATA_MemFd) | (1u << SPA_DATA_MemPtr);
    if (v->allow_dmabuf) {
        data_types |= (1u << SPA_DATA_DmaBuf);
    }

    uint8_t buf[2048];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    const struct spa_pod *params[5];
    uint32_t n_params = 0;
    struct spa_pod *p = NULL;

    p = spa_pod_builder_add_object(
        &b,
        SPA_TYPE_OBJECT_ParamBuffers, SPA_PARAM_Buffers,
        SPA_PARAM_BUFFERS_buffers, SPA_POD_CHOICE_RANGE_Int(4, 2, 16),
        SPA_PARAM_BUFFERS_blocks, SPA_POD_Int(1),
        SPA_PARAM_BUFFERS_size, SPA_POD_Int((int32_t)buf_size),
        SPA_PARAM_BUFFERS_stride, SPA_POD_Int((int32_t)stride),
        SPA_PARAM_BUFFERS_align, SPA_POD_Int(16),
        SPA_PARAM_BUFFERS_dataType, SPA_POD_Int((int32_t)data_types)
    );
    if (!p) return;
    params[n_params++] = (const struct spa_pod *)p;

    p = spa_pod_builder_add_object(
        &b,
        SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta,
        SPA_PARAM_META_type, SPA_POD_Id(SPA_META_Header),
        SPA_PARAM_META_size, SPA_POD_Int((int32_t)sizeof(struct spa_meta_header))
    );
    if (!p) return;
    params[n_params++] = (const struct spa_pod *)p;

    p = spa_pod_builder_add_object(
        &b,
        SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta,
        SPA_PARAM_META_type, SPA_POD_Id(SPA_META_VideoCrop),
        SPA_PARAM_META_size, SPA_POD_Int((int32_t)sizeof(struct spa_meta_region))
    );
    if (!p) return;
    params[n_params++] = (const struct spa_pod *)p;

    p = spa_pod_builder_add_object(
        &b,
        SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta,
        SPA_PARAM_META_type, SPA_POD_Id(SPA_META_VideoDamage),
        SPA_PARAM_META_size,
        SPA_POD_Int((int32_t)(sizeof(struct spa_meta_region) * ARTERY_PW_MAX_DAMAGE))
    );
    if (!p) return;
    params[n_params++] = (const struct spa_pod *)p;

    if (v->cursor_meta_enabled) {
        size_t cursor_meta_size = sizeof(struct spa_meta_cursor)
            + sizeof(struct spa_meta_bitmap)
            + ARTERY_PW_MAX_CURSOR_BYTES;
        p = spa_pod_builder_add_object(
            &b,
            SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta,
            SPA_PARAM_META_type, SPA_POD_Id(SPA_META_Cursor),
            SPA_PARAM_META_size, SPA_POD_Int((int32_t)cursor_meta_size)
        );
        if (!p) return;
        params[n_params++] = (const struct spa_pod *)p;
    }
    pw_stream_update_params(v->stream, params, n_params);
}

static const struct pw_stream_events g_video_events = {
    PW_VERSION_STREAM_EVENTS,
    .state_changed = on_video_state_changed,
    .param_changed = on_video_param_changed,
};

ArteryPwVideo *artery_pw_video_create(
    const char *stream_name,
    uint32_t width,
    uint32_t height,
    uint32_t fps_num,
    uint32_t fps_den,
    uint32_t allow_dmabuf
) {
    if (width == 0 || height == 0) return NULL;
    artery_pw_init();

    ArteryPwVideo *v = (ArteryPwVideo *)calloc(1, sizeof(ArteryPwVideo));
    if (!v) return NULL;
    v->width = width;
    v->height = height;
    v->fps_num = fps_num ? fps_num : 60u;
    v->fps_den = fps_den ? fps_den : 1u;
    v->allow_dmabuf = allow_dmabuf;
    v->crop_w = (int32_t)width;
    v->crop_h = (int32_t)height;
    v->cursor_meta_enabled = 1;

    v->loop = pw_thread_loop_new("artery-pw-video", NULL);
    if (!v->loop) {
        free(v);
        return NULL;
    }
    pw_thread_loop_lock(v->loop);
    v->ctx = pw_context_new(pw_thread_loop_get_loop(v->loop), NULL, 0);
    if (!v->ctx) {
        pw_thread_loop_unlock(v->loop);
        pw_thread_loop_destroy(v->loop);
        free(v);
        return NULL;
    }
    v->core = pw_context_connect(v->ctx, NULL, 0);
    if (!v->core) {
        pw_context_destroy(v->ctx);
        pw_thread_loop_unlock(v->loop);
        pw_thread_loop_destroy(v->loop);
        free(v);
        return NULL;
    }

    const char *name = (stream_name && stream_name[0]) ? stream_name : "viewport-screencast";
    struct pw_properties *props = pw_properties_new(
        PW_KEY_MEDIA_TYPE, "Video",
        PW_KEY_MEDIA_CATEGORY, "Capture",
        PW_KEY_MEDIA_ROLE, "Screen",
        PW_KEY_APP_NAME, "viewport",
        PW_KEY_NODE_NAME, name,
        NULL
    );
    v->stream = pw_stream_new(v->core, name, props);
    if (!v->stream) {
        pw_core_disconnect(v->core);
        pw_context_destroy(v->ctx);
        pw_thread_loop_unlock(v->loop);
        pw_thread_loop_destroy(v->loop);
        free(v);
        return NULL;
    }
    pw_stream_add_listener(v->stream, &v->listener, &g_video_events, v);

    uint8_t pod_buf[1024];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(pod_buf, sizeof(pod_buf));
    const struct spa_pod *params[1];
    struct spa_rectangle def_size = SPA_RECTANGLE(width, height);
    struct spa_fraction zero_fps = SPA_FRACTION(0, 1);
    struct spa_fraction max_fps = SPA_FRACTION(v->fps_num, v->fps_den);
    struct spa_fraction min_fps = SPA_FRACTION(1, 1);
    if ((uint64_t)min_fps.num * (uint64_t)max_fps.denom
        > (uint64_t)max_fps.num * (uint64_t)min_fps.denom) {
        min_fps = max_fps;
    }
    params[0] = (const struct spa_pod *)spa_pod_builder_add_object(
        &b,
        SPA_TYPE_OBJECT_Format, SPA_PARAM_EnumFormat,
        SPA_FORMAT_mediaType, SPA_POD_Id(SPA_MEDIA_TYPE_video),
        SPA_FORMAT_mediaSubtype, SPA_POD_Id(SPA_MEDIA_SUBTYPE_raw),
        SPA_FORMAT_VIDEO_format, SPA_POD_CHOICE_ENUM_Id(
            3, SPA_VIDEO_FORMAT_BGRx, SPA_VIDEO_FORMAT_BGRx, SPA_VIDEO_FORMAT_BGRA
        ),
        SPA_FORMAT_VIDEO_size, SPA_POD_Rectangle(&def_size),
        SPA_FORMAT_VIDEO_framerate, SPA_POD_Fraction(&zero_fps),
        SPA_FORMAT_VIDEO_maxFramerate, SPA_POD_CHOICE_RANGE_Fraction(&max_fps, &min_fps, &max_fps)
    );

    enum pw_stream_flags flags = (enum pw_stream_flags)(
        PW_STREAM_FLAG_DRIVER | PW_STREAM_FLAG_MAP_BUFFERS
    );
    if (!params[0] || pw_stream_connect(v->stream, PW_DIRECTION_OUTPUT, PW_ID_ANY, flags, params, 1) < 0) {
        pw_stream_destroy(v->stream);
        pw_core_disconnect(v->core);
        pw_context_destroy(v->ctx);
        pw_thread_loop_unlock(v->loop);
        pw_thread_loop_destroy(v->loop);
        free(v);
        return NULL;
    }
    pw_thread_loop_unlock(v->loop);
    if (pw_thread_loop_start(v->loop) < 0) {
        artery_pw_video_destroy(v);
        return NULL;
    }
    return v;
}

uint32_t artery_pw_video_node_id(ArteryPwVideo *v) {
    if (!v || !v->loop) return 0;
    pw_thread_loop_lock(v->loop);
    uint32_t id = v->node_id;
    if (id == 0 && v->stream) {
        uint32_t sid = pw_stream_get_node_id(v->stream);
        if (sid != SPA_ID_INVALID) {
            id = sid;
            v->node_id = sid;
        }
    }
    pw_thread_loop_unlock(v->loop);
    return id;
}

void artery_pw_video_set_crop(ArteryPwVideo *v, int32_t x, int32_t y, int32_t w, int32_t h) {
    if (!v || !v->loop) return;
    pw_thread_loop_lock(v->loop);
    v->crop_x = x;
    v->crop_y = y;
    v->crop_w = w;
    v->crop_h = h;
    pw_thread_loop_unlock(v->loop);
}

void artery_pw_video_set_cursor(
    ArteryPwVideo *v,
    int32_t x,
    int32_t y,
    int32_t hot_x,
    int32_t hot_y,
    int32_t visible,
    const uint8_t *bgra,
    uint32_t cw,
    uint32_t ch
) {
    if (!v || !v->loop) return;
    pw_thread_loop_lock(v->loop);
    v->cursor_meta_enabled = 1;
    v->cursor_enabled = 1;
    v->cursor_x = x;
    v->cursor_y = y;
    v->cursor_hot_x = hot_x;
    v->cursor_hot_y = hot_y;
    v->cursor_visible = visible ? 1 : 0;
    if (!v->cursor_visible) {
        /* Hidden cursors must not retain a stale cached bitmap. */
        v->cursor_w = 0;
        v->cursor_h = 0;
    }
    if (bgra && cw > 0 && ch > 0 && cw <= ARTERY_PW_MAX_CURSOR_DIM && ch <= ARTERY_PW_MAX_CURSOR_DIM) {
        size_t bytes = (size_t)cw * (size_t)ch * 4u;
        if (bytes > v->cursor_bgra_cap) {
            uint8_t *grown = (uint8_t *)realloc(v->cursor_bgra, bytes);
            if (grown) {
                v->cursor_bgra = grown;
                v->cursor_bgra_cap = bytes;
            }
        }
        if (v->cursor_bgra && v->cursor_bgra_cap >= bytes) {
            memcpy(v->cursor_bgra, bgra, bytes);
            v->cursor_w = cw;
            v->cursor_h = ch;
        } else {
            v->cursor_w = 0;
            v->cursor_h = 0;
        }
    } else if (bgra) {
        v->cursor_w = 0;
        v->cursor_h = 0;
    }
    pw_thread_loop_unlock(v->loop);
}

static void attach_video_meta(
    ArteryPwVideo *v,
    struct spa_buffer *sbuf,
    const ArteryPwDamage *damage,
    uint32_t damage_count,
    uint64_t pts_ns
) {
    struct spa_meta_header *hdr = (struct spa_meta_header *)spa_buffer_find_meta_data(
        sbuf, SPA_META_Header, sizeof(*hdr)
    );
    if (hdr) {
        hdr->pts = (int64_t)pts_ns;
        hdr->flags = 0;
    }
    struct spa_meta_region *crop = (struct spa_meta_region *)spa_buffer_find_meta_data(
        sbuf, SPA_META_VideoCrop, sizeof(*crop)
    );
    if (crop) {
        crop->region.position.x = v->crop_x > 0 ? v->crop_x : 0;
        crop->region.position.y = v->crop_y > 0 ? v->crop_y : 0;
        crop->region.size.width = v->crop_w > 0 ? (uint32_t)v->crop_w : v->width;
        crop->region.size.height = v->crop_h > 0 ? (uint32_t)v->crop_h : v->height;
        if (crop->region.size.width > v->width) crop->region.size.width = v->width;
        if (crop->region.size.height > v->height) crop->region.size.height = v->height;
    }
    struct spa_meta *dmg_meta = spa_buffer_find_meta(sbuf, SPA_META_VideoDamage);
    if (dmg_meta && dmg_meta->data) {
        uint32_t cap = dmg_meta->size / (uint32_t)sizeof(struct spa_meta_region);
        struct spa_meta_region *dst = (struct spa_meta_region *)dmg_meta->data;
        uint32_t written = 0;
        if (damage && damage_count > 0 && cap > 0) {
            uint32_t plain = damage_count < cap ? damage_count : cap - 1u;
            for (uint32_t i = 0; i < plain; i++) {
                dst[i].region.position.x = damage[i].x;
                dst[i].region.position.y = damage[i].y;
                dst[i].region.size.width = damage[i].w > 0 ? (uint32_t)damage[i].w : 0u;
                dst[i].region.size.height = damage[i].h > 0 ? (uint32_t)damage[i].h : 0u;
            }
            written = plain;
            if (damage_count > cap) {
                // Merge the remaining rects (including slot plain) into one bounding box.
                int64_t min_x = damage[plain].x;
                int64_t min_y = damage[plain].y;
                int64_t max_x = min_x + (damage[plain].w > 0 ? damage[plain].w : 0);
                int64_t max_y = min_y + (damage[plain].h > 0 ? damage[plain].h : 0);
                for (uint32_t i = plain + 1u; i < damage_count; i++) {
                    int64_t x0 = damage[i].x;
                    int64_t y0 = damage[i].y;
                    int64_t w = damage[i].w > 0 ? damage[i].w : 0;
                    int64_t h = damage[i].h > 0 ? damage[i].h : 0;
                    if (x0 < min_x) min_x = x0;
                    if (y0 < min_y) min_y = y0;
                    if (x0 + w > max_x) max_x = x0 + w;
                    if (y0 + h > max_y) max_y = y0 + h;
                }
                int64_t bw = max_x - min_x;
                int64_t bh = max_y - min_y;
                if (min_x < INT32_MIN) min_x = INT32_MIN;
                if (min_x > INT32_MAX) min_x = INT32_MAX;
                if (min_y < INT32_MIN) min_y = INT32_MIN;
                if (min_y > INT32_MAX) min_y = INT32_MAX;
                if (bw > (int64_t)UINT32_MAX) bw = (int64_t)UINT32_MAX;
                if (bh > (int64_t)UINT32_MAX) bh = (int64_t)UINT32_MAX;
                dst[plain].region.position.x = (int32_t)min_x;
                dst[plain].region.position.y = (int32_t)min_y;
                dst[plain].region.size.width = bw > 0 ? (uint32_t)bw : 0u;
                dst[plain].region.size.height = bh > 0 ? (uint32_t)bh : 0u;
                written = plain + 1u;
            }
        }
        // Zero trailing slots: width==0/height==0 is invalid and terminates iteration.
        for (uint32_t i = written; i < cap; i++) {
            memset(&dst[i], 0, sizeof(dst[i]));
        }
    }
    if (v->cursor_enabled) {
        struct spa_meta *cur_meta = spa_buffer_find_meta(sbuf, SPA_META_Cursor);
        if (cur_meta && cur_meta->size >= sizeof(struct spa_meta_cursor)) {
            struct spa_meta_cursor *cur = (struct spa_meta_cursor *)cur_meta->data;
            cur->flags = 0;
            cur->position.x = v->cursor_x;
            cur->position.y = v->cursor_y;
            cur->hotspot.x = v->cursor_hot_x;
            cur->hotspot.y = v->cursor_hot_y;
            if (!v->cursor_visible) {
                cur->id = 0;
                cur->bitmap_offset = 0;
            } else {
                size_t px_bytes = (size_t)v->cursor_w * (size_t)v->cursor_h * 4u;
                size_t needed = sizeof(struct spa_meta_cursor) + sizeof(struct spa_meta_bitmap) + px_bytes;
                if (v->cursor_bgra && v->cursor_w > 0 && v->cursor_h > 0 && cur_meta->size >= needed) {
                    cur->id = 1;
                    cur->bitmap_offset = (uint32_t)sizeof(struct spa_meta_cursor);
                    struct spa_meta_bitmap *bm = (struct spa_meta_bitmap *)((uint8_t *)cur + cur->bitmap_offset);
                    bm->format = SPA_VIDEO_FORMAT_BGRA;
                    bm->size.width = v->cursor_w;
                    bm->size.height = v->cursor_h;
                    bm->stride = (int32_t)(v->cursor_w * 4u);
                    bm->offset = (uint32_t)sizeof(struct spa_meta_bitmap);
                    uint8_t *dst_px = (uint8_t *)bm + bm->offset;
                    memcpy(dst_px, v->cursor_bgra, px_bytes);
                } else {
                    cur->id = 0;
                    cur->bitmap_offset = 0;
                }
            }
        }
    }
}

int32_t artery_pw_video_push_shm(
    ArteryPwVideo *v,
    const uint8_t *pixels,
    uint32_t stride,
    uint32_t width,
    uint32_t height,
    const ArteryPwDamage *damage,
    uint32_t damage_count,
    uint64_t pts_ns
) {
    if (!v || !v->loop || !v->stream || !pixels) return -1;
    pw_thread_loop_lock(v->loop);
    if (!v->streaming) {
        pw_thread_loop_unlock(v->loop);
        return 1;
    }
    uint32_t copy_w = (width > 0 && width <= v->width) ? width : v->width;
    uint32_t copy_h = (height > 0 && height <= v->height) ? height : v->height;
    uint64_t dst_stride64 = (uint64_t)copy_w * 4u;
    uint64_t full_size64 = dst_stride64 * (uint64_t)copy_h;
    if (copy_w == 0 || copy_h == 0 ||
        dst_stride64 > (uint64_t)INT32_MAX || full_size64 > (uint64_t)UINT32_MAX ||
        stride < (uint32_t)dst_stride64) {
        pw_thread_loop_unlock(v->loop);
        return -EINVAL;
    }
    uint32_t dst_stride = (uint32_t)dst_stride64;

    struct pw_buffer *pbuf = pw_stream_dequeue_buffer(v->stream);
    if (!pbuf) {
        pw_thread_loop_unlock(v->loop);
        return 1;
    }
    struct spa_buffer *sbuf = pbuf->buffer;
    if (sbuf->n_datas == 0 || !sbuf->datas[0].data || !sbuf->datas[0].chunk) {
        pw_stream_queue_buffer(v->stream, pbuf);
        pw_thread_loop_unlock(v->loop);
        return -1;
    }
    struct spa_data *d = &sbuf->datas[0];
    size_t max_bytes = d->maxsize;
    if ((uint64_t)dst_stride * (uint64_t)copy_h > (uint64_t)max_bytes) {
        copy_h = (uint32_t)((uint64_t)max_bytes / (uint64_t)dst_stride);
    }
    uint32_t copy_size = (uint32_t)((uint64_t)dst_stride * (uint64_t)copy_h);
    if (stride == dst_stride) {
        memcpy(d->data, pixels, (size_t)copy_size);
    } else {
        uint8_t *dst = (uint8_t *)d->data;
        for (uint32_t y = 0; y < copy_h; y++) {
            memcpy(dst + (size_t)y * dst_stride, pixels + (size_t)y * stride, dst_stride);
        }
    }
    d->chunk->offset = 0;
    d->chunk->stride = (int32_t)dst_stride;
    d->chunk->size = copy_size;

    attach_video_meta(v, sbuf, damage, damage_count, pts_ns);
    pw_stream_queue_buffer(v->stream, pbuf);
    pw_thread_loop_unlock(v->loop);
    return 0;
}

// dmabuf_fd is borrowed from the caller and never closed by us. We dup it with
// F_DUPFD_CLOEXEC for PipeWire to pass on to consumers; our dup stays owned by
// this stream slot until that pw_buffer is dequeued/reused again or destroyed,
// at which point the previous dup is closed. Overflow returns -EINVAL without queueing.
int32_t artery_pw_video_push_dmabuf(
    ArteryPwVideo *v,
    int32_t dmabuf_fd,
    uint32_t offset,
    uint32_t stride,
    uint32_t width,
    uint32_t height,
    const ArteryPwDamage *damage,
    uint32_t damage_count,
    uint64_t pts_ns
) {
    if (!v || !v->loop || !v->stream || dmabuf_fd < 0) return -1;
    uint64_t buf_size64 = (uint64_t)stride * (uint64_t)height;
    if (stride == 0 || height == 0 ||
        stride > (uint32_t)INT32_MAX || buf_size64 > (uint64_t)UINT32_MAX) {
        return -EINVAL;
    }
    uint32_t buf_size = (uint32_t)buf_size64;

    pw_thread_loop_lock(v->loop);
    if (!v->streaming) {
        pw_thread_loop_unlock(v->loop);
        return 1;
    }
    struct pw_buffer *pbuf = pw_stream_dequeue_buffer(v->stream);
    if (!pbuf) {
        pw_thread_loop_unlock(v->loop);
        return 1;
    }
    struct spa_buffer *sbuf = pbuf->buffer;
    if (sbuf->n_datas == 0 || !sbuf->datas[0].chunk) {
        pw_stream_queue_buffer(v->stream, pbuf);
        pw_thread_loop_unlock(v->loop);
        return -1;
    }

    int dup_fd = fcntl(dmabuf_fd, F_DUPFD_CLOEXEC, 3);
    if (dup_fd < 0) {
        int err = -errno;
        pw_stream_queue_buffer(v->stream, pbuf);
        pw_thread_loop_unlock(v->loop);
        return err;
    }

    // Reclaim our previous dup for this recycled buffer (or reserve a free slot).
    size_t slot = ARTERY_PW_MAX_DMABUF_FD_SLOTS;
    for (size_t i = 0; i < ARTERY_PW_MAX_DMABUF_FD_SLOTS; i++) {
        if (v->dmabuf_fds[i].pbuf == pbuf) {
            slot = i;
            break;
        }
        if (v->dmabuf_fds[i].pbuf == NULL && slot == ARTERY_PW_MAX_DMABUF_FD_SLOTS) {
            slot = i;
        }
    }
    if (slot == ARTERY_PW_MAX_DMABUF_FD_SLOTS) {
        close(dup_fd);
        pw_stream_queue_buffer(v->stream, pbuf);
        pw_thread_loop_unlock(v->loop);
        return -ENOSPC;
    }
    if (v->dmabuf_fds[slot].pbuf == pbuf && v->dmabuf_fds[slot].fd >= 0) {
        close(v->dmabuf_fds[slot].fd);
    }
    v->dmabuf_fds[slot].pbuf = pbuf;
    v->dmabuf_fds[slot].fd = dup_fd;

    struct spa_data *d = &sbuf->datas[0];
    d->type = SPA_DATA_DmaBuf;
    d->fd = (int64_t)dup_fd;
    d->mapoffset = 0;
    d->maxsize = buf_size;
    d->chunk->offset = offset;
    d->chunk->stride = (int32_t)stride;
    d->chunk->size = buf_size;
    (void)width;

    attach_video_meta(v, sbuf, damage, damage_count, pts_ns);
    pw_stream_queue_buffer(v->stream, pbuf);
    pw_thread_loop_unlock(v->loop);
    return 0;
}

void artery_pw_video_destroy(ArteryPwVideo *v) {
    if (!v) return;
    if (v->loop) {
        pw_thread_loop_stop(v->loop);
        pw_thread_loop_lock(v->loop);
    }
    for (size_t i = 0; i < ARTERY_PW_MAX_DMABUF_FD_SLOTS; i++) {
        if (v->dmabuf_fds[i].pbuf != NULL && v->dmabuf_fds[i].fd >= 0) {
            close(v->dmabuf_fds[i].fd);
        }
        v->dmabuf_fds[i].pbuf = NULL;
        v->dmabuf_fds[i].fd = -1;
    }
    if (v->stream) {
        pw_stream_destroy(v->stream);
        v->stream = NULL;
    }
    if (v->core) {
        pw_core_disconnect(v->core);
        v->core = NULL;
    }
    if (v->ctx) {
        pw_context_destroy(v->ctx);
        v->ctx = NULL;
    }
    if (v->loop) {
        pw_thread_loop_unlock(v->loop);
        pw_thread_loop_destroy(v->loop);
        v->loop = NULL;
    }
    free(v->cursor_bgra);
    v->cursor_bgra = NULL;
    v->cursor_bgra_cap = 0;
    free(v);
}

// ---------------------------------------------------------------------------
// Notification audio playback stream
// ---------------------------------------------------------------------------

struct ArteryPwAudio {
    struct pw_thread_loop *loop;
    struct pw_context *ctx;
    struct pw_core *core;
    struct pw_stream *stream;
    struct spa_hook listener;

    uint32_t rate;
    uint32_t channels;
    uint32_t stride;
    int32_t sample_format;

    uint8_t *ring;
    size_t ring_cap;
    size_t rpos;
    size_t wpos;
    size_t avail;
    int drain_requested;
    int flushing;
    int done;
};

static void on_audio_process(void *userdata) {
    ArteryPwAudio *a = (ArteryPwAudio *)userdata;
    struct pw_buffer *pbuf = pw_stream_dequeue_buffer(a->stream);
    if (!pbuf) return;
    struct spa_buffer *sbuf = pbuf->buffer;
    if (sbuf->n_datas == 0 || !sbuf->datas[0].data) {
        pw_stream_queue_buffer(a->stream, pbuf);
        return;
    }
    struct spa_data *d = &sbuf->datas[0];
    uint8_t *dst = (uint8_t *)d->data;
    size_t max_bytes = d->maxsize;
    if (a->stride == 0) {
        pw_stream_queue_buffer(a->stream, pbuf);
        return;
    }
    size_t frames = max_bytes / a->stride;
    size_t take = frames * a->stride;
    if (take > a->avail) {
        take = (a->avail / a->stride) * a->stride;
    }
    size_t copied = 0;
    while (copied < take) {
        size_t chunk = a->ring_cap - a->rpos;
        if (chunk > take - copied) chunk = take - copied;
        memcpy(dst + copied, a->ring + a->rpos, chunk);
        a->rpos = (a->rpos + chunk) % a->ring_cap;
        copied += chunk;
    }
    a->avail -= copied;
    d->chunk->offset = 0;
    d->chunk->stride = (int32_t)a->stride;
    d->chunk->size = (uint32_t)copied;
    pw_stream_queue_buffer(a->stream, pbuf);

    if (a->drain_requested && a->avail == 0 && !a->flushing) {
        a->flushing = 1;
        pw_stream_flush(a->stream, true);
    }
}

static void on_audio_drained(void *userdata) {
    ArteryPwAudio *a = (ArteryPwAudio *)userdata;
    a->done = 1;
}

static const struct pw_stream_events g_audio_events = {
    PW_VERSION_STREAM_EVENTS,
    .process = on_audio_process,
    .drained = on_audio_drained,
};

ArteryPwAudio *artery_pw_audio_open(
    uint32_t rate,
    uint32_t channels,
    int32_t sample_format
) {
    if (rate == 0 || channels == 0 || channels > 16) return NULL;
    if (sample_format != ARTERY_PW_AUDIO_F32LE && sample_format != ARTERY_PW_AUDIO_S16LE) {
        return NULL;
    }
    artery_pw_init();

    ArteryPwAudio *a = (ArteryPwAudio *)calloc(1, sizeof(ArteryPwAudio));
    if (!a) return NULL;
    a->rate = rate;
    a->channels = channels;
    a->sample_format = sample_format;
    uint32_t sample_bytes = (sample_format == ARTERY_PW_AUDIO_S16LE) ? 2u : 4u;
    a->stride = channels * sample_bytes;
    a->ring_cap = ARTERY_PW_RING_BYTES;
    a->ring = (uint8_t *)malloc(a->ring_cap);
    if (!a->ring) {
        free(a);
        return NULL;
    }

    a->loop = pw_thread_loop_new("artery-pw-audio", NULL);
    if (!a->loop) {
        free(a->ring);
        free(a);
        return NULL;
    }
    pw_thread_loop_lock(a->loop);
    a->ctx = pw_context_new(pw_thread_loop_get_loop(a->loop), NULL, 0);
    if (!a->ctx) {
        pw_thread_loop_unlock(a->loop);
        pw_thread_loop_destroy(a->loop);
        free(a->ring);
        free(a);
        return NULL;
    }
    a->core = pw_context_connect(a->ctx, NULL, 0);
    if (!a->core) {
        pw_context_destroy(a->ctx);
        pw_thread_loop_unlock(a->loop);
        pw_thread_loop_destroy(a->loop);
        free(a->ring);
        free(a);
        return NULL;
    }
    struct pw_properties *props = pw_properties_new(
        PW_KEY_MEDIA_TYPE, "Audio",
        PW_KEY_MEDIA_CATEGORY, "Playback",
        PW_KEY_MEDIA_ROLE, "Notification",
        PW_KEY_APP_NAME, "viewport",
        PW_KEY_NODE_NAME, "viewport-notification",
        NULL
    );
    a->stream = pw_stream_new(a->core, "viewport-notification", props);
    if (!a->stream) {
        pw_core_disconnect(a->core);
        pw_context_destroy(a->ctx);
        pw_thread_loop_unlock(a->loop);
        pw_thread_loop_destroy(a->loop);
        free(a->ring);
        free(a);
        return NULL;
    }
    pw_stream_add_listener(a->stream, &a->listener, &g_audio_events, a);

    uint8_t pod_buf[512];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(pod_buf, sizeof(pod_buf));
    struct spa_audio_info_raw info;
    memset(&info, 0, sizeof(info));
    info.format = (sample_format == ARTERY_PW_AUDIO_S16LE)
        ? SPA_AUDIO_FORMAT_S16_LE
        : SPA_AUDIO_FORMAT_F32_LE;
    info.rate = rate;
    info.channels = channels;
    const struct spa_pod *params[1];
    params[0] = spa_format_audio_raw_build(&b, SPA_PARAM_EnumFormat, &info);
    if (!params[0]) {
        pw_stream_destroy(a->stream);
        pw_core_disconnect(a->core);
        pw_context_destroy(a->ctx);
        pw_thread_loop_unlock(a->loop);
        pw_thread_loop_destroy(a->loop);
        free(a->ring);
        free(a);
        return NULL;
    }

    enum pw_stream_flags flags = (enum pw_stream_flags)(
        PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS
    );
    if (pw_stream_connect(a->stream, PW_DIRECTION_OUTPUT, PW_ID_ANY, flags, params, 1) < 0) {
        pw_stream_destroy(a->stream);
        pw_core_disconnect(a->core);
        pw_context_destroy(a->ctx);
        pw_thread_loop_unlock(a->loop);
        pw_thread_loop_destroy(a->loop);
        free(a->ring);
        free(a);
        return NULL;
    }
    pw_thread_loop_unlock(a->loop);
    if (pw_thread_loop_start(a->loop) < 0) {
        artery_pw_audio_destroy(a);
        return NULL;
    }
    return a;
}

int32_t artery_pw_audio_write(ArteryPwAudio *a, const uint8_t *pcm, size_t len) {
    if (!a || !a->loop || !pcm) return -1;
    if (a->stride == 0) return -EINVAL;
    if (len == 0) return 0;
    if ((len % a->stride) != 0) return -EINVAL;
    pw_thread_loop_lock(a->loop);
    size_t free_space = a->ring_cap - a->avail;
    size_t take = len < free_space ? len : free_space;
    take = (take / a->stride) * a->stride;
    size_t written = 0;
    while (written < take) {
        size_t chunk = a->ring_cap - a->wpos;
        if (chunk > take - written) chunk = take - written;
        memcpy(a->ring + a->wpos, pcm + written, chunk);
        a->wpos = (a->wpos + chunk) % a->ring_cap;
        written += chunk;
    }
    a->avail += written;
    pw_thread_loop_unlock(a->loop);
    return (int32_t)written;
}

int32_t artery_pw_audio_drain(ArteryPwAudio *a) {
    if (!a || !a->loop) return -1;
    pw_thread_loop_lock(a->loop);
    a->drain_requested = 1;
    if (a->avail == 0 && !a->flushing && a->stream) {
        a->flushing = 1;
        pw_stream_flush(a->stream, true);
    }
    pw_thread_loop_unlock(a->loop);
    return 0;
}

int32_t artery_pw_audio_is_done(ArteryPwAudio *a) {
    if (!a || !a->loop) return 1;
    pw_thread_loop_lock(a->loop);
    int done = a->done;
    pw_thread_loop_unlock(a->loop);
    return done;
}

void artery_pw_audio_destroy(ArteryPwAudio *a) {
    if (!a) return;
    if (a->loop) {
        pw_thread_loop_stop(a->loop);
        pw_thread_loop_lock(a->loop);
    }
    if (a->stream) {
        pw_stream_destroy(a->stream);
        a->stream = NULL;
    }
    if (a->core) {
        pw_core_disconnect(a->core);
        a->core = NULL;
    }
    if (a->ctx) {
        pw_context_destroy(a->ctx);
        a->ctx = NULL;
    }
    if (a->loop) {
        pw_thread_loop_unlock(a->loop);
        pw_thread_loop_destroy(a->loop);
        a->loop = NULL;
    }
    free(a->ring);
    free(a);
}

// ---------------------------------------------------------------------------
// Optional Ogg Vorbis decoder via dlopen("libvorbisfile.so.3")
// ---------------------------------------------------------------------------

typedef struct OvCallbacks {
    size_t (*read_func)(void *ptr, size_t size, size_t nmemb, void *datasource);
    int (*seek_func)(void *datasource, int64_t offset, int whence);
    int (*close_func)(void *datasource);
    long (*tell_func)(void *datasource);
} OvCallbacks;

typedef struct OvInfo {
    int version;
    int channels;
    long rate;
    long bitrate_upper;
    long bitrate_nominal;
    long bitrate_lower;
    long bitrate_window;
    void *codec_setup;
} OvInfo;

typedef struct MemStream {
    const uint8_t *data;
    size_t len;
    size_t pos;
} MemStream;

static size_t mem_read(void *ptr, size_t size, size_t nmemb, void *ds) {
    MemStream *ms = (MemStream *)ds;
    if (size == 0 || nmemb == 0 || ms->pos >= ms->len) return 0;
    size_t rem = ms->len - ms->pos;
    if (nmemb > SIZE_MAX / size) nmemb = rem / size;
    size_t total = size * nmemb;
    if (total > rem) total = (rem / size) * size;
    if (total > 0) {
        memcpy(ptr, ms->data + ms->pos, total);
        ms->pos += total;
    }
    return total / size;
}

static int mem_seek(void *ds, int64_t offset, int whence) {
    MemStream *ms = (MemStream *)ds;
    uint64_t base = 0;
    if (whence == SEEK_SET) base = 0;
    else if (whence == SEEK_CUR) base = (uint64_t)ms->pos;
    else if (whence == SEEK_END) base = (uint64_t)ms->len;
    else return -1;
    if (base > (uint64_t)ms->len) return -1;
    uint64_t target = 0;
    if (offset >= 0) {
        uint64_t uoff = (uint64_t)offset;
        if (uoff > (uint64_t)ms->len - base) return -1;
        target = base + uoff;
    } else {
        uint64_t back = 0u - (uint64_t)offset;
        if (back > base) return -1;
        target = base - back;
    }
    if (target > (uint64_t)ms->len || target > (uint64_t)SIZE_MAX) return -1;
    ms->pos = (size_t)target;
    return 0;
}

static int mem_close(void *ds) {
    (void)ds;
    return 0;
}

static long mem_tell(void *ds) {
    MemStream *ms = (MemStream *)ds;
    return (long)ms->pos;
}

typedef struct LibVorbisFile {
    void *handle;
    int loaded;
    int failed;
    int (*ov_open_callbacks)(void *ds, void *vf, const char *init, long ibytes, OvCallbacks cb);
    OvInfo *(*ov_info)(void *vf, int link);
    long (*ov_read_float)(void *vf, float ***pcm_channels, int samples, int *bitstream);
    int (*ov_clear)(void *vf);
} LibVorbisFile;

static pthread_mutex_t g_vf_lock = PTHREAD_MUTEX_INITIALIZER;
static LibVorbisFile g_vf;

static int ensure_vorbisfile(void) {
    pthread_mutex_lock(&g_vf_lock);
    if (g_vf.loaded) {
        pthread_mutex_unlock(&g_vf_lock);
        return 1;
    }
    if (g_vf.failed) {
        pthread_mutex_unlock(&g_vf_lock);
        return 0;
    }
    g_vf.handle = dlopen("libvorbisfile.so.3", RTLD_LAZY | RTLD_LOCAL);
    if (!g_vf.handle) {
        g_vf.handle = dlopen("libvorbisfile.so", RTLD_LAZY | RTLD_LOCAL);
    }
    if (!g_vf.handle) {
        g_vf.failed = 1;
        pthread_mutex_unlock(&g_vf_lock);
        return 0;
    }
    void *p_open = dlsym(g_vf.handle, "ov_open_callbacks");
    void *p_info = dlsym(g_vf.handle, "ov_info");
    void *p_read = dlsym(g_vf.handle, "ov_read_float");
    void *p_clear = dlsym(g_vf.handle, "ov_clear");
    if (!p_open || !p_info || !p_read || !p_clear) {
        dlclose(g_vf.handle);
        g_vf.handle = NULL;
        g_vf.failed = 1;
        pthread_mutex_unlock(&g_vf_lock);
        return 0;
    }
    memcpy(&g_vf.ov_open_callbacks, &p_open, sizeof(p_open));
    memcpy(&g_vf.ov_info, &p_info, sizeof(p_info));
    memcpy(&g_vf.ov_read_float, &p_read, sizeof(p_read));
    memcpy(&g_vf.ov_clear, &p_clear, sizeof(p_clear));
    g_vf.loaded = 1;
    pthread_mutex_unlock(&g_vf_lock);
    return 1;
}

int32_t artery_pw_decode_vorbis(
    const uint8_t *encoded,
    size_t encoded_len,
    uint32_t max_samples,
    float **out_samples,
    uint32_t *out_sample_count,
    uint32_t *out_rate,
    uint32_t *out_channels
) {
    if (!encoded || !out_samples || !out_sample_count || !out_rate || !out_channels) {
        return -1;
    }
    if (!ensure_vorbisfile()) return -2;

    // OggVorbis_File is ~840 bytes on x86_64; allocate generous opaque storage.
    _Alignas(max_align_t) uint8_t vf_storage[2048];
    memset(vf_storage, 0, sizeof(vf_storage));
    MemStream ms = { encoded, encoded_len, 0 };
    OvCallbacks cb = { mem_read, mem_seek, mem_close, mem_tell };
    if (g_vf.ov_open_callbacks(&ms, vf_storage, NULL, 0, cb) != 0) {
        return -1;
    }
    OvInfo *info = g_vf.ov_info(vf_storage, -1);
    if (!info || info->channels <= 0 || info->channels > 16 ||
        info->rate <= 0 || (uint64_t)info->rate > (uint64_t)UINT32_MAX) {
        g_vf.ov_clear(vf_storage);
        return -1;
    }
    uint32_t ch = (uint32_t)info->channels;
    uint32_t rate = (uint32_t)info->rate;
    if (ch == 0u || max_samples == 0u) {
        g_vf.ov_clear(vf_storage);
        return -1;
    }

    size_t limit = (size_t)max_samples;
    size_t cap = limit < 16384u ? limit : 16384u;
    size_t len = 0;
    float *pcm = (float *)malloc(cap * sizeof(float));
    if (!pcm) {
        g_vf.ov_clear(vf_storage);
        return -1;
    }
    int bitstream = 0;
    for (;;) {
        float **ch_bufs = NULL;
        long frames = g_vf.ov_read_float(vf_storage, &ch_bufs, 4096, &bitstream);
        if (frames == 0) break;
        if (frames < 0 || !ch_bufs) {
            free(pcm);
            g_vf.ov_clear(vf_storage);
            return -1;
        }
        // Re-query info for the reported bitstream: chained links may change ch/rate.
        OvInfo *cur = g_vf.ov_info(vf_storage, bitstream);
        if (!cur || cur->channels <= 0 || cur->channels > 16 ||
            (uint32_t)cur->channels != ch || cur->rate <= 0 ||
            (uint64_t)cur->rate != (uint64_t)rate ||
            (uint64_t)frames > (uint64_t)SIZE_MAX / (uint64_t)ch) {
            free(pcm);
            g_vf.ov_clear(vf_storage);
            return -1;
        }
        size_t add = (size_t)frames * (size_t)ch;
        if (len > limit || add > limit - len) {
            free(pcm);
            g_vf.ov_clear(vf_storage);
            return -1;
        }
        size_t needed = len + add;
        if (needed > cap) {
            size_t new_cap = cap;
            while (new_cap < needed) {
                if (new_cap > limit / 2u) {
                    new_cap = limit;
                    break;
                }
                new_cap *= 2u;
            }
            if (new_cap < needed || new_cap > SIZE_MAX / sizeof(float)) {
                free(pcm);
                g_vf.ov_clear(vf_storage);
                return -1;
            }
            float *grown = (float *)realloc(pcm, new_cap * sizeof(float));
            if (!grown) {
                free(pcm);
                g_vf.ov_clear(vf_storage);
                return -1;
            }
            pcm = grown;
            cap = new_cap;
        }
        for (long f = 0; f < frames; f++) {
            for (uint32_t c = 0; c < ch; c++) {
                pcm[len++] = ch_bufs[c][f];
            }
        }
    }
    g_vf.ov_clear(vf_storage);
    if (len == 0 || len > UINT32_MAX) {
        free(pcm);
        return -1;
    }
    *out_samples = pcm;
    *out_sample_count = (uint32_t)len;
    *out_rate = rate;
    *out_channels = ch;
    return 0;
}

void artery_pw_pcm_free(float *samples) {
    free(samples);
}
