/*
 * SPDX-License-Identifier: MIT
 *
 * Minimal Wayland data-device client for the drag-leave regression test.
 *
 * Default mode maps an xdg_toplevel, owns a wl_data_source offering
 * text/plain, starts a drag with the button-press serial from its own
 * wl_pointer, accepts the self-enter offer, and then - when the drag leaves
 * the window - destroys the wl_data_offer the way Chromium's
 * WaylandDataDragController::OnDragLeave does before roundtripping.
 *
 * --xdnd-target maps an "XDND Target" window, accepts a synthetic XDND offer
 * bridged from an X11 source, and destroys the offer on leave the same way.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#include <wayland-client.h>
#include "xdg-shell-client-protocol.h"

#define MAX_MIMES 32
#define MIME_LEN 128
#define MAX_OFFERS 16

struct offer_state {
    struct wl_data_offer *offer;
    int role; /* -1 unknown, 0 clipboard, 1 dnd */
    int printed;
    char mimes[MAX_MIMES][MIME_LEN];
    int n_mimes;
};

struct dnd_client {
    struct wl_display *display;
    struct wl_registry *registry;
    struct wl_compositor *compositor;
    struct wl_shm *shm;
    struct wl_seat *seat;
    struct wl_pointer *pointer;
    struct wl_data_device_manager *ddm;
    uint32_t ddm_version;
    struct wl_data_device *data_device;
    struct wl_data_source *source;
    struct xdg_wm_base *wm_base;
    struct wl_surface *surface;
    struct xdg_surface *xdg_surface;
    struct xdg_toplevel *toplevel;
    struct wl_buffer *buffer;
    void *pixels;
    size_t pixels_size;
    int configured;
    int mapped;
    int target_mode;
    const char *accept_mime;
    const char *title;
    const char *app_id;
    int drag_started;
    int leave_destroy_pending;
    int failed;
    int done;
    struct offer_state offers[MAX_OFFERS];
    int n_offers;
    struct wl_data_offer *dnd_offer;
};

static struct offer_state *offer_state_for(struct dnd_client *t, struct wl_data_offer *offer, int create) {
    for (int i = 0; i < t->n_offers; i++) {
        if (t->offers[i].offer == offer) return &t->offers[i];
    }
    if (!create || t->n_offers >= MAX_OFFERS) return NULL;
    struct offer_state *st = &t->offers[t->n_offers++];
    memset(st, 0, sizeof(*st));
    st->offer = offer;
    st->role = -1;
    return st;
}

static void print_buffered_offers(struct offer_state *st) {
    if (st->printed) return;
    st->printed = 1;
    for (int i = 0; i < st->n_mimes; i++) {
        printf("offer mime=%s\n", st->mimes[i]);
    }
}

static void offer_handle_offer(void *data, struct wl_data_offer *offer, const char *mime) {
    (void)offer;
    struct offer_state *st = data;
    if (!st || !mime) return;
    if (st->n_mimes < MAX_MIMES) {
        snprintf(st->mimes[st->n_mimes], MIME_LEN, "%s", mime);
        st->n_mimes++;
    }
    if (st->role == 1) {
        printf("offer mime=%s\n", mime);
        st->printed = 1;
    }
}

static void offer_handle_source_actions(void *data, struct wl_data_offer *offer, uint32_t actions) {
    (void)data;
    (void)offer;
    printf("source-actions actions=%u\n", actions);
}

static void offer_handle_action(void *data, struct wl_data_offer *offer, uint32_t action) {
    (void)data;
    (void)offer;
    printf("action %u\n", action);
}

static const struct wl_data_offer_listener offer_listener = {
    .offer = offer_handle_offer,
    .source_actions = offer_handle_source_actions,
    .action = offer_handle_action,
};

static void device_handle_data_offer(void *data, struct wl_data_device *device, struct wl_data_offer *offer) {
    (void)device;
    struct dnd_client *t = data;
    struct offer_state *st = offer_state_for(t, offer, 1);
    printf("data-offer\n");
    fflush(stdout);
    if (!st) return;
    wl_data_offer_add_listener(offer, &offer_listener, st);
}

static void device_handle_enter(void *data, struct wl_data_device *device, uint32_t serial,
                                struct wl_surface *surface, wl_fixed_t x, wl_fixed_t y,
                                struct wl_data_offer *offer) {
    (void)device;
    (void)surface;
    struct dnd_client *t = data;
    if (!offer) return;
    struct offer_state *st = offer_state_for(t, offer, 1);
    if (!st) return;
    st->role = 1;
    t->dnd_offer = offer;
    print_buffered_offers(st);
    printf("enter serial=%u x=%d y=%d\n", serial, wl_fixed_to_int(x), wl_fixed_to_int(y));
    const char *chosen = NULL;
    for (int i = 0; i < st->n_mimes; i++) {
        if (strcmp(st->mimes[i], t->accept_mime) == 0) {
            chosen = st->mimes[i];
            break;
        }
    }
    if (!chosen && st->n_mimes > 0) chosen = st->mimes[0];
    if (t->ddm_version >= 3u) {
        wl_data_offer_set_actions(offer,
                                  WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY,
                                  WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY);
    }
    if (chosen) {
        wl_data_offer_accept(offer, serial, chosen);
        printf("accept %s\n", chosen);
    } else {
        wl_data_offer_accept(offer, serial, "");
        printf("accept-missing\n");
    }
    fflush(stdout);
    wl_display_flush(t->display);
}

static void device_handle_motion(void *data, struct wl_data_device *device, uint32_t time,
                                 wl_fixed_t x, wl_fixed_t y) {
    (void)device;
    (void)data;
    (void)time;
    (void)x;
    (void)y;
}

static void device_handle_leave(void *data, struct wl_data_device *device) {
    (void)device;
    struct dnd_client *t = data;
    printf("leave\n");
    fflush(stdout);
    if (!t->dnd_offer) {
        printf("leave-without-offer\n");
        fflush(stdout);
        t->failed = 1;
        t->done = 1;
        return;
    }
    struct wl_data_offer *offer = t->dnd_offer;
    struct offer_state *st = offer_state_for(t, offer, 0);
    t->dnd_offer = NULL;
    wl_data_offer_destroy(offer);
    if (st) st->offer = NULL;
    t->leave_destroy_pending = 1;
    wl_display_flush(t->display);
}

static void device_handle_drop(void *data, struct wl_data_device *device) {
    (void)device;
    (void)data;
    printf("drop\n");
    fflush(stdout);
}

static void device_handle_selection(void *data, struct wl_data_device *device, struct wl_data_offer *offer) {
    (void)device;
    struct dnd_client *t = data;
    if (!offer) return;
    struct offer_state *st = offer_state_for(t, offer, 1);
    if (st) {
        st->role = 0;
        wl_data_offer_add_listener(offer, &offer_listener, st);
    }
}

static const struct wl_data_device_listener device_listener = {
    .data_offer = device_handle_data_offer,
    .enter = device_handle_enter,
    .leave = device_handle_leave,
    .motion = device_handle_motion,
    .drop = device_handle_drop,
    .selection = device_handle_selection,
};

static void source_handle_target(void *data, struct wl_data_source *source, const char *mime) {
    (void)data;
    (void)source;
    printf("source-target %s\n", mime ? mime : "(null)");
    fflush(stdout);
}

static void source_handle_send(void *data, struct wl_data_source *source, const char *mime, int32_t fd) {
    (void)data;
    (void)source;
    (void)mime;
    if (fd >= 0) close(fd);
}

static void source_handle_cancelled(void *data, struct wl_data_source *source) {
    (void)source;
    struct dnd_client *t = data;
    printf("source-cancelled\n");
    fflush(stdout);
    t->failed = 1;
    t->done = 1;
}

static void source_handle_dnd_drop_performed(void *data, struct wl_data_source *source) {
    (void)data;
    (void)source;
    printf("source-dnd-drop-performed\n");
    fflush(stdout);
}

static void source_handle_dnd_finished(void *data, struct wl_data_source *source) {
    (void)data;
    (void)source;
    printf("source-dnd-finished\n");
    fflush(stdout);
}

static void source_handle_action(void *data, struct wl_data_source *source, uint32_t action) {
    (void)data;
    (void)source;
    printf("source-action %u\n", action);
    fflush(stdout);
}

static const struct wl_data_source_listener source_listener = {
    .target = source_handle_target,
    .send = source_handle_send,
    .cancelled = source_handle_cancelled,
    .dnd_drop_performed = source_handle_dnd_drop_performed,
    .dnd_finished = source_handle_dnd_finished,
    .action = source_handle_action,
};

static void pointer_handle_enter(void *data, struct wl_pointer *pointer, uint32_t serial,
                                 struct wl_surface *surface, wl_fixed_t x, wl_fixed_t y) {
    (void)data;
    (void)pointer;
    (void)serial;
    (void)surface;
    (void)x;
    (void)y;
    printf("pointer-enter\n");
    fflush(stdout);
}

static void pointer_handle_leave(void *data, struct wl_pointer *pointer, uint32_t serial,
                                 struct wl_surface *surface) {
    (void)data;
    (void)pointer;
    (void)serial;
    (void)surface;
}

static void pointer_handle_motion(void *data, struct wl_pointer *pointer, uint32_t time,
                                  wl_fixed_t x, wl_fixed_t y) {
    (void)data;
    (void)pointer;
    (void)time;
    (void)x;
    (void)y;
}

static void pointer_handle_button(void *data, struct wl_pointer *pointer, uint32_t serial,
                                  uint32_t time, uint32_t button, uint32_t state) {
    (void)pointer;
    (void)time;
    struct dnd_client *t = data;
    if (button != 272u || state != WL_POINTER_BUTTON_STATE_PRESSED) return;
    printf("button serial=%u\n", serial);
    fflush(stdout);
    if (t->target_mode || t->drag_started) return;
    if (!t->source || !t->surface || !t->data_device) {
        fprintf(stderr, "dnd-client: missing source/surface/device for start_drag\n");
        t->failed = 1;
        t->done = 1;
        return;
    }
    t->drag_started = 1;
    wl_data_device_start_drag(t->data_device, t->source, t->surface, NULL, serial);
    printf("drag-started\n");
    fflush(stdout);
    wl_display_flush(t->display);
}

static void pointer_handle_axis(void *data, struct wl_pointer *pointer, uint32_t time,
                                uint32_t axis, wl_fixed_t value) {
    (void)data;
    (void)pointer;
    (void)time;
    (void)axis;
    (void)value;
}

static const struct wl_pointer_listener pointer_listener = {
    .enter = pointer_handle_enter,
    .leave = pointer_handle_leave,
    .motion = pointer_handle_motion,
    .button = pointer_handle_button,
    .axis = pointer_handle_axis,
};

static void seat_handle_capabilities(void *data, struct wl_seat *seat, uint32_t caps) {
    struct dnd_client *t = data;
    if ((caps & WL_SEAT_CAPABILITY_POINTER) && !t->pointer) {
        t->pointer = wl_seat_get_pointer(seat);
        wl_pointer_add_listener(t->pointer, &pointer_listener, t);
    }
}

static void seat_handle_name(void *data, struct wl_seat *seat, const char *name) {
    (void)data;
    (void)seat;
    (void)name;
}

static const struct wl_seat_listener seat_listener = {
    .capabilities = seat_handle_capabilities,
    .name = seat_handle_name,
};

static void xdg_wm_base_ping(void *data, struct xdg_wm_base *base, uint32_t serial) {
    (void)data;
    xdg_wm_base_pong(base, serial);
}

static const struct xdg_wm_base_listener wm_base_listener = {
    .ping = xdg_wm_base_ping,
};

static void xdg_surface_handle_configure(void *data, struct xdg_surface *surface, uint32_t serial) {
    struct dnd_client *t = data;
    xdg_surface_ack_configure(surface, serial);
    t->configured = 1;
}

static const struct xdg_surface_listener xdg_surface_listener = {
    .configure = xdg_surface_handle_configure,
};

static void xdg_toplevel_handle_configure(void *data, struct xdg_toplevel *toplevel,
                                          int32_t width, int32_t height, struct wl_array *states) {
    (void)data;
    (void)toplevel;
    (void)width;
    (void)height;
    (void)states;
}

static void xdg_toplevel_handle_close(void *data, struct xdg_toplevel *toplevel) {
    (void)data;
    (void)toplevel;
}

static void xdg_toplevel_handle_configure_bounds(void *data, struct xdg_toplevel *toplevel,
                                                  int32_t width, int32_t height) {
    (void)data;
    (void)toplevel;
    (void)width;
    (void)height;
}

static void xdg_toplevel_handle_wm_capabilities(void *data, struct xdg_toplevel *toplevel,
                                                 struct wl_array *capabilities) {
    (void)data;
    (void)toplevel;
    (void)capabilities;
}

static const struct xdg_toplevel_listener toplevel_listener = {
    .configure = xdg_toplevel_handle_configure,
    .close = xdg_toplevel_handle_close,
    .configure_bounds = xdg_toplevel_handle_configure_bounds,
    .wm_capabilities = xdg_toplevel_handle_wm_capabilities,
};

static void registry_handle_global(void *data, struct wl_registry *registry, uint32_t name,
                                   const char *interface, uint32_t version) {
    struct dnd_client *t = data;
    if (strcmp(interface, wl_compositor_interface.name) == 0) {
        uint32_t v = version < 4u ? version : 4u;
        t->compositor = wl_registry_bind(registry, name, &wl_compositor_interface, v);
    } else if (strcmp(interface, wl_shm_interface.name) == 0) {
        t->shm = wl_registry_bind(registry, name, &wl_shm_interface, 1u);
    } else if (strcmp(interface, wl_seat_interface.name) == 0) {
        uint32_t v = version < 3u ? version : 3u;
        t->seat = wl_registry_bind(registry, name, &wl_seat_interface, v);
        wl_seat_add_listener(t->seat, &seat_listener, t);
    } else if (strcmp(interface, xdg_wm_base_interface.name) == 0) {
        t->wm_base = wl_registry_bind(registry, name, &xdg_wm_base_interface, 1u);
        xdg_wm_base_add_listener(t->wm_base, &wm_base_listener, t);
    } else if (strcmp(interface, wl_data_device_manager_interface.name) == 0) {
        uint32_t v = version < 3u ? version : 3u;
        t->ddm_version = v;
        t->ddm = wl_registry_bind(registry, name, &wl_data_device_manager_interface, v);
    }
}

static void registry_handle_global_remove(void *data, struct wl_registry *registry, uint32_t name) {
    (void)data;
    (void)registry;
    (void)name;
}

static const struct wl_registry_listener registry_listener = {
    .global = registry_handle_global,
    .global_remove = registry_handle_global_remove,
};

static int create_shm_buffer(struct dnd_client *t, int w, int h) {
    size_t stride = (size_t)w * 4u;
    size_t size = stride * (size_t)h;
    int fd = memfd_create("dnd-client", MFD_CLOEXEC);
    if (fd < 0) return -1;
    if (ftruncate(fd, (off_t)size) != 0) {
        close(fd);
        return -1;
    }
    void *pixels = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (pixels == MAP_FAILED) {
        close(fd);
        return -1;
    }
    memset(pixels, 0x20, size);
    struct wl_shm_pool *pool = wl_shm_create_pool(t->shm, fd, (int32_t)size);
    struct wl_buffer *buffer = wl_shm_pool_create_buffer(pool, 0, w, h, (int32_t)stride, WL_SHM_FORMAT_XRGB8888);
    wl_shm_pool_destroy(pool);
    close(fd);
    if (!buffer) {
        munmap(pixels, size);
        return -1;
    }
    t->pixels = pixels;
    t->pixels_size = size;
    t->buffer = buffer;
    return 0;
}

static void map_surface(struct dnd_client *t) {
    if (t->mapped) return;
    if (create_shm_buffer(t, 400, 200) != 0) {
        printf("buffer-failed\n");
        fflush(stdout);
        t->failed = 1;
        t->done = 1;
        return;
    }
    wl_surface_attach(t->surface, t->buffer, 0, 0);
    wl_surface_damage_buffer(t->surface, 0, 0, 400, 200);
    wl_surface_commit(t->surface);
    t->mapped = 1;
    printf("mapped\n");
    fflush(stdout);
    wl_display_flush(t->display);
}

static void print_usage(void) {
    fprintf(stderr, "usage: dnd-client [--xdnd-target] [--accept MIME]\n");
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IONBF, 0);
    struct dnd_client t;
    memset(&t, 0, sizeof(t));
    t.accept_mime = "text/plain";
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--xdnd-target") == 0) {
            t.target_mode = 1;
        } else if (strcmp(argv[i], "--accept") == 0 && i + 1 < argc) {
            t.accept_mime = argv[++i];
        } else {
            print_usage();
            return 2;
        }
    }
    if (t.target_mode) {
        t.title = "XDND Target";
        t.app_id = "dnd-leave-target";
        if (strcmp(t.accept_mime, "text/plain") == 0) {
            t.accept_mime = "text/plain;charset=utf-8";
        }
    } else {
        t.title = "DND Leave Client";
        t.app_id = "dnd-leave-client";
    }

    t.display = wl_display_connect(NULL);
    if (!t.display) {
        fprintf(stderr, "dnd-client: wl_display_connect failed\n");
        return 3;
    }
    t.registry = wl_display_get_registry(t.display);
    wl_registry_add_listener(t.registry, &registry_listener, &t);
    if (wl_display_roundtrip(t.display) < 0) {
        fprintf(stderr, "dnd-client: initial roundtrip failed\n");
        return 3;
    }
    if (!t.compositor || !t.shm || !t.wm_base || !t.seat || !t.ddm) {
        fprintf(stderr, "dnd-client: missing globals (compositor=%p shm=%p wm_base=%p seat=%p ddm=%p)\n",
                (void *)t.compositor, (void *)t.shm, (void *)t.wm_base,
                (void *)t.seat, (void *)t.ddm);
        return 4;
    }
    if (!t.pointer) {
        t.pointer = wl_seat_get_pointer(t.seat);
        wl_pointer_add_listener(t.pointer, &pointer_listener, &t);
    }
    t.data_device = wl_data_device_manager_get_data_device(t.ddm, t.seat);
    wl_data_device_add_listener(t.data_device, &device_listener, &t);
    if (!t.target_mode) {
        t.source = wl_data_device_manager_create_data_source(t.ddm);
        wl_data_source_add_listener(t.source, &source_listener, &t);
        wl_data_source_offer(t.source, "text/plain");
        if (t.ddm_version >= 3u) {
            wl_data_source_set_actions(t.source, WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY);
        }
        printf("source-ready\n");
    }

    t.surface = wl_compositor_create_surface(t.compositor);
    t.xdg_surface = xdg_wm_base_get_xdg_surface(t.wm_base, t.surface);
    xdg_surface_add_listener(t.xdg_surface, &xdg_surface_listener, &t);
    t.toplevel = xdg_surface_get_toplevel(t.xdg_surface);
    xdg_toplevel_add_listener(t.toplevel, &toplevel_listener, &t);
    xdg_toplevel_set_title(t.toplevel, t.title);
    xdg_toplevel_set_app_id(t.toplevel, t.app_id);
    wl_surface_commit(t.surface);
    wl_display_flush(t.display);

    while (!t.done) {
        if (t.configured && !t.mapped) map_surface(&t);
        if (t.done) break;
        if (t.leave_destroy_pending) {
            t.leave_destroy_pending = 0;
            int rc = wl_display_roundtrip(t.display);
            if (rc < 0) {
                fprintf(stderr, "dnd-client: roundtrip after offer destroy failed (err=%d)\n",
                        wl_display_get_error(t.display));
                t.failed = 1;
                t.done = 1;
                break;
            }
            printf("leave-destroy-ok\n");
            fflush(stdout);
            t.done = 1;
            break;
        }
        if (wl_display_dispatch(t.display) == -1) {
            if (!t.done) {
                fprintf(stderr, "dnd-client: dispatch failed (err=%d): %s\n",
                        wl_display_get_error(t.display), strerror(errno));
                t.failed = 1;
            }
            t.done = 1;
            break;
        }
    }
    if (t.failed) return 6;
    return 0;
}
