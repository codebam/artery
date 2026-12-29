/*
 * SPDX-License-Identifier: MIT
 *
 * Tiny Wayland data-device target for the XDND -> Wayland copy test.
 * It maps one xdg_toplevel, accepts a requested MIME type on enter, receives
 * the dropped bytes over the offer pipe, prints them hex-encoded, and calls
 * finish(). No files are created or touched.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#include <wayland-client.h>
#include "xdg-shell-client-protocol.h"
#include "primary-selection-unstable-v1-client-protocol.h"

#include <time.h>

#define MAX_MIMES 32
#define MIME_LEN 128
#define MAX_DATA 65536

struct offer_state {
    struct wl_data_offer *offer;
    int role; /* -1 unknown, 0 clipboard, 1 dnd */
    int printed;
    int saw_source_actions;
    uint32_t source_actions_value;
    char mimes[MAX_MIMES][MIME_LEN];
    int n_mimes;
    int accepted;
    char accepted_mime[MIME_LEN];
};

struct primary_offer_state {
    struct zwp_primary_selection_offer_v1 *offer;
    char mimes[8][MIME_LEN];
    int n_mimes;
};

struct target {
    struct wl_display *display;
    struct wl_registry *registry;
    struct wl_compositor *compositor;
    struct wl_shm *shm;
    struct wl_seat *seat;
    struct wl_data_device_manager *ddm;
    struct zwp_primary_selection_device_manager_v1 *primary_mgr;
    struct zwp_primary_selection_device_v1 *primary_dev;
    struct primary_offer_state primary_offer;
    int primary_check;
    const char *primary_mime;
    int primary_selected;
    struct xdg_wm_base *wm_base;
    struct wl_surface *surface;
    struct xdg_surface *xdg_surface;
    struct xdg_toplevel *toplevel;
    struct wl_data_device *data_device;
    struct wl_buffer *buffer;
    void *pixels;
    size_t pixels_size;
    int configured;
    int mapped;
    const char *accept_mime;
    int reject;
    struct offer_state *dnd_state;
    struct offer_state *states[64];
    int n_states;
    struct wl_data_offer *clipboard_offer;
};

static struct offer_state *offer_state_for(struct target *t, struct wl_data_offer *offer, int create) {
    for (int i = 0; i < t->n_states; i++) {
        if (t->states[i]->offer == offer) return t->states[i];
    }
    if (!create || t->n_states >= 64) return NULL;
    struct offer_state *st = calloc(1, sizeof(*st));
    if (!st) return NULL;
    st->offer = offer;
    st->role = -1;
    t->states[t->n_states++] = st;
    return st;
}

static void print_buffered_offers(struct offer_state *st) {
    if (st->printed) return;
    st->printed = 1;
    for (int i = 0; i < st->n_mimes; i++) {
        printf("offer mime=%s\n", st->mimes[i]);
    }
    if (st->saw_source_actions) {
        printf("source-actions actions=%u\n", st->source_actions_value);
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
    (void)offer;
    struct offer_state *st = data;
    if (!st || st->role == 0) return;
    st->saw_source_actions = 1;
    st->source_actions_value = actions;
    if (st->role == 1) {
        printf("source-actions actions=%u\n", actions);
    }
}

static void offer_handle_action(void *data, struct wl_data_offer *offer, uint32_t action) {
    (void)offer;
    struct offer_state *st = data;
    if (!st || st->role != 1) return;
    printf("action %u\n", action);
}

static const struct wl_data_offer_listener offer_listener = {
    .offer = offer_handle_offer,
    .source_actions = offer_handle_source_actions,
    .action = offer_handle_action,
};

static void finish_drop(struct target *t, struct offer_state *st) {
    int fds[2];
    if (pipe(fds) != 0) {
        printf("pipe-failed\n");
        return;
    }
    // receive() takes the write end; the compositor closes it when done.
    wl_data_offer_receive(st->offer, st->accepted_mime, fds[1]);
    close(fds[1]);
    wl_display_flush(t->display);

    uint8_t buf[MAX_DATA];
    size_t len = 0;
    struct pollfd pfd = {.fd = fds[0], .events = POLLIN | POLLHUP};
    for (;;) {
        int pr = poll(&pfd, 1, 5000);
        if (pr <= 0) {
            if (pr < 0 && errno == EINTR) continue;
            printf("receive-timeout\n");
            break;
        }
        ssize_t n = read(fds[0], buf + len, sizeof(buf) - len);
        if (n > 0) {
            len += (size_t)n;
            if (len >= sizeof(buf)) break;
            continue;
        }
        if (n == 0) break;
        if (errno == EINTR) continue;
        printf("receive-error errno=%d\n", errno);
        break;
    }
    close(fds[0]);
    printf("data-len %zu\n", len);
    printf("data-hex ");
    for (size_t i = 0; i < len; i++) printf("%02x", buf[i]);
    printf("\n");
    wl_data_offer_finish(st->offer);
    wl_display_flush(t->display);
    printf("finish-sent\n");
}

static void device_handle_data_offer(void *data, struct wl_data_device *device, struct wl_data_offer *offer) {
    (void)device;
    struct target *t = data;
    struct offer_state *st = offer_state_for(t, offer, 1);
    if (!st) return;
    wl_data_offer_add_listener(offer, &offer_listener, st);
}

static void device_handle_enter(void *data, struct wl_data_device *device, uint32_t serial,
                                struct wl_surface *surface, wl_fixed_t x, wl_fixed_t y,
                                struct wl_data_offer *offer) {
    (void)device;
    struct target *t = data;
    if (!offer) return;
    struct offer_state *st = offer_state_for(t, offer, 1);
    if (!st) return;
    st->offer = offer;
    st->role = 1;
    t->dnd_state = st;
    print_buffered_offers(st);
    printf("enter serial=%u x=%d y=%d\n", serial, wl_fixed_to_int(x), wl_fixed_to_int(y));
    if (t->reject) {
        wl_data_offer_accept(offer, serial, "");
        wl_data_offer_set_actions(offer, WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY,
                                  WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY);
        printf("accept-rejected\n");
        wl_display_flush(t->display);
        return;
    }
    int found = 0;
    for (int i = 0; i < st->n_mimes; i++) {
        if (strcmp(st->mimes[i], t->accept_mime) == 0) {
            found = 1;
            break;
        }
    }
    if (!found) {
        wl_data_offer_accept(offer, serial, "");
        printf("accept-missing mime=%s\n", t->accept_mime);
        wl_display_flush(t->display);
        return;
    }
    wl_data_offer_set_actions(offer, WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY,
                              WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY);
    wl_data_offer_accept(offer, serial, t->accept_mime);
    st->accepted = 1;
    snprintf(st->accepted_mime, MIME_LEN, "%s", t->accept_mime);
    printf("accept %s\n", t->accept_mime);
    wl_display_flush(t->display);
}

static void device_handle_motion(void *data, struct wl_data_device *device, uint32_t time,
                                 wl_fixed_t x, wl_fixed_t y) {
    (void)device;
    struct target *t = data;
    if (!t->dnd_state || t->dnd_state->role != 1) return;
    printf("motion time=%u x=%d y=%d\n", time, wl_fixed_to_int(x), wl_fixed_to_int(y));
}

static void device_handle_leave(void *data, struct wl_data_device *device) {
    (void)device;
    struct target *t = data;
    printf("leave\n");
    wl_display_flush(t->display);
    t->dnd_state = NULL;
}

static void device_handle_drop(void *data, struct wl_data_device *device) {
    (void)device;
    struct target *t = data;
    printf("drop\n");
    wl_display_flush(t->display);
    if (!t->dnd_state) {
        printf("drop-without-offer\n");
        return;
    }
    if (!t->dnd_state->accepted) {
        printf("drop-unaccepted\n");
        return;
    }
    finish_drop(t, t->dnd_state);
}

static void device_handle_selection(void *data, struct wl_data_device *device, struct wl_data_offer *offer) {
    (void)device;
    struct target *t = data;
    t->clipboard_offer = offer;
    if (!offer) return;
    struct offer_state *st = offer_state_for(t, offer, 1);
    if (st) {
        st->role = 0;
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

static void primary_offer_handle_offer(void *data, struct zwp_primary_selection_offer_v1 *offer, const char *mime) {
    (void)offer;
    struct target *t = data;
    if (!t || !mime) return;
    if (t->primary_offer.n_mimes < 8) {
        snprintf(t->primary_offer.mimes[t->primary_offer.n_mimes], MIME_LEN, "%s", mime);
        t->primary_offer.n_mimes++;
    }
    printf("primary-offer mime=%s\n", mime);
}

static const struct zwp_primary_selection_offer_v1_listener primary_offer_listener = {
    .offer = primary_offer_handle_offer,
};

static void primary_device_handle_data_offer(void *data, struct zwp_primary_selection_device_v1 *device,
                                             struct zwp_primary_selection_offer_v1 *offer) {
    (void)device;
    struct target *t = data;
    memset(&t->primary_offer, 0, sizeof(t->primary_offer));
    t->primary_offer.offer = offer;
    zwp_primary_selection_offer_v1_add_listener(offer, &primary_offer_listener, t);
}

static void primary_device_handle_selection(void *data, struct zwp_primary_selection_device_v1 *device,
                                            struct zwp_primary_selection_offer_v1 *offer) {
    (void)device;
    struct target *t = data;
    if (!offer) {
        t->primary_selected = 0;
        return;
    }
    if (t->primary_offer.offer != offer) {
        /* Selection may arrive after data_offer; keep whatever mimes arrived. */
        t->primary_offer.offer = offer;
    }
    t->primary_selected = 1;
}

static const struct zwp_primary_selection_device_v1_listener primary_device_listener = {
    .data_offer = primary_device_handle_data_offer,
    .selection = primary_device_handle_selection,
};

static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000LL + (long long)(ts.tv_nsec / 1000000LL);
}

static int run_primary_check(struct target *t) {
    if (!t->seat || !t->primary_mgr) {
        fprintf(stderr, "xdnd-target: primary check missing seat=%p primary_mgr=%p\n",
                (void *)t->seat, (void *)t->primary_mgr);
        return 4;
    }
    t->primary_dev = zwp_primary_selection_device_manager_v1_get_device(t->primary_mgr, t->seat);
    zwp_primary_selection_device_v1_add_listener(t->primary_dev, &primary_device_listener, t);
    wl_display_flush(t->display);
    const char *want = t->primary_mime ? t->primary_mime : "text/plain;charset=utf-8";
    const char *chosen = NULL;
    long long deadline = now_ms() + 3000;
    while (now_ms() < deadline) {
        wl_display_dispatch_pending(t->display);
        wl_display_flush(t->display);
        struct pollfd pfd = {.fd = wl_display_get_fd(t->display), .events = POLLIN};
        int pr = poll(&pfd, 1, 50);
        if (pr > 0) {
            if (wl_display_dispatch(t->display) < 0) break;
        }
        if (t->primary_selected && t->primary_offer.offer && t->primary_offer.n_mimes > 0) {
            for (int i = 0; i < t->primary_offer.n_mimes; i++) {
                if (strcmp(t->primary_offer.mimes[i], want) == 0) {
                    chosen = t->primary_offer.mimes[i];
                    break;
                }
            }
            if (!chosen) chosen = t->primary_offer.mimes[0];
            break;
        }
    }
    if (!chosen) {
        printf("primary-timeout selected=%d mimes=%d\n", t->primary_selected, t->primary_offer.n_mimes);
        return 6;
    }
    int fds[2];
    if (pipe(fds) != 0) return 6;
    zwp_primary_selection_offer_v1_receive(t->primary_offer.offer, chosen, fds[1]);
    close(fds[1]);
    wl_display_flush(t->display);
    uint8_t buf[MAX_DATA];
    size_t len = 0;
    struct pollfd pfd = {.fd = fds[0], .events = POLLIN | POLLHUP};
    for (;;) {
        int pr = poll(&pfd, 1, 3000);
        if (pr <= 0) {
            if (pr < 0 && errno == EINTR) continue;
            break;
        }
        ssize_t n = read(fds[0], buf + len, sizeof(buf) - len);
        if (n > 0) {
            len += (size_t)n;
            if (len >= sizeof(buf)) break;
            continue;
        }
        if (n == 0) break;
        if (errno == EINTR) continue;
        break;
    }
    close(fds[0]);
    printf("primary-data-len %zu\n", len);
    printf("primary-data-hex ");
    for (size_t i = 0; i < len; i++) printf("%02x", buf[i]);
    printf("\n");
    return 0;
}

static void xdg_wm_base_ping(void *data, struct xdg_wm_base *base, uint32_t serial) {
    (void)data;
    xdg_wm_base_pong(base, serial);
}

static const struct xdg_wm_base_listener wm_base_listener = {
    .ping = xdg_wm_base_ping,
};

static void xdg_surface_handle_configure(void *data, struct xdg_surface *surface, uint32_t serial) {
    struct target *t = data;
    xdg_surface_ack_configure(surface, serial);
    t->configured = 1;
}

static const struct xdg_surface_listener xdg_surface_listener = {
    .configure = xdg_surface_handle_configure,
};

static void xdg_toplevel_handle_configure(void *data, struct xdg_toplevel *toplevel,
                                          int32_t width, int32_t height, struct wl_array *states) {
    (void)data; (void)toplevel; (void)width; (void)height; (void)states;
}

static void xdg_toplevel_handle_close(void *data, struct xdg_toplevel *toplevel) {
    (void)data; (void)toplevel;
}

static void xdg_toplevel_handle_configure_bounds(void *data, struct xdg_toplevel *toplevel,
                                                  int32_t width, int32_t height) {
    (void)data; (void)toplevel; (void)width; (void)height;
}

static void xdg_toplevel_handle_wm_capabilities(void *data, struct xdg_toplevel *toplevel,
                                                 struct wl_array *capabilities) {
    (void)data; (void)toplevel; (void)capabilities;
}

static const struct xdg_toplevel_listener toplevel_listener = {
    .configure = xdg_toplevel_handle_configure,
    .close = xdg_toplevel_handle_close,
    .configure_bounds = xdg_toplevel_handle_configure_bounds,
    .wm_capabilities = xdg_toplevel_handle_wm_capabilities,
};

static int create_shm_buffer(struct target *t, int w, int h) {
    size_t stride = (size_t)w * 4u;
    size_t size = stride * (size_t)h;
    int fd = memfd_create("xdnd-target", MFD_CLOEXEC);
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

static void map_surface(struct target *t) {
    if (t->mapped) return;
    if (create_shm_buffer(t, 400, 200) != 0) {
        printf("buffer-failed\n");
        return;
    }
    wl_surface_attach(t->surface, t->buffer, 0, 0);
    wl_surface_damage_buffer(t->surface, 0, 0, 400, 200);
    wl_surface_commit(t->surface);
    t->mapped = 1;
    printf("mapped\n");
    fflush(stdout);
}

static void registry_handle_global(void *data, struct wl_registry *registry, uint32_t name,
                                   const char *interface, uint32_t version) {
    struct target *t = data;
    if (strcmp(interface, wl_compositor_interface.name) == 0) {
        uint32_t v = version < 4u ? version : 4u;
        t->compositor = wl_registry_bind(registry, name, &wl_compositor_interface, v);
    } else if (strcmp(interface, wl_shm_interface.name) == 0) {
        t->shm = wl_registry_bind(registry, name, &wl_shm_interface, 1u);
    } else if (strcmp(interface, wl_seat_interface.name) == 0) {
        uint32_t v = version < 3u ? version : 3u;
        t->seat = wl_registry_bind(registry, name, &wl_seat_interface, v);
    } else if (strcmp(interface, xdg_wm_base_interface.name) == 0) {
        t->wm_base = wl_registry_bind(registry, name, &xdg_wm_base_interface, 1u);
        xdg_wm_base_add_listener(t->wm_base, &wm_base_listener, t);
    } else if (strcmp(interface, wl_data_device_manager_interface.name) == 0) {
        uint32_t v = version < 3u ? version : 3u;
        t->ddm = wl_registry_bind(registry, name, &wl_data_device_manager_interface, v);
    } else if (strcmp(interface, zwp_primary_selection_device_manager_v1_interface.name) == 0) {
        t->primary_mgr = wl_registry_bind(registry, name, &zwp_primary_selection_device_manager_v1_interface, 1u);
    }
}

static void registry_handle_global_remove(void *data, struct wl_registry *registry, uint32_t name) {
    (void)data; (void)registry; (void)name;
}

static const struct wl_registry_listener registry_listener = {
    .global = registry_handle_global,
    .global_remove = registry_handle_global_remove,
};

static void print_usage(void) {
    fprintf(stderr, "usage: xdnd-target [--accept MIME] [--reject] [--primary-check] [--primary-mime MIME]\n");
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IONBF, 0);
    struct target t;
    memset(&t, 0, sizeof(t));
    t.accept_mime = "text/plain;charset=utf-8";
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--accept") == 0 && i + 1 < argc) {
            t.accept_mime = argv[++i];
        } else if (strcmp(argv[i], "--reject") == 0) {
            t.reject = 1;
        } else if (strcmp(argv[i], "--primary-check") == 0) {
            t.primary_check = 1;
        } else if (strcmp(argv[i], "--primary-mime") == 0 && i + 1 < argc) {
            t.primary_mime = argv[++i];
        } else {
            print_usage();
            return 2;
        }
    }
    t.display = wl_display_connect(NULL);
    if (!t.display) {
        fprintf(stderr, "xdnd-target: wl_display_connect failed\n");
        return 3;
    }
    t.registry = wl_display_get_registry(t.display);
    wl_registry_add_listener(t.registry, &registry_listener, &t);
    wl_display_roundtrip(t.display);
    if (t.primary_check) {
        int rc = run_primary_check(&t);
        wl_display_disconnect(t.display);
        return rc;
    }
    if (!t.compositor || !t.shm || !t.wm_base || !t.seat || !t.ddm) {
        fprintf(stderr, "xdnd-target: missing globals (compositor=%p shm=%p wm_base=%p seat=%p ddm=%p)\n",
                (void *)t.compositor, (void *)t.shm, (void *)t.wm_base, (void *)t.seat, (void *)t.ddm);
        return 4;
    }
    t.surface = wl_compositor_create_surface(t.compositor);
    t.xdg_surface = xdg_wm_base_get_xdg_surface(t.wm_base, t.surface);
    xdg_surface_add_listener(t.xdg_surface, &xdg_surface_listener, &t);
    t.toplevel = xdg_surface_get_toplevel(t.xdg_surface);
    xdg_toplevel_add_listener(t.toplevel, &toplevel_listener, &t);
    xdg_toplevel_set_title(t.toplevel, "XDND Target");
    xdg_toplevel_set_app_id(t.toplevel, "xdnd-target");
    wl_surface_commit(t.surface);
    t.data_device = wl_data_device_manager_get_data_device(t.ddm, t.seat);
    wl_data_device_add_listener(t.data_device, &device_listener, &t);
    wl_display_flush(t.display);

    while (wl_display_dispatch(t.display) != -1) {
        if (t.configured && !t.mapped) {
            map_surface(&t);
        }
    }
    fprintf(stderr, "xdnd-target: dispatch ended: %s\n", strerror(errno));
    return 5;
}
