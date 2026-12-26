// Standalone ASan/UBSan socketpair harness for pkg/vein/c/vein_wl_core.c
// foreign-toplevel snapshot + synchronous state support.
// Exercises vein_wl_upsert_toplevel_snap / vein_wl_remove_toplevel_snap,
// the ext_foreign_toplevel_list_v1 bind-time snapshot burst (including the
// C-forwarded opcode==1 GLOBAL_BIND event), and the synchronous state+done
// replies emitted for zwlr_foreign_toplevel_handle_v1 requests.
#define _GNU_SOURCE
#include "vein_abi.h"
#include "vein_wl_protocols.gen.h"

#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define CHECK(cond, msg)                                                       \
    do {                                                                       \
        if (!(cond)) {                                                         \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, (msg));    \
            exit(1);                                                           \
        }                                                                      \
    } while (0)

#define MAX_WIRE_EVENTS 8192u
#define MAX_EVENT_BODY  512u
#define MAX_VEIN_EVENTS 1024u

typedef struct {
    uint8_t b[1024];
    size_t len;
} Buf;

static void put_u32(Buf *m, uint32_t v) {
    CHECK(m->len + 4u <= sizeof(m->b), "request buffer overflow");
    m->b[m->len++] = (uint8_t)(v & 0xffu);
    m->b[m->len++] = (uint8_t)((v >> 8) & 0xffu);
    m->b[m->len++] = (uint8_t)((v >> 16) & 0xffu);
    m->b[m->len++] = (uint8_t)((v >> 24) & 0xffu);
}

static void put_str(Buf *m, const char *s) {
    if (!s) {
        put_u32(m, 0u);
        return;
    }
    size_t len = strlen(s) + 1u;
    put_u32(m, (uint32_t)len);
    CHECK(m->len + len <= sizeof(m->b), "request string overflow");
    memcpy(m->b + m->len, s, len);
    m->len += len;
    while ((m->len & 3u) != 0u) {
        CHECK(m->len < sizeof(m->b), "request pad overflow");
        m->b[m->len++] = 0u;
    }
}

static uint32_t rd_u32(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
           ((uint32_t)p[3] << 24);
}

typedef struct {
    uint32_t obj;
    uint32_t opcode;
    uint8_t body[MAX_EVENT_BODY];
    size_t body_len;
} WireEvent;

typedef struct {
    int fd;
    uint32_t next_id;
    uint8_t rbuf[65536];
    size_t rlen;
    WireEvent ev[MAX_WIRE_EVENTS];
    size_t nev;
} Client;

static Client g_cli;

static void client_init(Client *c, int fd) {
    memset(c, 0, sizeof(*c));
    c->fd = fd;
    c->next_id = 3u; // 1 = wl_display, 2 = fixed wl_registry id
}

static uint32_t cid_new(Client *c) {
    uint32_t id = c->next_id++;
    CHECK(id < 0xFF000000u, "client object id exhausted");
    return id;
}

static void send_req(Client *c, uint32_t obj, uint32_t opcode, const Buf *body) {
    uint8_t msg[1400];
    size_t body_len = body ? body->len : 0u;
    CHECK(8u + body_len <= sizeof(msg), "message too large");
    uint32_t total = (uint32_t)(8u + body_len);
    uint32_t so = (total << 16) | (opcode & 0xffffu);
    msg[0] = (uint8_t)(obj & 0xffu);
    msg[1] = (uint8_t)((obj >> 8) & 0xffu);
    msg[2] = (uint8_t)((obj >> 16) & 0xffu);
    msg[3] = (uint8_t)((obj >> 24) & 0xffu);
    msg[4] = (uint8_t)(so & 0xffu);
    msg[5] = (uint8_t)((so >> 8) & 0xffu);
    msg[6] = (uint8_t)((so >> 16) & 0xffu);
    msg[7] = (uint8_t)((so >> 24) & 0xffu);
    if (body_len > 0u) memcpy(msg + 8u, body->b, body_len);
    size_t off = 0u;
    while (off < 8u + body_len) {
        ssize_t n = write(c->fd, msg + off, 8u + body_len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            CHECK(0, "write to Wayland client socket failed");
        }
        CHECK(n > 0, "short write to Wayland client socket");
        off += (size_t)n;
    }
}

static void send_sync_id(Client *c, uint32_t sync_id) {
    Buf b;
    memset(&b, 0, sizeof(b));
    put_u32(&b, sync_id);
    send_req(c, 1u, 0u, &b);
}

static void pump_server(uint64_t disp) {
    for (int i = 0; i < 64; i++) {
        int rc = vein_wl_dispatch_once(disp, 0);
        if (rc <= 0) break;
    }
    vein_wl_flush_clients(disp);
}

static void client_drain(Client *c) {
    uint8_t tmp[16384];
    for (;;) {
        ssize_t n = recv(c->fd, tmp, sizeof(tmp), MSG_DONTWAIT);
        if (n > 0) {
            CHECK(c->rlen + (size_t)n <= sizeof(c->rbuf), "wire read overflow");
            memcpy(c->rbuf + c->rlen, tmp, (size_t)n);
            c->rlen += (size_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        break;
    }
    while (c->rlen >= 8u) {
        uint32_t obj = rd_u32(c->rbuf);
        uint32_t so = rd_u32(c->rbuf + 4u);
        uint32_t size = so >> 16;
        uint32_t opcode = so & 0xffffu;
        if (size < 8u || (size & 3u) != 0u) {
            CHECK(0, "malformed Wayland event header");
        }
        if ((size_t)size > c->rlen) break;
        CHECK(c->nev < MAX_WIRE_EVENTS, "too many wire events");
        WireEvent *e = &c->ev[c->nev++];
        e->obj = obj;
        e->opcode = opcode;
        e->body_len = (size_t)size - 8u;
        CHECK(e->body_len <= sizeof(e->body), "wire event body too large");
        memcpy(e->body, c->rbuf + 8u, e->body_len);
        c->rlen -= (size_t)size;
        memmove(c->rbuf, c->rbuf + size, c->rlen);
    }
}

static void wait_done(Client *c, uint64_t disp, uint32_t sync_id) {
    for (int i = 0; i < 400; i++) {
        pump_server(disp);
        client_drain(c);
        for (size_t k = 0; k < c->nev; k++) {
            if (c->ev[k].obj == sync_id && c->ev[k].opcode == 0u) return;
        }
        usleep(1000);
    }
    CHECK(0, "timeout waiting for wl_display.sync done");
}

static uint32_t sync_now(Client *c, uint64_t disp) {
    uint32_t id = cid_new(c);
    send_sync_id(c, id);
    wait_done(c, disp, id);
    return id;
}

static uint32_t ev_u32(const WireEvent *e, size_t word) {
    CHECK(word * 4u + 4u <= e->body_len, "event u32 past end of body");
    return rd_u32(e->body + word * 4u);
}

static size_t str_wire_size(const WireEvent *e, size_t off) {
    CHECK(off + 4u <= e->body_len, "string length past end of body");
    uint32_t len = rd_u32(e->body + off);
    return 4u + ((size_t)(len + 3u) & ~(size_t)3u);
}

static void ev_get_str(const WireEvent *e, size_t off, char *out, size_t cap) {
    CHECK(off + 4u <= e->body_len, "string length past end of body");
    uint32_t len = rd_u32(e->body + off);
    if (len == 0u) {
        CHECK(cap > 0u, "string destination too small");
        out[0] = '\0';
        return;
    }
    CHECK(off + 4u + (size_t)len <= e->body_len, "string overruns event body");
    CHECK((size_t)len <= cap, "string destination too small");
    memcpy(out, e->body + off + 4u, len);
    out[len - 1u] = '\0';
}

typedef struct {
    uint32_t name;
    char iface[128];
    uint32_t version;
} GlobalInfo;

static size_t client_discover(Client *c, uint64_t disp, GlobalInfo *out, size_t cap) {
    const uint32_t reg = 2u;
    uint32_t sync = cid_new(c);
    Buf b;
    memset(&b, 0, sizeof(b));
    put_u32(&b, reg);
    send_req(c, 1u, 1u, &b); // wl_display.get_registry
    send_sync_id(c, sync);

    int done = 0;
    for (int i = 0; i < 400 && !done; i++) {
        pump_server(disp);
        client_drain(c);
        for (size_t k = 0; k < c->nev; k++) {
            if (c->ev[k].obj == sync && c->ev[k].opcode == 0u) {
                done = 1;
                break;
            }
        }
        if (!done) usleep(1000);
    }
    CHECK(done, "timeout waiting for registry roundtrip");

    size_t n = 0u;
    for (size_t k = 0; k < c->nev; k++) {
        const WireEvent *e = &c->ev[k];
        if (e->obj != reg || e->opcode != 0u) continue;
        CHECK(n < cap, "too many advertised globals");
        CHECK(e->body_len >= 12u, "short wl_registry.global event");
        out[n].name = rd_u32(e->body);
        ev_get_str(e, 4u, out[n].iface, sizeof(out[n].iface));
        size_t voff = 4u + str_wire_size(e, 4u);
        CHECK(voff + 4u <= e->body_len, "short wl_registry.global version");
        out[n].version = rd_u32(e->body + voff);
        n++;
    }
    return n;
}

static const GlobalInfo *find_global(const GlobalInfo *globals, size_t n, const char *iface) {
    for (size_t i = 0; i < n; i++) {
        if (strcmp(globals[i].iface, iface) == 0) return &globals[i];
    }
    return NULL;
}

static void send_bind(Client *c, const GlobalInfo *g, uint32_t version, uint32_t new_id) {
    Buf b;
    memset(&b, 0, sizeof(b));
    put_u32(&b, g->name);
    put_str(&b, g->iface);
    put_u32(&b, version);
    put_u32(&b, new_id);
    send_req(c, 2u, 0u, &b); // wl_registry.bind
}

static void bind_and_sync(Client *c, uint64_t disp, const GlobalInfo *globals, size_t n,
                          const char *iface, uint32_t version, uint32_t new_id) {
    const GlobalInfo *g = find_global(globals, n, iface);
    CHECK(g != NULL, "requested global was not advertised");
    CHECK(version <= g->version, "requested bind version exceeds advertised version");
    send_bind(c, g, version, new_id);
    sync_now(c, disp);
}

static void check_no_protocol_error(const Client *c, size_t start) {
    for (size_t i = start; i < c->nev; i++) {
        const WireEvent *e = &c->ev[i];
        if (e->obj == 1u && e->opcode == 0u) {
            char msg[256];
            ev_get_str(e, 8u, msg, sizeof(msg));
            fprintf(stderr, "unexpected wl_display.error: code=%u msg=%s\n",
                    ev_u32(e, 1u), msg);
            exit(1);
        }
    }
}

typedef struct {
    VeinWlEvent ev[MAX_VEIN_EVENTS];
    size_t n;
} VeinEvents;

static void vein_drain(uint64_t disp, VeinEvents *out) {
    out->n = 0u;
    VeinWlEvent ev;
    uint8_t payload[256];
    while (vein_wl_pop_event(disp, &ev, payload, sizeof(payload))) {
        CHECK(out->n < MAX_VEIN_EVENTS, "too many vein events");
        out->ev[out->n++] = ev;
    }
}

typedef struct {
    uint64_t disp;
    int client_fd;
    Client *c;
    GlobalInfo globals[16];
    size_t nglobals;
} Fixture;

static void clear_toplevel_snaps(uint64_t disp) {
    // vein_wl_display_destroy() does not reset DispSlot.snaps; clear any
    // snapshots left over from an earlier fixture that reused this slot.
    for (uint64_t id = 1u; id <= 512u; id++) {
        vein_wl_remove_toplevel_snap(disp, id);
    }
}

static void fixture_init(Fixture *f, int with_ext_list, int with_zwlr_handle) {
    memset(f, 0, sizeof(*f));
    f->c = &g_cli;
    f->disp = vein_wl_display_create();
    CHECK(f->disp != 0u, "vein_wl_display_create failed");
    if (with_ext_list) {
        uint32_t g = vein_wl_global_create(f->disp, VEIN_IFACE_ext_foreign_toplevel_list_v1,
                                           1u, 0u, 0u);
        CHECK(g != 0u, "ext_foreign_toplevel_list_v1 global creation failed");
    }
    if (with_zwlr_handle) {
        uint32_t g = vein_wl_global_create(f->disp, VEIN_IFACE_zwlr_foreign_toplevel_handle_v1,
                                           3u, 0u, 0u);
        CHECK(g != 0u, "zwlr_foreign_toplevel_handle_v1 global creation failed");
    }
    int fds[2];
    CHECK(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, fds) == 0, "socketpair failed");
    uint64_t cid = vein_wl_client_create_fd(f->disp, fds[0], VEIN_CLIENT_CAP_DEFAULT);
    CHECK(cid != 0u, "vein_wl_client_create_fd failed");
    f->client_fd = fds[1];
    client_init(f->c, f->client_fd);
    f->nglobals = client_discover(f->c, f->disp, f->globals, 16u);
}

static void fixture_finish(Fixture *f) {
    vein_wl_display_destroy(f->disp);
    close(f->client_fd);
}

// ---------------------------------------------------------------------------
// ext_foreign_toplevel_list_v1 bind-time burst
// ---------------------------------------------------------------------------
typedef struct {
    char title[320];
    char app_id[320];
    char identifier[64];
} SnapExpect;

static void make_expect(SnapExpect *s, uint64_t win_id, const char *app_id, const char *title) {
    memset(s, 0, sizeof(*s));
    snprintf(s->title, sizeof(s->title), "%s", title ? title : "");
    snprintf(s->app_id, sizeof(s->app_id), "%s", app_id ? app_id : "");
    snprintf(s->identifier, sizeof(s->identifier), "vein-tl-%llu",
             (unsigned long long)win_id);
}

static void check_ext_burst(const Client *c, size_t start, uint32_t list_id,
                            uint32_t sync_id, const SnapExpect *exp, size_t nexp) {
    size_t i = start;
    for (size_t s = 0; s < nexp; s++) {
        while (i < c->nev && c->ev[i].obj == 1u) i++; // skip wl_display events
        CHECK(i < c->nev, "missing toplevel event in snapshot burst");
        const WireEvent *e = &c->ev[i++];
        CHECK(e->obj == list_id && e->opcode == 0u && e->body_len == 4u,
              "expected ext list toplevel new_id event");
        uint32_t hid = ev_u32(e, 0u);
        CHECK(hid != 0u, "server-created toplevel handle id is zero");

        while (i < c->nev && c->ev[i].obj == 1u) i++;
        CHECK(i < c->nev, "missing title event in snapshot burst");
        e = &c->ev[i++];
        CHECK(e->obj == hid && e->opcode == 2u, "expected handle title event");
        char val[320];
        ev_get_str(e, 0u, val, sizeof(val));
        CHECK(strcmp(val, exp[s].title) == 0, "snapshot title mismatch");

        while (i < c->nev && c->ev[i].obj == 1u) i++;
        CHECK(i < c->nev, "missing app_id event in snapshot burst");
        e = &c->ev[i++];
        CHECK(e->obj == hid && e->opcode == 3u, "expected handle app_id event");
        ev_get_str(e, 0u, val, sizeof(val));
        CHECK(strcmp(val, exp[s].app_id) == 0, "snapshot app_id mismatch");

        while (i < c->nev && c->ev[i].obj == 1u) i++;
        CHECK(i < c->nev, "missing identifier event in snapshot burst");
        e = &c->ev[i++];
        CHECK(e->obj == hid && e->opcode == 4u, "expected handle identifier event");
        ev_get_str(e, 0u, val, sizeof(val));
        CHECK(strcmp(val, exp[s].identifier) == 0, "snapshot identifier mismatch");

        while (i < c->nev && c->ev[i].obj == 1u) i++;
        CHECK(i < c->nev, "missing done event in snapshot burst");
        e = &c->ev[i++];
        CHECK(e->obj == hid && e->opcode == 1u && e->body_len == 0u,
              "expected handle done event");
    }
    while (i < c->nev && c->ev[i].obj == 1u) i++;
    CHECK(i < c->nev, "missing sync done after snapshot burst");
    const WireEvent *se = &c->ev[i++];
    CHECK(se->obj == sync_id && se->opcode == 0u, "expected sync done after snapshot burst");
    while (i < c->nev) {
        CHECK(c->ev[i].obj == 1u, "unexpected extra event after snapshot burst");
        i++;
    }
}

static void check_ext_forwarded_bind(Fixture *f, uint32_t expect_version) {
    VeinEvents ve;
    vein_drain(f->disp, &ve);
    size_t binds = 0u;
    int saw_connect = 0;
    uint64_t list_oid = 0u;
    for (size_t i = 0; i < ve.n; i++) {
        const VeinWlEvent *e = &ve.ev[i];
        if (e->kind == VEIN_WL_EV_CLIENT_CONNECT) saw_connect = 1;
        if (e->kind == VEIN_WL_EV_GLOBAL_BIND &&
            e->iface_idx == VEIN_IFACE_ext_foreign_toplevel_list_v1) {
            binds++;
            CHECK(e->opcode == 1u, "ext list bind forwarded with opcode != 1");
            CHECK(e->version == expect_version, "ext list bind version mismatch");
            CHECK(e->obj_id != 0u && e->client_id != 0u && e->global_id != 0u,
                  "ext list bind event missing ids");
            list_oid = e->obj_id;
        }
    }
    CHECK(saw_connect, "missing client connect event");
    CHECK(binds == 1u, "expected one forwarded ext list bind event with opcode 1");
    CHECK(list_oid != 0u, "missing ext list obj id");
    CHECK(vein_wl_obj_iface(list_oid) == VEIN_IFACE_ext_foreign_toplevel_list_v1,
          "ext list object interface mismatch");
}

static void bind_ext_and_check(Fixture *f, const SnapExpect *exp, size_t nexp) {
    uint32_t list = cid_new(f->c);
    uint32_t sync = cid_new(f->c);
    const GlobalInfo *g = find_global(f->globals, f->nglobals, "ext_foreign_toplevel_list_v1");
    CHECK(g != NULL, "ext list global not advertised");
    size_t mark = f->c->nev;
    send_bind(f->c, g, 1u, list);
    send_sync_id(f->c, sync);
    wait_done(f->c, f->disp, sync);
    check_no_protocol_error(f->c, mark);
    check_ext_burst(f->c, mark, list, sync, exp, nexp);
    check_ext_forwarded_bind(f, 1u);
}

static void test_ext_burst_order_and_forwarded_event(void) {
    Fixture f;
    fixture_init(&f, 1, 0);
    clear_toplevel_snaps(f.disp);
    vein_wl_upsert_toplevel_snap(f.disp, 7u, "app.seven", "Title Seven");
    vein_wl_upsert_toplevel_snap(f.disp, 42u, "app.forty-two", "Title 42");
    vein_wl_upsert_toplevel_snap(f.disp, 100u, "app.hundred", "Title 100");

    SnapExpect exp[3];
    make_expect(&exp[0], 7u, "app.seven", "Title Seven");
    make_expect(&exp[1], 42u, "app.forty-two", "Title 42");
    make_expect(&exp[2], 100u, "app.hundred", "Title 100");
    bind_ext_and_check(&f, exp, 3u);
    fixture_finish(&f);
}

static void test_ext_snap_update_remove_truncation(void) {
    Fixture f;
    fixture_init(&f, 1, 0);
    clear_toplevel_snaps(f.disp);

    char long_title[320];
    memset(long_title, 'A', sizeof(long_title) - 1u);
    long_title[sizeof(long_title) - 1u] = '\0';

    vein_wl_upsert_toplevel_snap(f.disp, 7u, "app7-old", "title7-old");
    vein_wl_upsert_toplevel_snap(f.disp, 7u, "app7-new", "title7-new"); // updates slot 0
    vein_wl_upsert_toplevel_snap(f.disp, 8u, "app8", "title8");
    vein_wl_upsert_toplevel_snap(f.disp, 9u, "app9", "title9"); // removed below
    vein_wl_upsert_toplevel_snap(f.disp, 10u, "app10", long_title); // truncated to 255
    vein_wl_upsert_toplevel_snap(f.disp, 11u, NULL, NULL); // empty app_id/title
    vein_wl_upsert_toplevel_snap(f.disp, 0u, "ignored", "ignored"); // win_id 0 ignored
    vein_wl_remove_toplevel_snap(f.disp, 9u);
    vein_wl_remove_toplevel_snap(f.disp, 999u); // no-op
    vein_wl_upsert_toplevel_snap(f.disp, 12u, "app12", "title12");
    vein_wl_upsert_toplevel_snap(0u, 13u, "bad", "bad"); // invalid display id is a no-op
    vein_wl_remove_toplevel_snap(0u, 13u);

    char truncated[256];
    memset(truncated, 'A', 255u);
    truncated[255] = '\0';

    // Slot order: 0=win7 (updated), 1=win8, 2=win12 (reused freed win9 slot),
    // 3=win10 (truncated title), 4=win11 (empty strings).
    SnapExpect exp[5];
    make_expect(&exp[0], 7u, "app7-new", "title7-new");
    make_expect(&exp[1], 8u, "app8", "title8");
    make_expect(&exp[2], 12u, "app12", "title12");
    make_expect(&exp[3], 10u, "app10", truncated);
    make_expect(&exp[4], 11u, "", "");
    bind_ext_and_check(&f, exp, 5u);
    fixture_finish(&f);
}

static void test_ext_snap_gt64_boundary(void) {
    Fixture f;
    fixture_init(&f, 1, 0);
    clear_toplevel_snaps(f.disp);
    for (uint64_t i = 1u; i <= 70u; i++) {
        char app[64], title[64];
        snprintf(app, sizeof(app), "app-%llu", (unsigned long long)i);
        snprintf(title, sizeof(title), "Title %llu", (unsigned long long)i);
        vein_wl_upsert_toplevel_snap(f.disp, i, app, title);
    }
    // Updating an existing snapshot while at capacity must still take effect.
    vein_wl_upsert_toplevel_snap(f.disp, 5u, "app-5-new", "Title 5 Updated");

    SnapExpect exp[64];
    for (uint64_t i = 1u; i <= 64u; i++) {
        char app[64], title[64];
        if (i == 5u) {
            snprintf(app, sizeof(app), "app-5-new");
            snprintf(title, sizeof(title), "Title 5 Updated");
        } else {
            snprintf(app, sizeof(app), "app-%llu", (unsigned long long)i);
            snprintf(title, sizeof(title), "Title %llu", (unsigned long long)i);
        }
        make_expect(&exp[i - 1u], i, app, title);
    }
    bind_ext_and_check(&f, exp, 64u);
    fixture_finish(&f);
}

static void test_ext_snap_remove_frees_slot(void) {
    Fixture f;
    fixture_init(&f, 1, 0);
    clear_toplevel_snaps(f.disp);
    for (uint64_t i = 1u; i <= 64u; i++) {
        char app[64], title[64];
        snprintf(app, sizeof(app), "app-%llu", (unsigned long long)i);
        snprintf(title, sizeof(title), "Title %llu", (unsigned long long)i);
        vein_wl_upsert_toplevel_snap(f.disp, i, app, title);
    }
    vein_wl_remove_toplevel_snap(f.disp, 10u);
    vein_wl_upsert_toplevel_snap(f.disp, 71u, "app-71", "Title 71");

    // Slot 9 (freed by win 10) is reused by win 71.
    SnapExpect exp[64];
    for (uint64_t slot = 0u; slot < 64u; slot++) {
        uint64_t wid = slot + 1u;
        if (slot == 9u) wid = 71u;
        char app[64], title[64];
        snprintf(app, sizeof(app), "app-%llu", (unsigned long long)wid);
        snprintf(title, sizeof(title), "Title %llu", (unsigned long long)wid);
        make_expect(&exp[slot], wid, app, title);
    }
    bind_ext_and_check(&f, exp, 64u);
    fixture_finish(&f);
}

// ---------------------------------------------------------------------------
// zwlr_foreign_toplevel_handle_v1 synchronous state + done replies
// ---------------------------------------------------------------------------
static void check_state_array_event(const WireEvent *e, uint32_t handle_id,
                                    const uint32_t *vals, size_t nvals) {
    CHECK(e->obj == handle_id && e->opcode == 4u, "expected handle state event");
    CHECK(e->body_len == 4u + nvals * 4u, "state array body size mismatch");
    CHECK(ev_u32(e, 0u) == nvals * 4u, "state array byte length mismatch");
    for (size_t i = 0; i < nvals; i++) {
        CHECK(ev_u32(e, 1u + i) == vals[i], "state array element mismatch");
    }
}

static void pop_forwarded_handle_request(Fixture *f, uint64_t handle_oid, uint32_t opcode) {
    VeinEvents ve;
    vein_drain(f->disp, &ve);
    size_t found = 0u;
    for (size_t i = 0; i < ve.n; i++) {
        const VeinWlEvent *e = &ve.ev[i];
        if (e->kind == VEIN_WL_EV_REQUEST &&
            e->iface_idx == VEIN_IFACE_zwlr_foreign_toplevel_handle_v1 &&
            e->opcode == opcode) {
            CHECK(e->obj_id == handle_oid, "forwarded handle request obj mismatch");
            CHECK(e->version == 3u, "forwarded handle request version mismatch");
            found++;
        }
    }
    CHECK(found == 1u, "expected exactly one forwarded handle request");
}

static void run_handle_request(Fixture *f, uint32_t handle_wire, uint64_t handle_oid,
                               uint32_t opcode, const Buf *body,
                               const uint32_t *expect, size_t nexp) {
    size_t mark = f->c->nev;
    send_req(f->c, handle_wire, opcode, body);
    uint32_t sync = cid_new(f->c);
    send_sync_id(f->c, sync);
    wait_done(f->c, f->disp, sync);
    check_no_protocol_error(f->c, mark);
    pop_forwarded_handle_request(f, handle_oid, opcode);

    size_t i = mark;
    while (i < f->c->nev && f->c->ev[i].obj == 1u) i++;
    CHECK(i < f->c->nev, "missing synchronous state event");
    check_state_array_event(&f->c->ev[i], handle_wire, expect, nexp);
    i++;
    while (i < f->c->nev && f->c->ev[i].obj == 1u) i++;
    CHECK(i < f->c->nev, "missing synchronous done event");
    CHECK(f->c->ev[i].obj == handle_wire && f->c->ev[i].opcode == 5u &&
              f->c->ev[i].body_len == 0u,
          "expected handle done event after state");
    i++;
    while (i < f->c->nev && f->c->ev[i].obj == 1u) i++;
    CHECK(i < f->c->nev, "missing sync done after synchronous state reply");
    CHECK(f->c->ev[i].obj == sync && f->c->ev[i].opcode == 0u,
          "expected wl_display.sync done after handle state+done");
    i++;
    while (i < f->c->nev) {
        CHECK(f->c->ev[i].obj == 1u, "unexpected extra event after sync done");
        i++;
    }
}

static void post_blood_activated_state(Fixture *f, uint64_t handle_oid,
                                       uint32_t handle_wire, uint32_t state_bit) {
    Buf payload;
    memset(&payload, 0, sizeof(payload));
    put_u32(&payload, state_bit);
    VeinWlArg args[1];
    memset(args, 0, sizeof(args));
    args[0].kind = VEIN_ARG_ARRAY;
    args[0].offset = 0u;
    args[0].len = (uint32_t)payload.len;

    size_t mark = f->c->nev;
    CHECK(vein_wl_post_event(handle_oid, 4u, args, 1u, payload.b, payload.len) == 0,
          "failed to post activated state event");
    CHECK(vein_wl_post_event(handle_oid, 5u, NULL, 0u, NULL, 0u) == 0,
          "failed to post done event");
    pump_server(f->disp);
    client_drain(f->c);

    size_t i = mark;
    while (i < f->c->nev && f->c->ev[i].obj == 1u) i++;
    CHECK(i < f->c->nev, "missing posted activated state event");
    check_state_array_event(&f->c->ev[i], handle_wire, &state_bit, 1u);
    i++;
    while (i < f->c->nev && f->c->ev[i].obj == 1u) i++;
    CHECK(i < f->c->nev && f->c->ev[i].obj == handle_wire &&
              f->c->ev[i].opcode == 5u && f->c->ev[i].body_len == 0u,
          "missing posted done event after activated state");
}

static void test_zwlr_handle_sync_state(void) {
    Fixture f;
    fixture_init(&f, 0, 1);
    uint32_t handle_wire = cid_new(f.c);
    bind_and_sync(f.c, f.disp, f.globals, f.nglobals,
                  "zwlr_foreign_toplevel_handle_v1", 3u, handle_wire);

    VeinEvents ve;
    vein_drain(f.disp, &ve);
    uint64_t handle_oid = 0u;
    for (size_t i = 0; i < ve.n; i++) {
        const VeinWlEvent *e = &ve.ev[i];
        if (e->kind == VEIN_WL_EV_GLOBAL_BIND &&
            e->iface_idx == VEIN_IFACE_zwlr_foreign_toplevel_handle_v1) {
            CHECK(e->opcode == 0u, "handle global bind opcode mismatch");
            CHECK(e->version == 3u, "handle global bind version mismatch");
            CHECK(e->obj_id != 0u, "handle global bind missing obj_id");
            handle_oid = e->obj_id;
        }
    }
    CHECK(handle_oid != 0u, "missing handle global bind event");
    CHECK(vein_wl_obj_iface(handle_oid) == VEIN_IFACE_zwlr_foreign_toplevel_handle_v1,
          "handle obj interface mismatch");
    CHECK(vein_wl_obj_version(handle_oid) == 3u, "handle obj version mismatch");
    CHECK(vein_wl_obj_window_id(handle_oid) == 0u, "handle obj initial window_id not zero");

    const uint32_t s_max[1] = { 0u };
    const uint32_t s_max_full[2] = { 0u, 3u };
    const uint32_t s_max_min_full[3] = { 0u, 1u, 3u };
    const uint32_t s_full[1] = { 3u };
    const uint32_t s_min[1] = { 1u };

    run_handle_request(&f, handle_wire, handle_oid, 0u, NULL, s_max, 1u); // set_maximized
    Buf fs;
    memset(&fs, 0, sizeof(fs));
    put_u32(&fs, 0u); // NULL output
    run_handle_request(&f, handle_wire, handle_oid, 8u, &fs, s_max_full, 2u); // set_fullscreen

    // Simulate Blood syncing an activated window state to the client.  A
    // subsequent set_minimized must emit minimized without the activated bit.
    post_blood_activated_state(&f, handle_oid, handle_wire, 2u);
    run_handle_request(&f, handle_wire, handle_oid, 2u, NULL, s_max_min_full, 3u); // set_minimized

    // Verify state bits are stable across unset transitions.
    run_handle_request(&f, handle_wire, handle_oid, 3u, NULL, s_max_full, 2u); // unset_minimized
    run_handle_request(&f, handle_wire, handle_oid, 1u, NULL, s_full, 1u); // unset_maximized
    run_handle_request(&f, handle_wire, handle_oid, 9u, NULL, NULL, 0u); // unset_fullscreen
    run_handle_request(&f, handle_wire, handle_oid, 2u, NULL, s_min, 1u); // set_minimized
    run_handle_request(&f, handle_wire, handle_oid, 3u, NULL, NULL, 0u); // unset_minimized
    run_handle_request(&f, handle_wire, handle_oid, 1u, NULL, NULL, 0u); // unset_maximized no-op
    fixture_finish(&f);
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    test_ext_burst_order_and_forwarded_event();
    test_ext_snap_update_remove_truncation();
    test_ext_snap_gt64_boundary();
    test_ext_snap_remove_frees_slot();
    test_zwlr_handle_sync_state();
    printf("c_wl_core_foreign_toplevel: PASS\n");
    return 0;
}
