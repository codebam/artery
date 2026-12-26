// Standalone ASan/UBSan socketpair harness for pkg/vein/c/vein_wl_core.c
// wp_color_manager_v1 support.  Exercises raw Wayland wire requests and
// verifies the synchronous advertisement, ready/ready2, image-description-info
// and protocol-error paths implemented in vein_wl_core.c.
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

#define MAX_WIRE_EVENTS 4096u
#define MAX_EVENT_BODY  512u
#define MAX_VEIN_EVENTS 512u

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

static uint64_t find_vein_new_obj(const VeinEvents *ve, uint32_t iface, uint32_t opcode) {
    for (size_t i = 0; i < ve->n; i++) {
        const VeinWlEvent *e = &ve->ev[i];
        if (e->kind == VEIN_WL_EV_REQUEST && e->iface_idx == iface && e->opcode == opcode) {
            return e->new_obj_id;
        }
    }
    return 0u;
}

static int has_vein_obj_destroy(const VeinEvents *ve, uint64_t oid, uint32_t iface) {
    for (size_t i = 0; i < ve->n; i++) {
        const VeinWlEvent *e = &ve->ev[i];
        if (e->kind == VEIN_WL_EV_OBJ_DESTROY && e->obj_id == oid && e->iface_idx == iface) {
            return 1;
        }
    }
    return 0;
}

typedef struct {
    uint64_t disp;
    int client_fd;
    Client *c;
    GlobalInfo globals[16];
    size_t nglobals;
} Fixture;

static void fixture_init(Fixture *f) {
    memset(f, 0, sizeof(*f));
    f->c = &g_cli;
    f->disp = vein_wl_display_create();
    CHECK(f->disp != 0u, "vein_wl_display_create failed");
    uint32_t g = vein_wl_global_create(f->disp, VEIN_IFACE_wp_color_manager_v1, 3u, 0u, 0u);
    CHECK(g != 0u, "wp_color_manager_v1 global creation failed");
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
// Bind-time advertisement checks (v1 / v2 / v3)
// ---------------------------------------------------------------------------
static void check_color_adverts(const Client *c, size_t start, uint32_t obj, uint32_t ver) {
    uint32_t features[4];
    size_t nfeat;
    if (ver >= 3u) {
        uint32_t f4[4] = { 1u, 4u, 7u, 8u };
        memcpy(features, f4, sizeof(f4));
        nfeat = 4u;
    } else {
        uint32_t f3[4] = { 1u, 4u, 7u, 0u };
        memcpy(features, f3, sizeof(f3));
        nfeat = 3u;
    }
    uint32_t tfs[7];
    size_t ntf;
    if (ver >= 2u) {
        uint32_t t6[7] = { 14u, 5u, 2u, 3u, 11u, 13u, 0u };
        memcpy(tfs, t6, sizeof(t6));
        ntf = 6u;
    } else {
        uint32_t t7[7] = { 9u, 10u, 5u, 2u, 3u, 11u, 13u };
        memcpy(tfs, t7, sizeof(t7));
        ntf = 7u;
    }
    const uint32_t prims[4] = { 1u, 6u, 9u, 10u };

    size_t idx = 0u;
    for (size_t i = start; i < c->nev; i++) {
        const WireEvent *e = &c->ev[i];
        if (e->obj != obj) continue;
        if (idx == 0u) {
            CHECK(e->opcode == 0u && e->body_len == 4u && ev_u32(e, 0u) == 0u,
                  "supported_intent advertisement mismatch");
        } else if (idx <= nfeat) {
            CHECK(e->opcode == 1u && e->body_len == 4u && ev_u32(e, 0u) == features[idx - 1u],
                  "supported_feature advertisement mismatch");
        } else if (idx <= nfeat + ntf) {
            CHECK(e->opcode == 2u && e->body_len == 4u && ev_u32(e, 0u) == tfs[idx - 1u - nfeat],
                  "supported_tf_named advertisement mismatch");
        } else if (idx <= nfeat + ntf + 4u) {
            CHECK(e->opcode == 3u && e->body_len == 4u &&
                      ev_u32(e, 0u) == prims[idx - 1u - nfeat - ntf],
                  "supported_primaries_named advertisement mismatch");
        } else if (idx == nfeat + ntf + 4u + 1u) {
            CHECK(e->opcode == 4u && e->body_len == 0u, "manager done advertisement mismatch");
        } else {
            CHECK(0, "unexpected extra manager advertisement event");
        }
        idx++;
    }
    CHECK(idx == 1u + nfeat + ntf + 4u + 1u, "wrong number of manager advertisement events");
}

static void test_bind_advertisements(void) {
    Fixture f;
    fixture_init(&f);
    const GlobalInfo *cm = find_global(f.globals, f.nglobals, "wp_color_manager_v1");
    CHECK(cm != NULL && cm->version == 3u, "wp_color_manager_v1 v3 not advertised");

    uint32_t ids[3];
    for (int i = 0; i < 3; i++) ids[i] = cid_new(f.c);
    uint32_t sync_id = cid_new(f.c);
    size_t mark = f.c->nev;

    send_bind(f.c, cm, 1u, ids[0]);
    send_bind(f.c, cm, 2u, ids[1]);
    send_bind(f.c, cm, 3u, ids[2]);
    send_sync_id(f.c, sync_id);
    wait_done(f.c, f.disp, sync_id);
    check_no_protocol_error(f.c, mark);

    check_color_adverts(f.c, mark, ids[0], 1u);
    check_color_adverts(f.c, mark, ids[1], 2u);
    check_color_adverts(f.c, mark, ids[2], 3u);
    fixture_finish(&f);
}

// ---------------------------------------------------------------------------
// Parametric creator happy path: ready (v1) / ready2 (v2+) and cleanup
// ---------------------------------------------------------------------------
static void expect_ready_event(const Client *c, size_t start, uint32_t desc,
                               int v2plus, uint32_t identity) {
    const WireEvent *found = NULL;
    size_t count = 0u;
    for (size_t i = start; i < c->nev; i++) {
        if (c->ev[i].obj != desc) continue;
        count++;
        found = &c->ev[i];
    }
    CHECK(count == 1u, "expected exactly one ready/ready2 event on image description");
    if (v2plus) {
        CHECK(found->opcode == 2u && found->body_len == 8u,
              "expected ready2 event opcode 2 with two u32 words");
        CHECK(ev_u32(found, 0u) == 0u, "ready2 hi word must be zero");
        CHECK(ev_u32(found, 1u) == identity, "ready2 identity mismatch");
    } else {
        CHECK(found->opcode == 1u && found->body_len == 4u,
              "expected ready event opcode 1 with one u32 word");
        CHECK(ev_u32(found, 0u) == identity, "ready identity mismatch");
    }
}

static void run_parametric_ready_flow(uint32_t mgr_ver) {
    Fixture f;
    fixture_init(&f);
    uint32_t mgr = cid_new(f.c);
    bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", mgr_ver, mgr);
    // Client connection + global bind were queued before this point.
    vein_drain(f.disp, &(VeinEvents){0});

    size_t mark = f.c->nev;
    uint32_t creator = cid_new(f.c);
    uint32_t desc = cid_new(f.c);
    Buf b;

    memset(&b, 0, sizeof(b));
    put_u32(&b, creator);
    send_req(f.c, mgr, 5u, &b); // create_parametric_creator

    memset(&b, 0, sizeof(b));
    put_u32(&b, 11u); // ST2084_PQ
    send_req(f.c, creator, 1u, &b); // set_tf_named

    memset(&b, 0, sizeof(b));
    put_u32(&b, 9u); // DISPLAY_P3
    send_req(f.c, creator, 3u, &b); // set_primaries_named

    memset(&b, 0, sizeof(b));
    put_u32(&b, 2000u);
    put_u32(&b, 1000u);
    put_u32(&b, 203u);
    send_req(f.c, creator, 5u, &b); // set_luminances

    memset(&b, 0, sizeof(b));
    put_u32(&b, 1000u);
    send_req(f.c, creator, 8u, &b); // set_max_cll (allowed no-op)

    memset(&b, 0, sizeof(b));
    put_u32(&b, 400u);
    send_req(f.c, creator, 9u, &b); // set_max_fall (allowed no-op)

    memset(&b, 0, sizeof(b));
    put_u32(&b, desc);
    send_req(f.c, creator, 0u, &b); // create(image_description)

    sync_now(f.c, f.disp);
    check_no_protocol_error(f.c, mark);
    expect_ready_event(f.c, mark, desc, mgr_ver >= 2u, 3u);

    VeinEvents ve;
    vein_drain(f.disp, &ve);
    uint64_t creator_oid = find_vein_new_obj(&ve, VEIN_IFACE_wp_color_manager_v1, 5u);
    uint64_t desc_oid = find_vein_new_obj(&ve, VEIN_IFACE_wp_image_description_creator_params_v1, 0u);
    CHECK(creator_oid != 0u, "create_parametric_creator event missing new_obj_id");
    CHECK(desc_oid != 0u, "creator create event missing new_obj_id");
    CHECK(has_vein_obj_destroy(&ve, creator_oid, VEIN_IFACE_wp_image_description_creator_params_v1),
          "creator resource was not destroyed by create");
    CHECK(vein_wl_obj_iface(creator_oid) == 0xFFFFFFFFu,
          "creator object slot still alive after create");
    CHECK(vein_wl_obj_iface(desc_oid) == VEIN_IFACE_wp_image_description_v1,
          "image description resource missing after create");
    CHECK(vein_wl_obj_color_id(desc_oid) == 3u, "image description identity not recorded");
    fixture_finish(&f);
}

static void test_parametric_ready_and_ready2(void) {
    run_parametric_ready_flow(1u);
    run_parametric_ready_flow(2u);
    run_parametric_ready_flow(3u);
}

// ---------------------------------------------------------------------------
// get_information event sequence
// ---------------------------------------------------------------------------
static void expected_primaries_ppm(uint32_t prim, int32_t out[8]) {
    int32_t srgb[8] = { 640000, 330000, 300000, 600000, 150000, 60000, 312700, 329000 };
    int32_t bt2020[8] = { 708000, 292000, 170000, 797000, 131000, 46000, 312700, 329000 };
    int32_t p3[8] = { 680000, 320000, 265000, 690000, 150000, 60000, 312700, 329000 };
    int32_t adobe[8] = { 640000, 330000, 210000, 710000, 150000, 60000, 312700, 329000 };
    if (prim == 6u) memcpy(out, bt2020, sizeof(bt2020));
    else if (prim == 9u) memcpy(out, p3, sizeof(p3));
    else if (prim == 10u) memcpy(out, adobe, sizeof(adobe));
    else memcpy(out, srgb, sizeof(srgb));
}

static void check_ppm_event(const WireEvent *e, uint32_t opcode, const int32_t ppm[8]) {
    CHECK(e->opcode == opcode && e->body_len == 32u, "expected 8-component primaries event");
    for (size_t i = 0; i < 8u; i++) {
        CHECK((int32_t)ev_u32(e, i) == ppm[i], "primaries coordinate mismatch");
    }
}

static void check_info_events(const Client *c, size_t start, uint32_t info_id,
                              uint32_t prim_named, uint32_t tf_named,
                              uint32_t min_l, uint32_t enc_max, uint32_t ref_w,
                              uint32_t tgt_min, uint32_t tgt_max) {
    const WireEvent *evs[16];
    size_t n = 0u;
    for (size_t i = start; i < c->nev; i++) {
        if (c->ev[i].obj != info_id) continue;
        CHECK(n < 16u, "too many image_description_info events");
        evs[n++] = &c->ev[i];
    }
    CHECK(n == 7u, "expected exactly 7 image_description_info events");
    int32_t ppm[8];
    expected_primaries_ppm(prim_named, ppm);

    CHECK(evs[0]->opcode == 3u && evs[0]->body_len == 4u &&
              ev_u32(evs[0], 0u) == prim_named,
          "primaries_named info mismatch");
    check_ppm_event(evs[1], 2u, ppm);
    CHECK(evs[2]->opcode == 5u && evs[2]->body_len == 4u &&
              ev_u32(evs[2], 0u) == tf_named,
          "tf_named info mismatch");
    CHECK(evs[3]->opcode == 6u && evs[3]->body_len == 12u,
          "luminances info event shape mismatch");
    CHECK(ev_u32(evs[3], 0u) == min_l && ev_u32(evs[3], 1u) == enc_max &&
              ev_u32(evs[3], 2u) == ref_w,
          "luminances info values mismatch");
    check_ppm_event(evs[4], 7u, ppm);
    CHECK(evs[5]->opcode == 8u && evs[5]->body_len == 8u, "target_luminance shape mismatch");
    CHECK(ev_u32(evs[5], 0u) == tgt_min && ev_u32(evs[5], 1u) == tgt_max,
          "target_luminance values mismatch");
    CHECK(evs[6]->opcode == 0u && evs[6]->body_len == 0u, "info done event mismatch");
}

static void test_get_information_events(void) {
    Fixture f;
    fixture_init(&f);
    uint32_t mgr = cid_new(f.c);
    bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", 3u, mgr);
    vein_drain(f.disp, &(VeinEvents){0});

    size_t mark = f.c->nev;
    uint32_t creator1 = cid_new(f.c);
    uint32_t desc1 = cid_new(f.c);
    uint32_t creator2 = cid_new(f.c);
    uint32_t desc2 = cid_new(f.c);
    uint32_t info1 = cid_new(f.c);
    uint32_t info2 = cid_new(f.c);
    Buf b;

    // desc1: ext_linear, Display P3, stated luminances (2000, 1000, 203)
    memset(&b, 0, sizeof(b));
    put_u32(&b, creator1);
    send_req(f.c, mgr, 5u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, 5u);
    send_req(f.c, creator1, 1u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, 9u);
    send_req(f.c, creator1, 3u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, 2000u);
    put_u32(&b, 1000u);
    put_u32(&b, 203u);
    send_req(f.c, creator1, 5u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, desc1);
    send_req(f.c, creator1, 0u, &b);

    // desc2: ST2084_PQ, BT.2020, default luminances (2000, 10000, 203)
    memset(&b, 0, sizeof(b));
    put_u32(&b, creator2);
    send_req(f.c, mgr, 5u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, 11u);
    send_req(f.c, creator2, 1u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, 6u);
    send_req(f.c, creator2, 3u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, desc2);
    send_req(f.c, creator2, 0u, &b);

    memset(&b, 0, sizeof(b));
    put_u32(&b, info1);
    send_req(f.c, desc1, 1u, &b); // get_information
    memset(&b, 0, sizeof(b));
    put_u32(&b, info2);
    send_req(f.c, desc2, 1u, &b); // get_information

    sync_now(f.c, f.disp);
    check_no_protocol_error(f.c, mark);
    expect_ready_event(f.c, mark, desc1, 1, 3u);
    expect_ready_event(f.c, mark, desc2, 1, 4u);
    check_info_events(f.c, mark, info1, 9u, 5u, 2000u, 1000u, 203u, 2000u, 1000u);
    check_info_events(f.c, mark, info2, 6u, 11u, 2000u, 10000u, 203u, 2000u, 1000u);

    VeinEvents ve;
    vein_drain(f.disp, &ve);
    for (size_t i = 0; i < ve.n; i++) {
        const VeinWlEvent *e = &ve.ev[i];
        CHECK(!(e->kind == VEIN_WL_EV_REQUEST &&
                e->iface_idx == VEIN_IFACE_wp_image_description_v1 && e->opcode == 1u),
              "get_information should be fully handled in C");
    }
    fixture_finish(&f);
}

// ---------------------------------------------------------------------------
// Windows scRGB / BT.2100 descriptions
// ---------------------------------------------------------------------------
static void test_windows_ready_events(void) {
    {
        Fixture f;
        fixture_init(&f);
        uint32_t mgr = cid_new(f.c);
        bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", 1u, mgr);
        vein_drain(f.disp, &(VeinEvents){0});
        size_t mark = f.c->nev;
        uint32_t desc = cid_new(f.c);
        Buf b;
        memset(&b, 0, sizeof(b));
        put_u32(&b, desc);
        send_req(f.c, mgr, 6u, &b); // create_windows_scrgb
        sync_now(f.c, f.disp);
        check_no_protocol_error(f.c, mark);
        expect_ready_event(f.c, mark, desc, 0, 3u);
        fixture_finish(&f);
    }
    {
        Fixture f;
        fixture_init(&f);
        uint32_t mgr = cid_new(f.c);
        bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", 3u, mgr);
        vein_drain(f.disp, &(VeinEvents){0});
        size_t mark = f.c->nev;
        uint32_t d_scrgb = cid_new(f.c);
        uint32_t d_bt2100 = cid_new(f.c);
        Buf b;
        memset(&b, 0, sizeof(b));
        put_u32(&b, d_scrgb);
        send_req(f.c, mgr, 6u, &b); // create_windows_scrgb
        memset(&b, 0, sizeof(b));
        put_u32(&b, d_bt2100);
        send_req(f.c, mgr, 8u, &b); // create_windows_bt2100
        sync_now(f.c, f.disp);
        check_no_protocol_error(f.c, mark);
        expect_ready_event(f.c, mark, d_scrgb, 1, 3u);
        expect_ready_event(f.c, mark, d_bt2100, 1, 4u);
        fixture_finish(&f);
    }
}

// ---------------------------------------------------------------------------
// Protocol error cases
// ---------------------------------------------------------------------------
static void expect_protocol_error(Fixture *f, size_t start, uint32_t obj,
                                  uint32_t code, const char *needle) {
    for (int attempt = 0; attempt < 200; attempt++) {
        pump_server(f->disp);
        client_drain(f->c);
        for (size_t i = start; i < f->c->nev; i++) {
            const WireEvent *e = &f->c->ev[i];
            if (e->obj != 1u || e->opcode != 0u) continue;
            CHECK(e->body_len >= 12u, "short wl_display.error body");
            uint32_t eobj = rd_u32(e->body);
            uint32_t ecode = rd_u32(e->body + 4u);
            char msg[256];
            ev_get_str(e, 8u, msg, sizeof(msg));
            if (eobj != obj || ecode != code) {
                fprintf(stderr,
                        "protocol error mismatch: expected obj=%u code=%u, got obj=%u code=%u msg=%s\n",
                        obj, code, eobj, ecode, msg);
                exit(1);
            }
            if (needle && strstr(msg, needle) == NULL) {
                fprintf(stderr, "protocol error message '%s' missing '%s'\n", msg, needle);
                exit(1);
            }
            return;
        }
        usleep(1000);
    }
    CHECK(0, "timeout waiting for wl_display.error");
}

static void test_error_icc_creator(void) {
    Fixture f;
    fixture_init(&f);
    uint32_t mgr = cid_new(f.c);
    bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", 3u, mgr);
    size_t mark = f.c->nev;
    uint32_t child = cid_new(f.c);
    Buf b;
    memset(&b, 0, sizeof(b));
    put_u32(&b, child);
    send_req(f.c, mgr, 4u, &b); // create_icc_creator
    expect_protocol_error(&f, mark, mgr, 0u, "icc");
    fixture_finish(&f);
}

static uint32_t create_param_creator(Fixture *f, uint32_t mgr) {
    uint32_t creator = cid_new(f->c);
    Buf b;
    memset(&b, 0, sizeof(b));
    put_u32(&b, creator);
    send_req(f->c, mgr, 5u, &b);
    return creator;
}

static void run_duplicate_setter_error(uint32_t setter_opcode, uint32_t a, uint32_t bb,
                                       uint32_t c, size_t nargs, const char *needle) {
    Fixture f;
    fixture_init(&f);
    uint32_t mgr = cid_new(f.c);
    bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", 3u, mgr);
    size_t mark = f.c->nev;
    uint32_t creator = create_param_creator(&f, mgr);
    for (int pass = 0; pass < 2; pass++) {
        Buf b;
        memset(&b, 0, sizeof(b));
        if (nargs >= 1u) put_u32(&b, a);
        if (nargs >= 2u) put_u32(&b, bb);
        if (nargs >= 3u) put_u32(&b, c);
        send_req(f.c, creator, setter_opcode, &b);
    }
    expect_protocol_error(&f, mark, creator, 1u, needle);
    fixture_finish(&f);
}

static void test_error_duplicate_setters(void) {
    run_duplicate_setter_error(1u, 5u, 0u, 0u, 1u, "tf already set");
    run_duplicate_setter_error(3u, 1u, 0u, 0u, 1u, "primaries already set");
    run_duplicate_setter_error(5u, 2000u, 1000u, 203u, 3u, "luminances already set");
}

static void run_invalid_luminances_error(uint32_t min_l, uint32_t max_l, uint32_t ref_w) {
    Fixture f;
    fixture_init(&f);
    uint32_t mgr = cid_new(f.c);
    bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", 3u, mgr);
    size_t mark = f.c->nev;
    uint32_t creator = create_param_creator(&f, mgr);
    Buf b;
    memset(&b, 0, sizeof(b));
    put_u32(&b, min_l);
    put_u32(&b, max_l);
    put_u32(&b, ref_w);
    send_req(f.c, creator, 5u, &b); // set_luminances
    expect_protocol_error(&f, mark, creator, 5u, "invalid luminance range");
    fixture_finish(&f);
}

static void test_error_invalid_luminances(void) {
    run_invalid_luminances_error(10000u, 1u, 203u);   // max <= min
    run_invalid_luminances_error(20000u, 1000u, 1u);  // reference white <= min
}

static void test_error_unsupported_tf_and_primaries(void) {
    {
        Fixture f;
        fixture_init(&f);
        uint32_t mgr = cid_new(f.c);
        bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", 3u, mgr);
        size_t mark = f.c->nev;
        uint32_t creator = create_param_creator(&f, mgr);
        Buf b;
        memset(&b, 0, sizeof(b));
        put_u32(&b, 9u); // srgb encoding is only supported on v1
        send_req(f.c, creator, 1u, &b);
        expect_protocol_error(&f, mark, creator, 3u, "unsupported transfer function");
        fixture_finish(&f);
    }
    {
        Fixture f;
        fixture_init(&f);
        uint32_t mgr = cid_new(f.c);
        bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", 3u, mgr);
        size_t mark = f.c->nev;
        uint32_t creator = create_param_creator(&f, mgr);
        Buf b;
        memset(&b, 0, sizeof(b));
        put_u32(&b, 2u);
        send_req(f.c, creator, 3u, &b); // set_primaries_named
        expect_protocol_error(&f, mark, creator, 4u, "unsupported primaries");
        fixture_finish(&f);
    }
}

static void run_unsupported_creator_feature_error(uint32_t opcode, const uint32_t *args, size_t nargs) {
    Fixture f;
    fixture_init(&f);
    uint32_t mgr = cid_new(f.c);
    bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", 3u, mgr);
    size_t mark = f.c->nev;
    uint32_t creator = create_param_creator(&f, mgr);
    Buf b;
    memset(&b, 0, sizeof(b));
    for (size_t i = 0; i < nargs; i++) put_u32(&b, args[i]);
    send_req(f.c, creator, opcode, &b);
    expect_protocol_error(&f, mark, creator, 2u, "unsupported parametric creator feature");
    fixture_finish(&f);
}

static void test_error_unsupported_creator_features(void) {
    uint32_t a1[1] = { 1u };
    uint32_t a8[8] = { 1u, 2u, 3u, 4u, 5u, 6u, 7u, 8u };
    uint32_t a2[2] = { 10000u, 1000u };
    run_unsupported_creator_feature_error(2u, a1, 1u); // set_tf_power
    run_unsupported_creator_feature_error(4u, a8, 8u); // set_primaries
    run_unsupported_creator_feature_error(6u, a8, 8u); // set_mastering_display_primaries
    run_unsupported_creator_feature_error(7u, a2, 2u); // set_mastering_luminance
}

static void test_error_missing_tf_primaries(void) {
    Fixture f;
    fixture_init(&f);
    uint32_t mgr = cid_new(f.c);
    bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", 3u, mgr);
    size_t mark = f.c->nev;
    uint32_t creator = create_param_creator(&f, mgr);
    uint32_t desc = cid_new(f.c);
    Buf b;
    memset(&b, 0, sizeof(b));
    put_u32(&b, desc);
    send_req(f.c, creator, 0u, &b); // create without tf/primaries
    expect_protocol_error(&f, mark, creator, 0u, "missing tf or primaries");
    fixture_finish(&f);
}

static void test_windows_no_information_error(void) {
    uint32_t kinds[2] = { 6u, 8u }; // create_windows_scrgb / create_windows_bt2100
    for (size_t k = 0; k < 2u; k++) {
        Fixture f;
        fixture_init(&f);
        uint32_t mgr = cid_new(f.c);
        bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", 3u, mgr);
        vein_drain(f.disp, &(VeinEvents){0});
        size_t mark = f.c->nev;
        uint32_t desc = cid_new(f.c);
        Buf b;
        memset(&b, 0, sizeof(b));
        put_u32(&b, desc);
        send_req(f.c, mgr, kinds[k], &b);
        sync_now(f.c, f.disp);
        check_no_protocol_error(f.c, mark);
        expect_ready_event(f.c, mark, desc, 1, 3u);

        size_t mark2 = f.c->nev;
        uint32_t info = cid_new(f.c);
        memset(&b, 0, sizeof(b));
        put_u32(&b, info);
        send_req(f.c, desc, 1u, &b); // get_information on Windows description
        expect_protocol_error(&f, mark2, desc, 1u, "no information");
        fixture_finish(&f);
    }
}

// ---------------------------------------------------------------------------
// Creator slot cleanup on resource destroy
// ---------------------------------------------------------------------------
static void test_creator_cleanup_on_destroy(void) {
    Fixture f;
    fixture_init(&f);
    uint32_t mgr = cid_new(f.c);
    bind_and_sync(f.c, f.disp, f.globals, f.nglobals, "wp_color_manager_v1", 3u, mgr);
    vein_drain(f.disp, &(VeinEvents){0});

    // Fill all 128 creator slots.
    for (uint32_t i = 0; i < 128u; i++) {
        uint32_t id = cid_new(f.c);
        Buf b;
        memset(&b, 0, sizeof(b));
        put_u32(&b, id);
        send_req(f.c, mgr, 5u, &b); // create_parametric_creator
    }
    sync_now(f.c, f.disp);
    VeinEvents ve;
    vein_drain(f.disp, &ve);
    uint64_t first_oid = 0u;
    size_t creator_events = 0u;
    for (size_t i = 0; i < ve.n; i++) {
        const VeinWlEvent *e = &ve.ev[i];
        if (e->kind == VEIN_WL_EV_REQUEST &&
            e->iface_idx == VEIN_IFACE_wp_color_manager_v1 && e->opcode == 5u) {
            creator_events++;
            if (first_oid == 0u) first_oid = e->new_obj_id;
        }
    }
    CHECK(creator_events == 128u, "expected 128 create_parametric_creator requests");
    CHECK(first_oid != 0u, "missing creator object id");
    CHECK(vein_wl_obj_iface(first_oid) == VEIN_IFACE_wp_image_description_creator_params_v1,
          "first creator oid has unexpected interface");

    // A 129th creator has no slot: create must not emit ready/ready2.
    uint32_t overflow_creator = cid_new(f.c);
    uint32_t overflow_desc = cid_new(f.c);
    Buf b;
    memset(&b, 0, sizeof(b));
    put_u32(&b, overflow_creator);
    send_req(f.c, mgr, 5u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, 5u);
    send_req(f.c, overflow_creator, 1u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, 1u);
    send_req(f.c, overflow_creator, 3u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, overflow_desc);
    send_req(f.c, overflow_creator, 0u, &b);
    size_t mark = f.c->nev;
    sync_now(f.c, f.disp);
    check_no_protocol_error(f.c, mark);
    for (size_t i = mark; i < f.c->nev; i++) {
        CHECK(f.c->ev[i].obj != overflow_desc,
              "overflow creator unexpectedly produced a ready event");
    }

    // Server-side destroy of one creator must release its slot for reuse.
    vein_wl_resource_destroy(first_oid);
    CHECK(vein_wl_obj_iface(first_oid) == 0xFFFFFFFFu,
          "destroyed creator object slot still alive");

    uint32_t reuse_creator = cid_new(f.c);
    uint32_t reuse_desc = cid_new(f.c);
    mark = f.c->nev;
    memset(&b, 0, sizeof(b));
    put_u32(&b, reuse_creator);
    send_req(f.c, mgr, 5u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, 5u);
    send_req(f.c, reuse_creator, 1u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, 1u);
    send_req(f.c, reuse_creator, 3u, &b);
    memset(&b, 0, sizeof(b));
    put_u32(&b, reuse_desc);
    send_req(f.c, reuse_creator, 0u, &b);
    sync_now(f.c, f.disp);
    check_no_protocol_error(f.c, mark);
    expect_ready_event(f.c, mark, reuse_desc, 1, 3u);
    fixture_finish(&f);
}

int main(void) {
    signal(SIGPIPE, SIG_IGN);
    test_bind_advertisements();
    test_parametric_ready_and_ready2();
    test_get_information_events();
    test_windows_ready_events();
    test_error_icc_creator();
    test_error_duplicate_setters();
    test_error_invalid_luminances();
    test_error_unsupported_tf_and_primaries();
    test_error_unsupported_creator_features();
    test_error_missing_tf_primaries();
    test_windows_no_information_error();
    test_creator_cleanup_on_destroy();
    printf("c_wl_core_color_mgmt: PASS\n");
    return 0;
}
