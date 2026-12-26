// ASan/UBSan harness: vein_wl_core post_event validation, protocol since
// version skipping, nullable object/string handling, cross-client object
// rejection, argument marshaling roundtrips and object queries.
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

static int wait_msg(WClient *c, WMsg *m, int timeout_ms) {
    int r = wnext(c, m);
    CHECK(r >= 0);
    if (r > 0) return 1;
    wdrain(c, timeout_ms);
    r = wnext(c, m);
    CHECK(r >= 0);
    return r > 0 ? 1 : 0;
}

static void expect_no_wire(WClient *c) {
    wdrain(c, 40);
    WMsg m;
    int r = wnext(c, &m);
    CHECK(r == 0);
    CHECK(c->pos == c->len);
    if (c->pos == c->len) {
        c->pos = 0;
        c->len = 0;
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

static uint64_t make_client(uint64_t disp, uint32_t caps, int *peer_fd) {
    int sv[2];
    CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
    uint64_t cid = vein_wl_client_create_fd(disp, sv[0], caps);
    CHECK(cid != 0);
    *peer_fd = sv[1];
    return cid;
}

static void post_flush(uint64_t disp, uint64_t obj, uint32_t opcode,
                       const VeinWlArg *args, uint32_t n, const uint8_t *payload,
                       size_t payload_len, int32_t expected_rc) {
    int32_t rc = vein_wl_post_event(obj, opcode, args, n, payload, payload_len);
    if (rc != expected_rc) {
        fprintf(stderr, "post_event(%llu, op %u) rc=%d expected=%d\n",
                (unsigned long long)obj, opcode, rc, expected_rc);
    }
    CHECK(rc == expected_rc);
    vein_wl_flush_clients(disp);
}

int main(void) {
    int base_fds = count_open_fds();
    CHECK(base_fds > 0);

    uint64_t d = vein_wl_display_create();
    CHECK(d != 0);

    int fd_a = -1, fd_b = -1;
    uint64_t cid_a = make_client(d, VEIN_CLIENT_CAP_DEFAULT, &fd_a);
    uint64_t cid_b = make_client(d, VEIN_CLIENT_CAP_DEFAULT, &fd_b);
    WClient ca = { .fd = fd_a, .len = 0, .pos = 0 };
    WClient cb = { .fd = fd_b, .len = 0, .pos = 0 };

    /* -------- invalid obj_id / arg_count -------- */
    VeinWlArg zero = {0};
    CHECK(vein_wl_post_event(UINT64_MAX, 0, &zero, 0, NULL, 0) == -1);
    CHECK(vein_wl_post_event(0, 0, &zero, 0, NULL, 0) == -1);

    uint64_t surf_a = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_surface, 1);
    uint64_t surf_b = vein_wl_resource_create_server(cid_b, VEIN_IFACE_wl_surface, 1);
    CHECK(surf_a != 0 && surf_b != 0);
    VeinWlArg too_many[VEIN_MAX_ARGS + 1];
    memset(too_many, 0, sizeof(too_many));
    too_many[0].kind = VEIN_ARG_OBJ;
    too_many[0].obj_id = surf_a;
    CHECK(vein_wl_post_event(surf_a, 0, too_many, VEIN_MAX_ARGS + 1u, NULL, 0) == -1);
    vein_wl_flush_clients(d);
    expect_no_wire(&ca);

    /* -------- object queries -------- */
    uint64_t surf_q = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_surface, 999);
    CHECK(surf_q != 0);
    CHECK(vein_wl_obj_version(surf_q) == 7u); // clamped to wl_surface max
    CHECK(vein_wl_obj_iface(surf_q) == VEIN_IFACE_wl_surface);
    CHECK(vein_wl_obj_client(surf_q) == cid_a);
    uint64_t kb = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_keyboard, 1);
    CHECK(kb != 0);
    CHECK(vein_wl_obj_version(kb) == 1u);
    CHECK(vein_wl_obj_iface(kb) == VEIN_IFACE_wl_keyboard);
    CHECK(vein_wl_obj_client(kb) == cid_a);

    CHECK(vein_wl_obj_version(0) == 0u);
    CHECK(vein_wl_obj_iface(0) == 0xFFFFFFFFu);
    CHECK(vein_wl_obj_client(0) == 0u);
    CHECK(vein_wl_obj_version(UINT64_MAX) == 0u);
    CHECK(vein_wl_obj_iface(UINT64_MAX) == 0xFFFFFFFFu);
    CHECK(vein_wl_obj_client(UINT64_MAX) == 0u);
    CHECK(vein_wl_resource_create_server(cid_a, VEIN_WL_IFACE_COUNT, 1) == 0u);
    CHECK(vein_wl_resource_create_server(0, VEIN_IFACE_wl_surface, 1) == 0u);
    uint64_t gone = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_surface, 1);
    CHECK(gone != 0);
    vein_wl_resource_destroy(gone);
    CHECK(vein_wl_obj_version(gone) == 0u);
    CHECK(vein_wl_obj_iface(gone) == 0xFFFFFFFFu);
    CHECK(vein_wl_obj_client(gone) == 0u);
    CHECK(vein_wl_post_event(gone, 0, &zero, 0, NULL, 0) == -1);

    /* -------- protocol since-version skipping -------- */
    uint64_t out_v1 = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_output, 1);
    CHECK(out_v1 != 0);
    CHECK(vein_wl_obj_version(out_v1) == 1u);
    VeinWlArg sc = {0};
    sc.kind = VEIN_ARG_INT;
    sc.i = 2;
    post_flush(d, out_v1, 3 /* wl_output.scale since 2 */, &sc, 1, NULL, 0, 0);
    expect_no_wire(&ca);
    VeinWlArg nm = {0};
    nm.kind = VEIN_ARG_STR;
    nm.offset = 0;
    nm.len = 3;
    post_flush(d, out_v1, 4 /* wl_output.name since 4 */, &nm, 1,
               (const uint8_t *)"DP1", 3, 0);
    expect_no_wire(&ca);

    // A since-1 event still reaches the v1 client (connection stays healthy).
    VeinWlArg mode_args[4];
    memset(mode_args, 0, sizeof(mode_args));
    mode_args[0].kind = VEIN_ARG_UINT; mode_args[0].u = 3u;
    mode_args[1].kind = VEIN_ARG_INT;  mode_args[1].i = 1920;
    mode_args[2].kind = VEIN_ARG_INT;  mode_args[2].i = 1080;
    mode_args[3].kind = VEIN_ARG_INT;  mode_args[3].i = 60000;
    post_flush(d, out_v1, 1 /* wl_output.mode */, mode_args, 4, NULL, 0, 0);
    WMsg m;
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.obj != 0u);
    CHECK(m.opcode == 1u);
    CHECK(m.payload_len == 16u);
    CHECK(rd_u32(m.payload + 0) == 3u);
    CHECK(rd_i32(m.payload + 4) == 1920);
    CHECK(rd_i32(m.payload + 8) == 1080);
    CHECK(rd_i32(m.payload + 12) == 60000);

    // v4 client receives the since-2 scale event.
    uint64_t out_v4 = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_output, 4);
    CHECK(vein_wl_obj_version(out_v4) == 4u);
    post_flush(d, out_v4, 3, &sc, 1, NULL, 0, 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.obj != 0u);
    CHECK(m.opcode == 3u);
    CHECK(m.payload_len == 4u);
    CHECK(rd_i32(m.payload) == 2);

    /* -------- nullable vs non-nullable objects -------- */
    uint64_t s_obj = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_surface, 1);
    uint64_t s_stale = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_surface, 1);
    uint64_t s_target = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_surface, 1);
    CHECK(s_obj && s_stale && s_target);
    vein_wl_resource_destroy(s_stale);

    VeinWlArg ao = {0};
    ao.kind = VEIN_ARG_OBJ;

    // non-nullable o: stale object -> event skipped entirely
    ao.obj_id = s_stale;
    post_flush(d, s_target, 0 /* wl_surface.enter "o" */, &ao, 1, NULL, 0, 0);
    expect_no_wire(&ca);

    // non-nullable o: cross-client object -> event skipped entirely
    ao.obj_id = surf_b;
    post_flush(d, s_target, 0, &ao, 1, NULL, 0, 0);
    expect_no_wire(&ca);

    // non-nullable o: valid same-client object -> delivered, capture wire id
    ao.obj_id = s_obj;
    post_flush(d, s_target, 0, &ao, 1, NULL, 0, 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.obj != 0u);
    CHECK(m.opcode == 0u);
    CHECK(m.payload_len == 4u);
    uint32_t obj_wire_id = rd_u32(m.payload);
    CHECK(obj_wire_id != 0u);

    // nullable ?o: wl_data_device.selection opcode 5
    uint64_t dd = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_data_device, 4);
    CHECK(dd != 0);

    // valid same-client -> marshals the object wire id
    ao.obj_id = s_obj;
    post_flush(d, dd, 5, &ao, 1, NULL, 0, 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.obj != 0u && m.opcode == 5u && m.payload_len == 4u);
    CHECK(rd_u32(m.payload) == obj_wire_id);

    // stale obj -> NULL allowed, event delivered with object id 0
    ao.obj_id = s_stale;
    post_flush(d, dd, 5, &ao, 1, NULL, 0, 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.opcode == 5u && m.payload_len == 4u);
    CHECK(rd_u32(m.payload) == 0u);

    // cross-client obj -> NULL allowed, event delivered with object id 0
    ao.obj_id = surf_b;
    post_flush(d, dd, 5, &ao, 1, NULL, 0, 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.opcode == 5u && m.payload_len == 4u);
    CHECK(rd_u32(m.payload) == 0u);
    expect_no_wire(&cb); // object belonging to B did not receive anything

    // missing/zero obj_id on nullable -> NULL allowed
    ao.obj_id = 0;
    post_flush(d, dd, 5, &ao, 1, NULL, 0, 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.opcode == 5u && m.payload_len == 4u);
    CHECK(rd_u32(m.payload) == 0u);

    /* -------- nullable vs non-nullable strings -------- */
    uint64_t ds = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_data_source, 4);
    CHECK(ds != 0);
    VeinWlArg sa = {0};
    sa.kind = VEIN_ARG_STR;

    // nullable ?s with explicit NULL marker: len 0, u 1 -> wire string len 0
    sa.offset = 0;
    sa.len = 0;
    sa.u = 1;
    post_flush(d, ds, 0 /* wl_data_source.target "?s" */, &sa, 1, NULL, 0, 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.opcode == 0u && m.payload_len == 4u);
    CHECK(rd_u32(m.payload) == 0u);

    // nullable ?s with payload -> wire string len+1 + NUL
    const char *tp = "text/plain";
    sa.offset = 0;
    sa.len = (uint32_t)strlen(tp);
    sa.u = 0;
    post_flush(d, ds, 0, &sa, 1, (const uint8_t *)tp, strlen(tp), 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.opcode == 0u);
    {
        size_t off = 0;
        char got[64];
        CHECK(payload_get_string(&m, &off, got, sizeof(got)) == (int)strlen(tp));
        CHECK(strcmp(got, tp) == 0);
        CHECK(off == m.payload_len);
    }

    uint64_t doff = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_data_offer, 4);
    CHECK(doff != 0);
    // non-nullable s with NULL marker: empty string, wire string len 1
    sa.offset = 0;
    sa.len = 0;
    sa.u = 1;
    post_flush(d, doff, 0 /* wl_data_offer.offer "s" */, &sa, 1, NULL, 0, 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.opcode == 0u);
    CHECK(m.payload_len == 8u);
    CHECK(rd_u32(m.payload) == 1u);
    CHECK(m.payload[4] == 0u);

    // non-nullable s with payload
    const char *mime = "abc";
    sa.offset = 0;
    sa.len = 3;
    sa.u = 0;
    post_flush(d, doff, 0, &sa, 1, (const uint8_t *)mime, 3, 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.opcode == 0u && m.payload_len == 8u);
    CHECK(rd_u32(m.payload) == 4u);
    CHECK(memcmp(m.payload + 4, "abc\0", 4) == 0);

    /* -------- marshaling roundtrips -------- */
    // INT + STR: wl_output.geometry "iiiiissi"
    VeinWlArg ga[8];
    memset(ga, 0, sizeof(ga));
    const char geom_payload[] = "VeinTestOutput";
    ga[0].kind = VEIN_ARG_INT; ga[0].i = -10;
    ga[1].kind = VEIN_ARG_INT; ga[1].i = 20;
    ga[2].kind = VEIN_ARG_INT; ga[2].i = 508;
    ga[3].kind = VEIN_ARG_INT; ga[3].i = 286;
    ga[4].kind = VEIN_ARG_INT; ga[4].i = 1;
    ga[5].kind = VEIN_ARG_STR; ga[5].offset = 0; ga[5].len = 4;
    ga[6].kind = VEIN_ARG_STR; ga[6].offset = 4; ga[6].len = 10;
    ga[7].kind = VEIN_ARG_INT; ga[7].i = 0;
    post_flush(d, out_v4, 0 /* wl_output.geometry */, ga, 8,
               (const uint8_t *)geom_payload, sizeof(geom_payload) - 1, 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.opcode == 0u);
    CHECK(m.obj != 0u);
    {
        size_t off = 0;
        CHECK(m.payload_len >= 20u);
        CHECK(rd_i32(m.payload + 0) == -10);
        CHECK(rd_i32(m.payload + 4) == 20);
        CHECK(rd_i32(m.payload + 8) == 508);
        CHECK(rd_i32(m.payload + 12) == 286);
        CHECK(rd_i32(m.payload + 16) == 1);
        off = 20;
        char make[64], model[64];
        CHECK(payload_get_string(&m, &off, make, sizeof(make)) == 4);
        CHECK(strcmp(make, "Vein") == 0);
        CHECK(payload_get_string(&m, &off, model, sizeof(model)) == 10);
        CHECK(strcmp(model, "TestOutput") == 0);
        CHECK(off + 4 <= m.payload_len);
        CHECK(rd_i32(m.payload + off) == 0);
        CHECK(off + 4 == m.payload_len);
    }

    // UINT + FIXED: wl_pointer.motion "uff"
    uint64_t ptr = vein_wl_resource_create_server(cid_a, VEIN_IFACE_wl_pointer, 1);
    CHECK(ptr != 0);
    VeinWlArg pa[3];
    memset(pa, 0, sizeof(pa));
    pa[0].kind = VEIN_ARG_UINT; pa[0].u = 42u;
    pa[1].kind = VEIN_ARG_FIXED; pa[1].fixed_raw = 384;   // 1.5
    pa[2].kind = VEIN_ARG_FIXED; pa[2].fixed_raw = -640;  // -2.5
    post_flush(d, ptr, 2 /* wl_pointer.motion */, pa, 3, NULL, 0, 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.opcode == 2u && m.payload_len == 12u);
    CHECK(rd_u32(m.payload + 0) == 42u);
    CHECK(rd_i32(m.payload + 4) == 384);
    CHECK(rd_i32(m.payload + 8) == -640);

    // ARRAY: xdg_toplevel.configure "iia"
    uint64_t tl = vein_wl_resource_create_server(cid_a, VEIN_IFACE_xdg_toplevel, 1);
    CHECK(tl != 0);
    uint32_t states[2] = { 7u, 9u };
    VeinWlArg ta[3];
    memset(ta, 0, sizeof(ta));
    ta[0].kind = VEIN_ARG_INT; ta[0].i = 800;
    ta[1].kind = VEIN_ARG_INT; ta[1].i = 600;
    ta[2].kind = VEIN_ARG_ARRAY; ta[2].offset = 0; ta[2].len = sizeof(states);
    post_flush(d, tl, 0 /* xdg_toplevel.configure */, ta, 3,
               (const uint8_t *)states, sizeof(states), 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.opcode == 0u && m.payload_len == 20u);
    CHECK(rd_i32(m.payload + 0) == 800);
    CHECK(rd_i32(m.payload + 4) == 600);
    CHECK(rd_u32(m.payload + 8) == 8u);
    CHECK(rd_u32(m.payload + 12) == 7u);
    CHECK(rd_u32(m.payload + 16) == 9u);

    // ARRAY with unaligned byte length must be padded on the wire.
    const uint8_t odd[3] = { 'x', 'y', 'z' };
    ta[2].offset = 0;
    ta[2].len = 3;
    post_flush(d, tl, 0, ta, 3, odd, 3, 0);
    CHECK(wait_msg(&ca, &m, 200));
    CHECK(m.opcode == 0u && m.payload_len == 16u);
    CHECK(rd_i32(m.payload + 0) == 800);
    CHECK(rd_i32(m.payload + 4) == 600);
    CHECK(rd_u32(m.payload + 8) == 3u);
    CHECK(memcmp(m.payload + 12, "xyz\0", 4) == 0);

    // FD: wl_keyboard.keymap "uhu" (fd travels via SCM_RIGHTS)
    int pfd[2];
    CHECK(pipe(pfd) == 0);
    const char kbdata[] = "ABCDEFGH";
    CHECK(write(pfd[1], kbdata, sizeof(kbdata) - 1) == (ssize_t)(sizeof(kbdata) - 1));
    VeinWlArg fa[3];
    memset(fa, 0, sizeof(fa));
    fa[0].kind = VEIN_ARG_UINT; fa[0].u = 1u; // XKB_V1
    fa[1].kind = VEIN_ARG_FD; fa[1].fd = pfd[0];
    fa[2].kind = VEIN_ARG_UINT; fa[2].u = (uint32_t)(sizeof(kbdata) - 1);
    post_flush(d, kb, 0 /* wl_keyboard.keymap */, fa, 3, NULL, 0, 0);

    // Restore pfd[0] ownership if libwayland left it open, then verify wire.
    if (fcntl(pfd[0], F_GETFD) != -1) close(pfd[0]);
    close(pfd[1]);

    {
        struct pollfd pp = { .fd = ca.fd, .events = POLLIN, .revents = 0 };
        int pr = poll(&pp, 1, 500);
        CHECK(pr == 1);
        uint8_t rbuf[256];
        struct iovec iov = { .iov_base = rbuf, .iov_len = sizeof(rbuf) };
        char cbuf[CMSG_SPACE(sizeof(int) * 4)];
        memset(cbuf, 0, sizeof(cbuf));
        struct msghdr msg;
        memset(&msg, 0, sizeof(msg));
        msg.msg_iov = &iov;
        msg.msg_iovlen = 1;
        msg.msg_control = cbuf;
        msg.msg_controllen = sizeof(cbuf);
        ssize_t rn = recvmsg(ca.fd, &msg, MSG_DONTWAIT);
        CHECK(rn == 16);
        CHECK(rd_u32(rbuf + 0) != 0u);
        CHECK(rd_u32(rbuf + 4) == ((16u << 16) | 0u));
        CHECK(rd_u32(rbuf + 8) == 1u);
        CHECK(rd_u32(rbuf + 12) == (uint32_t)(sizeof(kbdata) - 1));
        int got_fd = -1;
        for (struct cmsghdr *c = CMSG_FIRSTHDR(&msg); c; c = CMSG_NXTHDR(&msg, c)) {
            if (c->cmsg_level == SOL_SOCKET && c->cmsg_type == SCM_RIGHTS) {
                int cnt = (int)((c->cmsg_len - CMSG_LEN(0)) / sizeof(int));
                CHECK(cnt == 1);
                int f;
                memcpy(&f, CMSG_DATA(c), sizeof(int));
                got_fd = f;
            }
        }
        CHECK(got_fd >= 0);
        char rd[16];
        ssize_t got = read(got_fd, rd, sizeof(kbdata) - 1);
        CHECK(got == (ssize_t)(sizeof(kbdata) - 1));
        CHECK(memcmp(rd, kbdata, sizeof(kbdata) - 1) == 0);
        close(got_fd);
    }

    // Confirm nothing else was delivered after the FD event.
    expect_no_wire(&ca);

    /* -------- cleanup -------- */
    vein_wl_client_destroy(cid_a);
    vein_wl_client_destroy(cid_b);
    close(fd_a);
    close(fd_b);
    vein_wl_display_destroy(d);

    int end_fds = count_open_fds();
    if (end_fds != base_fds) {
        fprintf(stderr, "FD leak: before=%d after=%d\n", base_fds, end_fds);
    }
    CHECK(end_fds == base_fds);
    printf("c_wl_core_post_event: ok\n");
    return 0;
}
