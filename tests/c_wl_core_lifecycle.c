// ASan/UBSan harness: vein_wl_core display lifecycle, globals, outputs.
//
// Exercises display create/destroy/double-destroy, stale disp_id rejection,
// MAX_DISPLAYS saturation and slot reuse, display fd validity, add_socket_auto
// in a temporary XDG_RUNTIME_DIR (removed on exit), global create/destroy and
// wire advertisement/removal, and output globals with scale/HDR + remove/re-add.
#define _GNU_SOURCE
#include "vein_abi.h"
#include "vein_wl_protocols.gen.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAX_DISPLAYS_EXPECTED 16u

static void fail_check(const char *expr, const char *file, int line) {
    fprintf(stderr, "FAIL %s:%d: %s\n", file, line, expr);
    exit(1);
}
#define CHECK(x) ((x) ? (void)0 : fail_check(#x, __FILE__, __LINE__))

static int count_open_fds(void) {
    DIR *d = opendir("/proc/self/fd");
    if (!d) return -1;
    int n = 0;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
        n++;
    }
    closedir(d);
    return n;
}

/* ---------- temporary XDG_RUNTIME_DIR cleanup ---------- */
static char g_runtime_dir[512];
static int g_runtime_cleaned = 0;

static void cleanup_runtime_dir(void) {
    if (g_runtime_dir[0] == '\0' || g_runtime_cleaned) return;
    DIR *d = opendir(g_runtime_dir);
    if (d) {
        struct dirent *e;
        while ((e = readdir(d)) != NULL) {
            if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
            char path[700];
            snprintf(path, sizeof(path), "%s/%s", g_runtime_dir, e->d_name);
            unlink(path);
        }
        closedir(d);
    }
    rmdir(g_runtime_dir);
    g_runtime_cleaned = 1;
}

/* ---------- minimal Wayland wire client ---------- */
typedef struct {
    int fd;
    uint8_t buf[65536];
    size_t len;
    size_t pos;
    uint32_t next_id;
} WClient;

typedef struct {
    uint32_t obj;
    uint32_t opcode;
    uint32_t size;
    const uint8_t *payload;
    uint32_t payload_len;
} WMsg;

typedef struct {
    uint32_t name;
    uint32_t version;
    char iface[128];
} GDesc;

static uint32_t rd_u32(const uint8_t *p) {
    uint32_t v;
    memcpy(&v, p, 4);
    return v;
}
static int32_t rd_i32(const uint8_t *p) {
    int32_t v;
    memcpy(&v, p, 4);
    return v;
}
static void wr_u32(uint8_t *p, uint32_t v) { memcpy(p, &v, 4); }

static int wdrain(WClient *c, int timeout_ms) {
    struct pollfd p = { .fd = c->fd, .events = POLLIN, .revents = 0 };
    int pr = poll(&p, 1, timeout_ms);
    if (pr <= 0) return 0;
    int total = 0;
    for (;;) {
        if (c->len >= sizeof(c->buf)) break;
        ssize_t n = recv(c->fd, c->buf + c->len, sizeof(c->buf) - c->len, MSG_DONTWAIT);
        if (n > 0) {
            c->len += (size_t)n;
            total += (int)n;
            continue;
        }
        if (n == 0) break;
        if (errno == EINTR) continue;
        break;
    }
    return total;
}

static int wnext(WClient *c, WMsg *m) {
    if (c->pos == c->len) {
        c->pos = 0;
        c->len = 0;
        return 0;
    }
    if (c->len - c->pos < 8) return 0;
    const uint8_t *p = c->buf + c->pos;
    uint32_t obj = rd_u32(p);
    uint32_t szop = rd_u32(p + 4);
    uint32_t size = szop >> 16;
    uint32_t opcode = szop & 0xFFFFu;
    if (size < 8 || (size & 3u) != 0 || (size_t)size > c->len - c->pos) return -1;
    m->obj = obj;
    m->opcode = opcode;
    m->size = size;
    m->payload = p + 8;
    m->payload_len = size - 8;
    c->pos += size;
    return 1;
}

static void wsend(WClient *c, const uint8_t *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = send(c->fd, buf + off, len - off, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            CHECK(0 && "send failed");
        }
        off += (size_t)n;
    }
}

static int payload_get_string(const WMsg *m, size_t *off, char *out, size_t cap) {
    if (*off + 4 > m->payload_len) return -1;
    uint32_t slen = rd_u32(m->payload + *off);
    *off += 4;
    if (slen == 0) {
        if (cap) out[0] = '\0';
        return 0;
    }
    size_t padded = (slen + 3u) & ~3u;
    if (*off + padded > m->payload_len) return -1;
    size_t cp = (size_t)slen - 1u;
    if (cp >= cap) cp = cap - 1u;
    memcpy(out, m->payload + *off, cp);
    out[cp] = '\0';
    *off += padded;
    return (int)cp;
}

static size_t put_get_registry(uint8_t *b, uint32_t reg_id) {
    wr_u32(b + 0, 1u);
    wr_u32(b + 4, (12u << 16) | 1u);
    wr_u32(b + 8, reg_id);
    return 12;
}
static size_t put_sync(uint8_t *b, uint32_t cb_id) {
    wr_u32(b + 0, 1u);
    wr_u32(b + 4, (12u << 16) | 0u);
    wr_u32(b + 8, cb_id);
    return 12;
}
static size_t put_registry_bind(uint8_t *b, uint32_t reg_id, uint32_t name,
                                const char *iface, uint32_t version, uint32_t new_id) {
    size_t ilen = strlen(iface) + 1u;
    size_t padded = (ilen + 3u) & ~3u;
    size_t size = 8 + 4 + 4 + padded + 4 + 4;
    wr_u32(b + 0, reg_id);
    wr_u32(b + 4, (uint32_t)(size << 16) | 0u);
    size_t off = 8;
    wr_u32(b + off, name); off += 4;
    wr_u32(b + off, (uint32_t)ilen); off += 4;
    memcpy(b + off, iface, ilen);
    memset(b + off + ilen, 0, padded - ilen);
    off += padded;
    wr_u32(b + off, version); off += 4;
    wr_u32(b + off, new_id); off += 4;
    return off;
}

/* Collect wl_registry.global events until wl_callback.done arrives. */
static int collect_globals(uint64_t disp, WClient *c, uint32_t reg_id, uint32_t sync_id,
                           GDesc *out, int max, int *count) {
    *count = 0;
    int done = 0;
    for (int attempt = 0; attempt < 50 && !done; attempt++) {
        vein_wl_dispatch_once(disp, 5);
        wdrain(c, 20);
        for (;;) {
            WMsg m;
            int r = wnext(c, &m);
            CHECK(r >= 0);
            if (r == 0) break;
            if (m.obj == reg_id && m.opcode == 0) {
                if (m.payload_len < 8) continue;
                uint32_t gname = rd_u32(m.payload);
                size_t off = 4;
                char iface[128];
                if (payload_get_string(&m, &off, iface, sizeof(iface)) < 0) continue;
                if (off + 4 > m.payload_len) continue;
                uint32_t ver = rd_u32(m.payload + off);
                if (*count < max) {
                    out[*count].name = gname;
                    out[*count].version = ver;
                    snprintf(out[*count].iface, sizeof(out[*count].iface), "%s", iface);
                    (*count)++;
                }
            } else if (m.obj == sync_id && m.opcode == 0) {
                done = 1;
            }
        }
    }
    return done;
}

static uint32_t find_global(const GDesc *gs, int count, const char *iface) {
    for (int i = 0; i < count; i++) {
        if (strcmp(gs[i].iface, iface) == 0) return gs[i].name;
    }
    return 0;
}

static void close_client(uint64_t cid, int peer_fd) {
    vein_wl_client_destroy(cid);
    close(peer_fd);
}

/* ---------- 1. display lifecycle ---------- */
static void test_display_lifecycle(void) {
    uint64_t d1 = vein_wl_display_create();
    CHECK(d1 != 0);
    int fd = vein_wl_display_get_fd(d1);
    CHECK(fd >= 0);
    CHECK(fcntl(fd, F_GETFD) != -1);
    CHECK(vein_wl_display_get_fd(0) == -1);
    CHECK(vein_wl_display_get_fd(UINT64_MAX) == -1);
    CHECK(vein_wl_display_add_socket(0, "nope") == -1);
    CHECK(vein_wl_display_add_socket(d1, NULL) == -1);
    uint8_t buf[128];
    CHECK(vein_wl_display_add_socket_auto(d1, NULL, sizeof(buf)) == -1);
    CHECK(vein_wl_display_add_socket_auto(d1, buf, 0) == -1);
    CHECK(vein_wl_display_add_socket_auto(0, buf, sizeof(buf)) == -1);

    vein_wl_display_destroy(d1);
    vein_wl_display_destroy(d1); // double destroy must be a no-op
    CHECK(vein_wl_display_get_fd(d1) == -1);
    CHECK(vein_wl_display_add_socket(d1, "nope") == -1);
    CHECK(vein_wl_global_create(0, VEIN_IFACE_wl_compositor, 1, 0, 0) == 0);
    CHECK(vein_wl_global_create(d1, VEIN_IFACE_wl_compositor, 1, 0, 0) == 0);

    // MAX_DISPLAYS (16) saturation + slot reuse after destroy.
    uint64_t ids[MAX_DISPLAYS_EXPECTED];
    for (uint32_t i = 0; i < MAX_DISPLAYS_EXPECTED; i++) {
        ids[i] = vein_wl_display_create();
        CHECK(ids[i] != 0);
        for (uint32_t j = 0; j < i; j++) CHECK(ids[j] != ids[i]);
    }
    CHECK(vein_wl_display_create() == 0);

    uint64_t stale = ids[5];
    uint32_t stale_idx = (uint32_t)(stale & 0xFFFFFFFFu);
    vein_wl_display_destroy(stale);
    vein_wl_display_destroy(stale); // double destroy
    CHECK(vein_wl_display_get_fd(stale) == -1);
    CHECK(vein_wl_display_add_socket(stale, "stale") == -1);
    CHECK(vein_wl_client_create_fd(stale, -1, VEIN_CLIENT_CAP_DEFAULT) == 0);

    uint64_t reused = vein_wl_display_create();
    CHECK(reused != 0);
    CHECK(reused != stale);
    CHECK((uint32_t)(reused & 0xFFFFFFFFu) == stale_idx);
    CHECK((uint32_t)(reused >> 32) > (uint32_t)(stale >> 32));
    CHECK(vein_wl_display_create() == 0); // still saturated

    for (uint32_t i = 0; i < MAX_DISPLAYS_EXPECTED; i++) {
        if (i == 5) continue;
        vein_wl_display_destroy(ids[i]);
    }
    vein_wl_display_destroy(reused);
}

/* ---------- 2. add_socket_auto in temp XDG_RUNTIME_DIR ---------- */
static void test_socket_auto(void) {
    const char *old_xdg = getenv("XDG_RUNTIME_DIR");
    char *old_copy = old_xdg ? strdup(old_xdg) : NULL;
    CHECK(old_xdg == NULL || old_copy != NULL);

    char tmpl[] = "/tmp/vein-wl-lifecycle-XXXXXX";
    char *dir = mkdtemp(tmpl);
    CHECK(dir != NULL);
    CHECK(chmod(dir, 0700) == 0);
    snprintf(g_runtime_dir, sizeof(g_runtime_dir), "%s", dir);
    g_runtime_cleaned = 0;
    CHECK(setenv("XDG_RUNTIME_DIR", g_runtime_dir, 1) == 0);

    uint64_t ds = vein_wl_display_create();
    CHECK(ds != 0);
    uint8_t name[128];
    memset(name, 0, sizeof(name));
    int32_t len = vein_wl_display_add_socket_auto(ds, name, sizeof(name));
    CHECK(len > 0);
    CHECK((size_t)len == strlen((const char *)name));
    CHECK(name[len] == '\0');
    CHECK(name[0] != '/');
    char path[700];
    snprintf(path, sizeof(path), "%s/%s", g_runtime_dir, (const char *)name);
    struct stat st;
    CHECK(stat(path, &st) == 0);
    CHECK(S_ISSOCK(st.st_mode));

    vein_wl_display_destroy(ds);
    cleanup_runtime_dir();
    CHECK(access(g_runtime_dir, F_OK) != 0);

    if (old_copy) {
        CHECK(setenv("XDG_RUNTIME_DIR", old_copy, 1) == 0);
        free(old_copy);
    } else {
        unsetenv("XDG_RUNTIME_DIR");
    }
}

/* ---------- 3. globals create/destroy/invalid + wire registry ---------- */
static void test_globals(void) {
    uint64_t d = vein_wl_display_create();
    CHECK(d != 0);
    uint32_t g_comp = vein_wl_global_create(d, VEIN_IFACE_wl_compositor, 7, 0, 0);
    CHECK(g_comp != 0);
    uint32_t g_seat = vein_wl_global_create(d, VEIN_IFACE_wl_seat, 999, 0, 0);
    CHECK(g_seat != 0);
    CHECK(g_seat != g_comp);
    CHECK(vein_wl_global_create(d, VEIN_WL_IFACE_COUNT, 1, 0, 0) == 0);
    CHECK(vein_wl_global_create(d, 0xFFFFFFFFu, 1, 0, 0) == 0);

    int sv[2];
    CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
    uint64_t cid = vein_wl_client_create_fd(d, sv[0], VEIN_CLIENT_CAP_DEFAULT);
    CHECK(cid != 0);
    WClient c = { .fd = sv[1], .next_id = 2 };

    uint8_t req[128];
    size_t off = 0;
    off += put_get_registry(req + off, 2);
    off += put_sync(req + off, 3);
    wsend(&c, req, off);

    GDesc gs[32];
    int gc = 0;
    CHECK(collect_globals(d, &c, 2, 3, gs, 32, &gc));
    uint32_t comp_name = 0;
    uint32_t comp_ver = 0;
    uint32_t seat_name = 0;
    uint32_t seat_ver = 0;
    for (int i = 0; i < gc; i++) {
        if (strcmp(gs[i].iface, "wl_compositor") == 0) {
            comp_name = gs[i].name;
            comp_ver = gs[i].version;
        }
        if (strcmp(gs[i].iface, "wl_seat") == 0) {
            seat_name = gs[i].name;
            seat_ver = gs[i].version;
        }
    }
    CHECK(comp_name != 0);
    CHECK(comp_ver == 7u);      // requested 7, max is 7
    CHECK(seat_name != 0);
    CHECK(seat_ver == 11u);     // requested 999, clamped to max 11

    // Destroy compositor global; existing registry must see global_remove.
    vein_wl_global_destroy(d, g_comp);
    vein_wl_global_destroy(d, g_comp); // double destroy no-op
    vein_wl_global_destroy(d, 0);
    vein_wl_global_destroy(d, 999999);
    vein_wl_flush_clients(d);

    int saw_remove = 0;
    for (int attempt = 0; attempt < 30 && !saw_remove; attempt++) {
        wdrain(&c, 20);
        for (;;) {
            WMsg m;
            int r = wnext(&c, &m);
            CHECK(r >= 0);
            if (r == 0) break;
            if (m.obj == 2 && m.opcode == 1 && m.payload_len >= 4 &&
                rd_u32(m.payload) == comp_name) {
                saw_remove = 1;
            }
        }
    }
    CHECK(saw_remove);

    // Slot reuse of the destroyed global slot.
    uint32_t g_shm = vein_wl_global_create(d, VEIN_IFACE_wl_shm, 3, 0, 0);
    CHECK(g_shm != 0);
    CHECK(g_shm == g_comp);

    close_client(cid, sv[1]);
    vein_wl_global_destroy(d, g_seat);
    vein_wl_global_destroy(d, g_shm);
    vein_wl_display_destroy(d);
}

/* ---------- 4. output global + scale/hdr + remove/re-add ---------- */
typedef struct {
    int saw_geometry, saw_mode, saw_done, saw_scale, saw_name, saw_desc;
    int32_t x, y, pw, ph, transform;
    uint32_t mode_flags, w, h;
    int32_t refresh, scale;
    char make[64], model[64], name[128], desc[128];
} OutputEvents;

static void parse_output_msg(const WMsg *m, OutputEvents *ev) {
    if (m->opcode == 0 && m->payload_len >= 20) {
        size_t off = 0;
        ev->x = rd_i32(m->payload + 0);
        ev->y = rd_i32(m->payload + 4);
        ev->pw = rd_i32(m->payload + 8);
        ev->ph = rd_i32(m->payload + 12);
        off = 20; // x,y,pw,ph,subpixel
        if (payload_get_string(m, &off, ev->make, sizeof(ev->make)) < 0) return;
        if (payload_get_string(m, &off, ev->model, sizeof(ev->model)) < 0) return;
        if (off + 4 > m->payload_len) return;
        ev->transform = rd_i32(m->payload + off);
        ev->saw_geometry = 1;
    } else if (m->opcode == 1 && m->payload_len >= 16) {
        ev->mode_flags = rd_u32(m->payload + 0);
        ev->w = rd_u32(m->payload + 4);
        ev->h = rd_u32(m->payload + 8);
        ev->refresh = rd_i32(m->payload + 12);
        ev->saw_mode = 1;
    } else if (m->opcode == 2) {
        ev->saw_done = 1;
    } else if (m->opcode == 3 && m->payload_len >= 4) {
        ev->scale = rd_i32(m->payload + 0);
        ev->saw_scale = 1;
    } else if (m->opcode == 4 && m->payload_len >= 4) {
        size_t off = 0;
        if (payload_get_string(m, &off, ev->name, sizeof(ev->name)) >= 0) ev->saw_name = 1;
    } else if (m->opcode == 5 && m->payload_len >= 4) {
        size_t off = 0;
        if (payload_get_string(m, &off, ev->desc, sizeof(ev->desc)) >= 0) ev->saw_desc = 1;
    }
}

static void probe_output(uint64_t d, OutputEvents *ev) {
    memset(ev, 0, sizeof(*ev));
    int sv[2];
    CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
    uint64_t cid = vein_wl_client_create_fd(d, sv[0], VEIN_CLIENT_CAP_DEFAULT);
    CHECK(cid != 0);
    WClient c = { .fd = sv[1], .next_id = 2 };
    uint8_t req[512];
    size_t off = 0;
    off += put_get_registry(req + off, 2);
    off += put_sync(req + off, 3);
    wsend(&c, req, off);
    GDesc gs[32];
    int gc = 0;
    CHECK(collect_globals(d, &c, 2, 3, gs, 32, &gc));
    uint32_t oname = find_global(gs, gc, "wl_output");
    CHECK(oname != 0);

    off = put_registry_bind(req, 2, oname, "wl_output", 4, 4);
    wsend(&c, req, off);
    for (int attempt = 0; attempt < 50 && !ev->saw_done; attempt++) {
        vein_wl_dispatch_once(d, 5);
        wdrain(&c, 20);
        for (;;) {
            WMsg m;
            int r = wnext(&c, &m);
            CHECK(r >= 0);
            if (r == 0) break;
            if (m.obj == 4) parse_output_msg(&m, ev);
        }
    }
    CHECK(ev->saw_done);
    close_client(cid, sv[1]);
}

static void test_outputs(void) {
    uint64_t d = vein_wl_display_create();
    CHECK(d != 0);
    vein_wl_set_default_output(d, 2560, 1440, 120000);

    // invalid calls are ignored/rejected
    CHECK(vein_wl_add_output_global(0, 0xAA, 0, 0, 1920, 1080, 60000, 500, 300, "X", "X") == 0);
    CHECK(vein_wl_add_output_global(d, 0, 0, 0, 1920, 1080, 60000, 500, 300, "X", "X") == 0);
    vein_wl_set_output_scale(0, 0xAA, 2);
    vein_wl_set_output_scale(d, 0, 2);
    vein_wl_set_output_scale(d, 0xDEAD, 2);
    vein_wl_set_output_hdr(0, 0xAA, 1);
    vein_wl_set_output_hdr(d, 0, 1);
    vein_wl_set_output_hdr(d, 0xDEAD, 1);

    uint64_t g1 = vein_wl_add_output_global(d, 0xAA, 10, 20, 1920, 1080, 60000,
                                            508, 286, "DP-1", "Dell Test");
    CHECK(g1 != 0);
    // re-adding same output_id returns same global and updates descriptor
    uint64_t g1b = vein_wl_add_output_global(d, 0xAA, 11, 22, 2560, 1440, 120000,
                                             600, 340, "DP-1", "Dell Test v2");
    CHECK(g1b == g1);

    OutputEvents ev;
    probe_output(d, &ev);
    CHECK(ev.saw_geometry);
    CHECK(ev.saw_mode);
    CHECK(ev.saw_scale);
    CHECK(ev.saw_name);
    CHECK(ev.saw_desc);
    CHECK(ev.saw_done);
    CHECK(ev.saw_geometry && ev.x == 11 && ev.y == 22);
    CHECK(ev.pw == 600 && ev.ph == 340);
    CHECK(ev.saw_geometry && ev.transform == 0);
    CHECK(strcmp(ev.make, "Vein") == 0);
    CHECK(strcmp(ev.model, "DP-1") == 0);
    CHECK(ev.saw_mode && ev.w == 2560 && ev.h == 1440 && ev.refresh == 120000);
    CHECK(ev.saw_scale && ev.scale == 1);
    CHECK(ev.saw_name && strcmp(ev.name, "DP-1") == 0);
    CHECK(ev.saw_desc && strcmp(ev.desc, "Dell Test v2") == 0);

    vein_wl_set_output_scale(d, 0xAA, 3);
    vein_wl_set_output_hdr(d, 0xAA, 1);
    probe_output(d, &ev);
    CHECK(ev.saw_scale && ev.scale == 3);

    // Scale <= 0 clamps to 1.
    vein_wl_set_output_scale(d, 0xAA, 0);
    probe_output(d, &ev);
    CHECK(ev.saw_scale && ev.scale == 1);
    vein_wl_set_output_scale(d, 0xAA, 3);

    // Remove global and re-add: descriptor (scale) survives, geometry updates.
    vein_wl_global_destroy(d, (uint32_t)g1);
    vein_wl_global_destroy(d, (uint32_t)g1); // double destroy
    uint64_t g2 = vein_wl_add_output_global(d, 0xAA, 0, 0, 1280, 720, 60000,
                                            400, 225, "DP-1", "Dell Readded");
    CHECK(g2 != 0);
    probe_output(d, &ev);
    CHECK(ev.saw_geometry && ev.x == 0 && ev.y == 0);
    CHECK(ev.w == 1280 && ev.h == 720 && ev.refresh == 60000);
    CHECK(ev.pw == 400 && ev.ph == 225);
    CHECK(ev.saw_name && strcmp(ev.name, "DP-1") == 0);
    CHECK(ev.saw_desc && strcmp(ev.desc, "Dell Readded") == 0);
    CHECK(ev.saw_scale && ev.scale == 3); // preserved across remove/re-add

    vein_wl_display_destroy(d);
}

/* ---------- 5. HDR output descriptor observed through wp_color_manager_v1 ---------- */
static void test_color_hdr(void) {
    uint64_t d = vein_wl_display_create();
    CHECK(d != 0);
    uint64_t gid = vein_wl_add_output_global(d, 0x42, 0, 0, 1920, 1080, 60000,
                                             500, 300, "HDMI-1", "HDR Panel");
    CHECK(gid != 0);
    vein_wl_set_output_scale(d, 0x42, 2);
    vein_wl_set_output_hdr(d, 0x42, 1);
    uint32_t g_cm = vein_wl_global_create(d, VEIN_IFACE_wp_color_manager_v1, 3, 0, 0);
    CHECK(g_cm != 0);

    int sv[2];
    CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
    uint64_t cid = vein_wl_client_create_fd(d, sv[0], VEIN_CLIENT_CAP_DEFAULT);
    CHECK(cid != 0);
    WClient c = { .fd = sv[1], .next_id = 2 };
    uint8_t req[512];
    size_t off = 0;
    off += put_get_registry(req + off, 2);
    off += put_sync(req + off, 3);
    wsend(&c, req, off);
    GDesc gs[32];
    int gc = 0;
    CHECK(collect_globals(d, &c, 2, 3, gs, 32, &gc));
    uint32_t oname = find_global(gs, gc, "wl_output");
    uint32_t cmname = find_global(gs, gc, "wp_color_manager_v1");
    CHECK(oname != 0);
    CHECK(cmname != 0);

    off = 0;
    off += put_registry_bind(req + off, 2, oname, "wl_output", 4, 4);
    off += put_registry_bind(req + off, 2, cmname, "wp_color_manager_v1", 3, 5);
    wsend(&c, req, off);

    // Fetch bind-time advertisements (output + color manager supported_*).
    for (int i = 0; i < 10; i++) {
        vein_wl_dispatch_once(d, 5);
        wdrain(&c, 10);
        for (;;) {
            WMsg m;
            int r = wnext(&c, &m);
            CHECK(r >= 0);
            if (r == 0) break;
        }
    }

    // wp_color_manager_v1.get_output(new_id=6, wl_output=4)
    wr_u32(req + 0, 5u);
    wr_u32(req + 4, (16u << 16) | 1u);
    wr_u32(req + 8, 6u);
    wr_u32(req + 12, 4u);
    wsend(&c, req, 16);
    for (int i = 0; i < 5; i++) vein_wl_dispatch_once(d, 5);
    wdrain(&c, 10);
    for (;;) {
        WMsg m;
        int r = wnext(&c, &m);
        CHECK(r >= 0);
        if (r == 0) break;
    }

    // wp_color_management_output_v1.get_image_description(new_id=7)
    wr_u32(req + 0, 6u);
    wr_u32(req + 4, (12u << 16) | 1u);
    wr_u32(req + 8, 7u);
    wsend(&c, req, 12);
    uint32_t hdr_lo = 0, hdr_hi = 0xFFFFFFFFu;
    int saw_ready = 0;
    for (int attempt = 0; attempt < 50 && !saw_ready; attempt++) {
        vein_wl_dispatch_once(d, 5);
        wdrain(&c, 20);
        for (;;) {
            WMsg m;
            int r = wnext(&c, &m);
            CHECK(r >= 0);
            if (r == 0) break;
            if (m.obj == 7 && m.opcode == 2 && m.payload_len >= 8) {
                hdr_hi = rd_u32(m.payload);
                hdr_lo = rd_u32(m.payload + 4);
                saw_ready = 1;
            }
        }
    }
    CHECK(saw_ready);
    CHECK(hdr_hi == 0u);
    CHECK(hdr_lo == 2u); // VEIN_COLOR_ID_HDR

    // Disable HDR and fetch a second description (new_id=8): SDR identity = 1.
    vein_wl_set_output_hdr(d, 0x42, 0);
    wr_u32(req + 0, 6u);
    wr_u32(req + 4, (12u << 16) | 1u);
    wr_u32(req + 8, 8u);
    wsend(&c, req, 12);
    uint32_t sdr_lo = 0, sdr_hi = 0xFFFFFFFFu;
    saw_ready = 0;
    for (int attempt = 0; attempt < 50 && !saw_ready; attempt++) {
        vein_wl_dispatch_once(d, 5);
        wdrain(&c, 20);
        for (;;) {
            WMsg m;
            int r = wnext(&c, &m);
            CHECK(r >= 0);
            if (r == 0) break;
            if (m.obj == 8 && m.opcode == 2 && m.payload_len >= 8) {
                sdr_hi = rd_u32(m.payload);
                sdr_lo = rd_u32(m.payload + 4);
                saw_ready = 1;
            }
        }
    }
    CHECK(saw_ready);
    CHECK(sdr_hi == 0u);
    CHECK(sdr_lo == 1u); // VEIN_COLOR_ID_SDR

    close_client(cid, sv[1]);
    vein_wl_global_destroy(d, (uint32_t)gid);
    vein_wl_global_destroy(d, g_cm);
    vein_wl_display_destroy(d);
}

int main(void) {
    int base_fds = count_open_fds();
    CHECK(base_fds > 0);
    atexit(cleanup_runtime_dir);

    test_display_lifecycle();
    test_socket_auto();
    test_globals();
    test_outputs();
    test_color_hdr();

    int end_fds = count_open_fds();
    if (end_fds != base_fds) {
        fprintf(stderr, "FD leak: before=%d after=%d\n", base_fds, end_fds);
    }
    CHECK(end_fds == base_fds);
    printf("c_wl_core_lifecycle: ok\n");
    return 0;
}
