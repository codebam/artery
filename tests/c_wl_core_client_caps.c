// ASan/UBSan harness: vein_wl_core client creation, credentials, caps and
// global visibility filtering over an AF_UNIX socketpair Wayland wire client.
//
// Verifies actual wire bytes: registry global advertisements per cap mask,
// authorized binds, and blind-bind rejection that disconnects unauthorized
// clients (error event on the wire + EOF + server-side disconnect event).
#define _GNU_SOURCE
#include "vein_abi.h"
#include "vein_wl_protocols.gen.h"

#include <dirent.h>
#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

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

/* ---------- minimal Wayland wire client ---------- */
typedef struct {
    int fd;
    uint8_t buf[65536];
    size_t len;
    size_t pos;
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

static void pump_n(uint64_t disp, int n) {
    for (int i = 0; i < n; i++) vein_wl_dispatch_once(disp, 5);
}

static int collect_globals(uint64_t disp, WClient *c, uint32_t reg_id, uint32_t sync_id,
                           GDesc *out, int max, int *count) {
    *count = 0;
    int done = 0;
    for (int attempt = 0; attempt < 60 && !done; attempt++) {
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

static void check_global_set(const GDesc *gs, int count, const char *const *expected, int expected_n) {
    CHECK(count == expected_n);
    for (int i = 0; i < expected_n; i++) {
        CHECK(find_global(gs, count, expected[i]) != 0);
    }
    for (int i = 0; i < count; i++) {
        int found = 0;
        for (int j = 0; j < expected_n; j++) {
            if (strcmp(gs[i].iface, expected[j]) == 0) found = 1;
        }
        CHECK(found);
    }
}

static int pop_find_event(uint64_t disp, uint32_t kind, uint64_t client_id,
                          uint32_t *out_iface, uint32_t *out_version) {
    VeinWlEvent ev;
    uint8_t payload[512];
    int found = 0;
    while (vein_wl_pop_event(disp, &ev, payload, sizeof(payload)) > 0) {
        if (ev.kind == kind && (client_id == 0 || ev.client_id == client_id)) {
            found++;
            if (out_iface) *out_iface = ev.iface_idx;
            if (out_version) *out_version = ev.version;
        }
    }
    return found;
}

static uint64_t make_client(uint64_t disp, uint32_t caps, WClient *c) {
    int sv[2];
    CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
    uint64_t cid = vein_wl_client_create_fd(disp, sv[0], caps);
    CHECK(cid != 0);
    memset(c, 0, sizeof(*c));
    c->fd = sv[1];
    return cid;
}

static void check_creds(uint64_t cid, uint32_t caps) {
    VeinClientCreds cr;
    memset(&cr, 0xA5, sizeof(cr));
    CHECK(vein_wl_client_get_creds(cid, &cr) == 0);
    CHECK(cr.cap_mask == caps);
    CHECK(cr.pid == (int32_t)getpid());
    CHECK(cr.uid == (uint32_t)getuid());
    CHECK(cr.gid == (uint32_t)getgid());
}

static void expect_bind_rejected(uint64_t disp, WClient *c, uint64_t cid, uint32_t reg_id,
                                 uint32_t global_name, const char *iface, uint32_t version,
                                 uint32_t new_id) {
    uint8_t req[256];
    size_t off = put_registry_bind(req, reg_id, global_name, iface, version, new_id);
    wsend(c, req, off);
    pump_n(disp, 12);

    int saw_error = 0;
    uint32_t err_obj = 0;
    char msg[256];
    msg[0] = '\0';
    for (int attempt = 0; attempt < 40 && !saw_error; attempt++) {
        wdrain(c, 20);
        for (;;) {
            WMsg m;
            int r = wnext(c, &m);
            CHECK(r >= 0);
            if (r == 0) break;
            if (m.obj == 1 && m.opcode == 0 && m.payload_len >= 8) {
                err_obj = rd_u32(m.payload);
                size_t o = 8;
                if (payload_get_string(&m, &o, msg, sizeof(msg)) < 0) continue;
                saw_error = 1;
            }
        }
    }
    CHECK(saw_error);
    CHECK(err_obj == reg_id);
    CHECK(strstr(msg, iface) != NULL);
    CHECK(strstr(msg, "unavailable") != NULL || strstr(msg, "unauthorized global bind") != NULL);

    // Server must close the connection after posting the error.
    int eof = 0;
    for (int attempt = 0; attempt < 60 && !eof; attempt++) {
        struct pollfd p = { .fd = c->fd, .events = POLLIN, .revents = 0 };
        int pr = poll(&p, 1, 10);
        if (pr <= 0) continue;
        uint8_t tmp[256];
        ssize_t n = recv(c->fd, tmp, sizeof(tmp), MSG_DONTWAIT);
        if (n > 0) continue; // trailing bytes; keep draining
        if (n == 0) {
            eof = 1;
        } else if (errno == ECONNRESET) {
            eof = 1;
        } else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
            break;
        }
    }
    CHECK(eof);

    VeinClientCreds cr;
    CHECK(vein_wl_client_get_creds(cid, &cr) == -1);
    uint32_t iface_idx = 0, ver = 0;
    CHECK(pop_find_event(disp, VEIN_WL_EV_CLIENT_DISCONNECT, cid, &iface_idx, &ver) >= 1);
}

int main(void) {
    int base_fds = count_open_fds();
    CHECK(base_fds > 0);

    uint64_t d = vein_wl_display_create();
    CHECK(d != 0);
    CHECK(vein_wl_shm_init(d) == 0); // wl_shm global (must be visible to all caps)
    uint32_t g_comp = vein_wl_global_create(d, VEIN_IFACE_wl_compositor, 7, 0, 0);
    uint32_t g_xwl = vein_wl_global_create(d, VEIN_IFACE_xwayland_shell_v1, 1,
                                           VEIN_CLIENT_CAP_XWAYLAND, 0);
    uint32_t g_lock = vein_wl_global_create(d, VEIN_IFACE_ext_session_lock_manager_v1, 1,
                                            0, VEIN_CLIENT_CAP_SANDBOXED);
    uint32_t g_combo = vein_wl_global_create(d, VEIN_IFACE_wl_seat, 11,
                                             VEIN_CLIENT_CAP_XWAYLAND, VEIN_CLIENT_CAP_SANDBOXED);
    CHECK(g_comp != 0 && g_xwl != 0 && g_lock != 0 && g_combo != 0);

    // Invalid fd / invalid ids.
    CHECK(vein_wl_client_create_fd(d, -1, VEIN_CLIENT_CAP_DEFAULT) == 0);
    CHECK(vein_wl_client_create_fd(0, -1, VEIN_CLIENT_CAP_DEFAULT) == 0);
    VeinClientCreds cr;
    CHECK(vein_wl_client_get_creds(0, &cr) == -1);
    CHECK(vein_wl_client_get_creds(UINT64_MAX, &cr) == -1);
    vein_wl_client_set_caps(0, VEIN_CLIENT_CAP_SANDBOXED);
    vein_wl_client_set_caps(UINT64_MAX, VEIN_CLIENT_CAP_SANDBOXED);
    vein_wl_client_destroy(0);
    vein_wl_client_destroy(UINT64_MAX);

    static const char *const set_default[] = {
        "wl_shm", "wl_compositor", "ext_session_lock_manager_v1",
    };
    static const char *const set_xwl[] = {
        "wl_shm", "wl_compositor", "xwayland_shell_v1",
        "ext_session_lock_manager_v1", "wl_seat",
    };
    static const char *const set_sandboxed[] = {
        "wl_shm", "wl_compositor",
    };

    uint32_t xwl_global_name = 0;
    uint32_t lock_global_name = 0;
    uint32_t comp_global_name = 0;

    // ---- Client A: DEFAULT -> set_caps(XWAYLAND) -> set_caps(SANDBOXED) ----
    WClient ca;
    uint64_t cid_a = make_client(d, VEIN_CLIENT_CAP_DEFAULT, &ca);
    check_creds(cid_a, VEIN_CLIENT_CAP_DEFAULT);
    CHECK(pop_find_event(d, VEIN_WL_EV_CLIENT_CONNECT, cid_a, NULL, NULL) >= 1);
    CHECK(vein_wl_client_get_creds(cid_a, NULL) == -1);

    uint8_t req[512];
    size_t off = 0;
    off += put_get_registry(req + off, 2);
    off += put_sync(req + off, 3);
    wsend(&ca, req, off);
    GDesc gs[32];
    int gc = 0;
    CHECK(collect_globals(d, &ca, 2, 3, gs, 32, &gc));
    check_global_set(gs, gc, set_default, 3);
    comp_global_name = find_global(gs, gc, "wl_compositor");
    lock_global_name = find_global(gs, gc, "ext_session_lock_manager_v1");
    CHECK(comp_global_name != 0 && lock_global_name != 0);

    // Authorized bind of a visible global succeeds (no wire error, server event).
    off = put_registry_bind(req, 2, comp_global_name, "wl_compositor", 7, 4);
    wsend(&ca, req, off);
    pump_n(d, 6);
    CHECK(wdrain(&ca, 30) == 0);
    uint32_t bind_iface = 0, bind_ver = 0;
    CHECK(pop_find_event(d, VEIN_WL_EV_GLOBAL_BIND, cid_a, &bind_iface, &bind_ver) >= 1);
    CHECK(bind_iface == VEIN_IFACE_wl_compositor);
    CHECK(bind_ver == 7u);

    // Dynamic caps update to XWAYLAND changes the visible registry set.
    vein_wl_client_set_caps(cid_a, VEIN_CLIENT_CAP_XWAYLAND);
    check_creds(cid_a, VEIN_CLIENT_CAP_XWAYLAND);
    off = 0;
    off += put_get_registry(req + off, 5);
    off += put_sync(req + off, 6);
    wsend(&ca, req, off);
    CHECK(collect_globals(d, &ca, 5, 6, gs, 32, &gc));
    check_global_set(gs, gc, set_xwl, 5);
    xwl_global_name = find_global(gs, gc, "xwayland_shell_v1");
    CHECK(xwl_global_name != 0);
    CHECK(lock_global_name == find_global(gs, gc, "ext_session_lock_manager_v1"));

    // Dynamic caps update to SANDBOXED hides required/forbidden globals again.
    vein_wl_client_set_caps(cid_a, VEIN_CLIENT_CAP_SANDBOXED);
    check_creds(cid_a, VEIN_CLIENT_CAP_SANDBOXED);
    off = 0;
    off += put_get_registry(req + off, 7);
    off += put_sync(req + off, 8);
    wsend(&ca, req, off);
    CHECK(collect_globals(d, &ca, 7, 8, gs, 32, &gc));
    check_global_set(gs, gc, set_sandboxed, 2);

    // ---- Client B: XWAYLAND can see and bind xwayland_shell_v1 ----
    WClient cb;
    uint64_t cid_b = make_client(d, VEIN_CLIENT_CAP_XWAYLAND, &cb);
    check_creds(cid_b, VEIN_CLIENT_CAP_XWAYLAND);
    pop_find_event(d, VEIN_WL_EV_CLIENT_CONNECT, cid_b, NULL, NULL);
    off = 0;
    off += put_get_registry(req + off, 2);
    off += put_sync(req + off, 3);
    wsend(&cb, req, off);
    CHECK(collect_globals(d, &cb, 2, 3, gs, 32, &gc));
    check_global_set(gs, gc, set_xwl, 5);
    CHECK(xwl_global_name == find_global(gs, gc, "xwayland_shell_v1"));

    off = put_registry_bind(req, 2, xwl_global_name, "xwayland_shell_v1", 1, 4);
    wsend(&cb, req, off);
    pump_n(d, 6);
    CHECK(wdrain(&cb, 30) == 0);
    CHECK(pop_find_event(d, VEIN_WL_EV_GLOBAL_BIND, cid_b, &bind_iface, &bind_ver) >= 1);
    CHECK(bind_iface == VEIN_IFACE_xwayland_shell_v1);
    CHECK(bind_ver == 1u);

    // ---- Client C: SANDBOXED blind-binds a forbidden global -> disconnect ----
    WClient cc;
    uint64_t cid_c = make_client(d, VEIN_CLIENT_CAP_SANDBOXED, &cc);
    check_creds(cid_c, VEIN_CLIENT_CAP_SANDBOXED);
    pop_find_event(d, VEIN_WL_EV_CLIENT_CONNECT, cid_c, NULL, NULL);
    off = 0;
    off += put_get_registry(req + off, 2);
    off += put_sync(req + off, 3);
    wsend(&cc, req, off);
    CHECK(collect_globals(d, &cc, 2, 3, gs, 32, &gc));
    check_global_set(gs, gc, set_sandboxed, 2);
    // Blind bind using the name learned from another client (not advertised here).
    expect_bind_rejected(d, &cc, cid_c, 2, lock_global_name,
                         "ext_session_lock_manager_v1", 1, 4);
    close(cc.fd);

    // ---- Client D: DEFAULT blind-binds a required-cap global -> disconnect ----
    WClient cd;
    uint64_t cid_d = make_client(d, VEIN_CLIENT_CAP_DEFAULT, &cd);
    check_creds(cid_d, VEIN_CLIENT_CAP_DEFAULT);
    pop_find_event(d, VEIN_WL_EV_CLIENT_CONNECT, cid_d, NULL, NULL);
    off = 0;
    off += put_get_registry(req + off, 2);
    off += put_sync(req + off, 3);
    wsend(&cd, req, off);
    CHECK(collect_globals(d, &cd, 2, 3, gs, 32, &gc));
    check_global_set(gs, gc, set_default, 3);
    expect_bind_rejected(d, &cd, cid_d, 2, xwl_global_name,
                         "xwayland_shell_v1", 1, 4);
    close(cd.fd);

    // ---- Client E: explicit destroy disconnects peer and invalidates handle ----
    WClient ce;
    uint64_t cid_e = make_client(d, VEIN_CLIENT_CAP_DEFAULT, &ce);
    check_creds(cid_e, VEIN_CLIENT_CAP_DEFAULT);
    pop_find_event(d, VEIN_WL_EV_CLIENT_CONNECT, cid_e, NULL, NULL);
    vein_wl_client_destroy(cid_e);
    vein_wl_client_destroy(cid_e); // double destroy no-op
    CHECK(vein_wl_client_get_creds(cid_e, &cr) == -1);
    {
        int eof = 0;
        for (int attempt = 0; attempt < 50 && !eof; attempt++) {
            struct pollfd p = { .fd = ce.fd, .events = POLLIN, .revents = 0 };
            int pr = poll(&p, 1, 10);
            if (pr <= 0) continue;
            uint8_t tmp[64];
            ssize_t n = recv(ce.fd, tmp, sizeof(tmp), MSG_DONTWAIT);
            if (n == 0 || (n < 0 && errno == ECONNRESET)) eof = 1;
            else if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) break;
        }
        CHECK(eof);
    }
    CHECK(pop_find_event(d, VEIN_WL_EV_CLIENT_DISCONNECT, cid_e, NULL, NULL) >= 1);
    close(ce.fd);

    // ---- Client A and B cleanup ----
    vein_wl_client_destroy(cid_a);
    vein_wl_client_destroy(cid_b);
    close(ca.fd);
    close(cb.fd);
    vein_wl_display_destroy(d);

    int end_fds = count_open_fds();
    if (end_fds != base_fds) {
        fprintf(stderr, "FD leak: before=%d after=%d\n", base_fds, end_fds);
    }
    CHECK(end_fds == base_fds);
    printf("c_wl_core_client_caps: ok\n");
    return 0;
}
