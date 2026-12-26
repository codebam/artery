// Standalone ASan/UBSan test harness for the SHM surface in pkg/vein/c/vein_wl_core.c:
//   - vein_wl_shm_init / vein_wl_shm_buffer_size / vein_wl_shm_copy_buffer / vein_wl_shm_write_buffer
//   - wl_shm pixel formats (ARGB8888, XRGB8888, ABGR8888, XBGR8888) and region clipping
//   - truncated-memfd SIGBUS recovery returning -6 without crashing
//   - vein_wl_create_memfd_with_bytes / vein_wl_close_fd roundtrips
//
// Build & run (from repo root):
//   clang -std=c11 -Wall -Wextra -Wno-unused-parameter -fsanitize=address,undefined \
//     -fno-omit-frame-pointer -Ipkg/vein/c \
//     tests/c_wl_core_shm_memfd.c pkg/vein/c/vein_wl_core.c \
//     pkg/vein/c/vein_wl_protocols.gen.c pkg/vein/c/vein_loop.c \
//     $(pkg-config --cflags --libs wayland-server) -lpthread -o /tmp/c_wl_shm
//   /tmp/c_wl_shm

#define _GNU_SOURCE
#include "vein_abi.h"
#include "vein_wl_protocols.gen.h"
#include "vein_loop.h"

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <unistd.h>
#include <wayland-server-core.h>
#include <wayland-server-protocol.h>

// libwayland's wl_display_init_shm() only whitelists WL_SHM_FORMAT_ARGB8888 and
// WL_SHM_FORMAT_XRGB8888 in wl_shm_pool.create_buffer (any other format is
// answered with WL_SHM_ERROR_INVALID_FORMAT and the client is disconnected).
// vein_wl_shm_write_buffer() also handles ABGR8888/XBGR8888 (and rejects other
// formats with -4), so the harness registers those formats on the display it
// creates. vein_wl_shm_init() -> wl_display_init_shm() resolves to this
// executable-local definition; forward to libwayland-server via RTLD_NEXT and
// then extend the format allowlist.
int wl_display_init_shm(struct wl_display *display) {
    typedef int (*wl_display_init_shm_fn)(struct wl_display *);
    static wl_display_init_shm_fn real_init = NULL;
    if (!real_init) {
        void *sym = dlsym(RTLD_NEXT, "wl_display_init_shm");
        memcpy(&real_init, &sym, sizeof(real_init));
    }
    if (!real_init) return -1;
    int rc = real_init(display);
    if (rc != 0) return rc;
    wl_display_add_shm_format(display, WL_SHM_FORMAT_ABGR8888);
    wl_display_add_shm_format(display, WL_SHM_FORMAT_XBGR8888);
    wl_display_add_shm_format(display, WL_SHM_FORMAT_RGB565);
    return 0;
}

static int g_checks = 0;
static int g_failures = 0;

#define CHECK(cond) do { \
    g_checks++; \
    if (!(cond)) { \
        g_failures++; \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
    } \
} while (0)

#define CHECK_EQ_U64(actual, expected) do { \
    uint64_t _a = (uint64_t)(actual); \
    uint64_t _e = (uint64_t)(expected); \
    g_checks++; \
    if (_a != _e) { \
        g_failures++; \
        fprintf(stderr, "FAIL %s:%d: %s = 0x%llx, expected 0x%llx\n", \
                __FILE__, __LINE__, #actual, \
                (unsigned long long)_a, (unsigned long long)_e); \
    } \
} while (0)

#define CHECK_EQ_I32(actual, expected) do { \
    int32_t _a = (int32_t)(actual); \
    int32_t _e = (int32_t)(expected); \
    g_checks++; \
    if (_a != _e) { \
        g_failures++; \
        fprintf(stderr, "FAIL %s:%d: %s = %d, expected %d\n", \
                __FILE__, __LINE__, #actual, (int)_a, (int)_e); \
    } \
} while (0)

static void check_mem(const uint8_t *got, const uint8_t *want, size_t n, int line) {
    g_checks++;
    if (memcmp(got, want, n) != 0) {
        g_failures++;
        fprintf(stderr, "FAIL %s:%d: memory mismatch (%zu bytes)\n", __FILE__, line, n);
        for (size_t i = 0; i < n; i++) {
            if (got[i] != want[i]) {
                fprintf(stderr, "  first diff at byte %zu: got 0x%02x, want 0x%02x\n",
                        i, got[i], want[i]);
                break;
            }
        }
    }
}
#define CHECK_MEM(got, want, n) check_mem((got), (want), (n), __LINE__)

// --- Minimal Wayland wire client for format-parameterised wl_shm buffers ---
// Mirrors vein_loop_test_shm_client_attach but lets the caller choose the
// wl_shm format; the shared helper only creates ARGB8888 buffers.

static int wire_send(int fd, const void *buf, size_t len, int attach_fd) {
    struct iovec iov;
    iov.iov_base = (void *)buf;
    iov.iov_len = len;
    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    union {
        struct cmsghdr hdr;
        char buf[CMSG_SPACE(sizeof(int))];
    } cmsg_buf;
    memset(&cmsg_buf, 0, sizeof(cmsg_buf));
    if (attach_fd >= 0) {
        msg.msg_control = cmsg_buf.buf;
        msg.msg_controllen = sizeof(cmsg_buf.buf);
        struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
        cmsg->cmsg_level = SOL_SOCKET;
        cmsg->cmsg_type = SCM_RIGHTS;
        cmsg->cmsg_len = CMSG_LEN(sizeof(int));
        memcpy(CMSG_DATA(cmsg), &attach_fd, sizeof(int));
    }
    ssize_t n = sendmsg(fd, &msg, MSG_NOSIGNAL);
    return (n == (ssize_t)len) ? 0 : -1;
}

static size_t put_u32(uint8_t *dst, size_t off, uint32_t v) {
    memcpy(dst + off, &v, 4u);
    return off + 4u;
}

static size_t put_str(uint8_t *dst, size_t off, const char *s) {
    uint32_t slen = (uint32_t)strlen(s) + 1u;
    off = put_u32(dst, off, slen);
    memcpy(dst + off, s, slen);
    off += slen;
    while (off % 4u != 0u) dst[off++] = 0;
    return off;
}

static uint32_t read_u32(const uint8_t *src) {
    uint32_t v = 0;
    memcpy(&v, src, 4u);
    return v;
}

static int32_t shm_client_attach_fmt(int32_t client_fd, int32_t memfd, uint32_t pool_size,
                                     uint32_t width, uint32_t height, uint32_t stride,
                                     uint32_t format) {
    if (client_fd < 0 || memfd < 0) return -EINVAL;

    uint8_t rbuf[4096];
    ssize_t rn = recv(client_fd, rbuf, sizeof(rbuf), MSG_DONTWAIT);
    if (rn <= 0) return -2;

    uint32_t shm_name = 0;
    uint32_t comp_name = 0;
    size_t pos = 0;
    while (pos + 8u <= (size_t)rn) {
        uint32_t sender = read_u32(rbuf + pos);
        uint32_t word = read_u32(rbuf + pos + 4u);
        uint32_t sz = word >> 16;
        uint32_t op = word & 0xFFFFu;
        if (sz < 8u || pos + sz > (size_t)rn) break;
        if (sender == 2u && op == 0u && sz >= 20u) {
            uint32_t name = read_u32(rbuf + pos + 8u);
            uint32_t slen = read_u32(rbuf + pos + 12u);
            if (slen > 0u && pos + 16u + slen <= pos + sz) {
                const char *iface = (const char *)(rbuf + pos + 16u);
                if (iface[slen - 1u] == '\0') {
                    if (strcmp(iface, "wl_shm") == 0) shm_name = name;
                    if (strcmp(iface, "wl_compositor") == 0) comp_name = name;
                }
            }
        }
        pos += sz;
    }
    if (shm_name == 0u || comp_name == 0u) return -4;

    uint8_t msg[512];
    size_t off = 0;

    // wl_registry@2.bind(comp_name, "wl_compositor", 4, 4)
    size_t start1 = off;
    off = put_u32(msg, off, 2u);
    size_t sz1 = off;
    off += 4u;
    off = put_u32(msg, off, comp_name);
    off = put_str(msg, off, "wl_compositor");
    off = put_u32(msg, off, 4u);
    off = put_u32(msg, off, 4u);
    put_u32(msg, sz1, ((uint32_t)(off - start1) << 16) | 0u);

    // wl_registry@2.bind(shm_name, "wl_shm", 1, 5)
    size_t start2 = off;
    off = put_u32(msg, off, 2u);
    size_t sz2 = off;
    off += 4u;
    off = put_u32(msg, off, shm_name);
    off = put_str(msg, off, "wl_shm");
    off = put_u32(msg, off, 1u);
    off = put_u32(msg, off, 5u);
    put_u32(msg, sz2, ((uint32_t)(off - start2) << 16) | 0u);
    if (wire_send(client_fd, msg, off, -1) != 0) return -5;

    // wl_shm(5).create_pool(new_id=6, fd=memfd, size=pool_size)
    off = 0;
    off = put_u32(msg, off, 5u);
    off = put_u32(msg, off, (16u << 16) | 0u);
    off = put_u32(msg, off, 6u);
    off = put_u32(msg, off, pool_size);
    if (wire_send(client_fd, msg, off, memfd) != 0) return -6;

    // wl_shm_pool(6).create_buffer(7, 0, w, h, stride, format)
    // wl_compositor(4).create_surface(8)
    // wl_surface(8).attach(7, 0, 0)
    // wl_surface(8).commit()
    off = 0;
    off = put_u32(msg, off, 6u);
    off = put_u32(msg, off, (32u << 16) | 0u);
    off = put_u32(msg, off, 7u);
    off = put_u32(msg, off, 0u);
    off = put_u32(msg, off, width);
    off = put_u32(msg, off, height);
    off = put_u32(msg, off, stride);
    off = put_u32(msg, off, format);

    off = put_u32(msg, off, 4u);
    off = put_u32(msg, off, (12u << 16) | 0u);
    off = put_u32(msg, off, 8u);

    off = put_u32(msg, off, 8u);
    off = put_u32(msg, off, (20u << 16) | 1u);
    off = put_u32(msg, off, 7u);
    off = put_u32(msg, off, 0u);
    off = put_u32(msg, off, 0u);

    off = put_u32(msg, off, 8u);
    off = put_u32(msg, off, (8u << 16) | 6u);

    if (wire_send(client_fd, msg, off, -1) != 0) return -7;
    return 0;
}

// --- SHM fixture: display + compositor + wl_shm + socketpair client + attached buffer ---

typedef struct {
    uint64_t disp;
    int32_t cli_fd;
    int32_t memfd;
    uint32_t comp_global;
    uint64_t buffer_id;
    uint64_t surface_id;
    uint32_t width;
    uint32_t height;
    uint32_t stride;
    uint32_t format;
    uint32_t pool_size;
} ShmFixture;

static void fixture_init_empty(ShmFixture *f) {
    memset(f, 0, sizeof(*f));
    f->cli_fd = -1;
    f->memfd = -1;
}

static void fixture_destroy(ShmFixture *f) {
    if (f->cli_fd >= 0) close(f->cli_fd);
    if (f->memfd >= 0) vein_loop_test_memfd_close(f->memfd);
    if (f->disp != 0u) vein_wl_display_destroy(f->disp);
    fixture_init_empty(f);
}

static int fixture_ready(const ShmFixture *f) {
    return f->disp != 0u && f->buffer_id != 0u && f->surface_id != 0u;
}

static int32_t fixture_create(ShmFixture *f, uint32_t width, uint32_t height, uint32_t stride,
                              uint32_t pool_size, uint32_t format,
                              const uint8_t *fill, size_t fill_len) {
    fixture_init_empty(f);
    f->width = width;
    f->height = height;
    f->stride = stride;
    f->format = format;
    f->pool_size = pool_size;

    f->disp = vein_wl_display_create();
    if (f->disp == 0u) return -1;

    f->comp_global = vein_wl_global_create(f->disp, VEIN_IFACE_wl_compositor, 6u,
                                           VEIN_CLIENT_CAP_DEFAULT, 0u);
    if (f->comp_global == 0u) goto fail;
    if (vein_wl_shm_init(f->disp) != 0) goto fail;

    f->memfd = vein_loop_test_memfd_create("vein-c-shm", pool_size);
    if (f->memfd < 0) goto fail;
    if (fill && fill_len > 0u) {
        int32_t wn = vein_loop_test_memfd_write(f->memfd, 0u, fill, fill_len);
        if (wn < 0 || (size_t)wn != fill_len) goto fail;
    }

    int32_t srv_fd = -1;
    int32_t cli_fd = -1;
    if (vein_loop_test_socketpair(&srv_fd, &cli_fd) != 0) goto fail;
    uint64_t cid = vein_wl_client_create_fd(f->disp, srv_fd, VEIN_CLIENT_CAP_DEFAULT);
    if (cid == 0u) {
        close(srv_fd);
        close(cli_fd);
        goto fail;
    }
    f->cli_fd = cli_fd;

    if (vein_loop_test_shm_client_hello(f->cli_fd) != 0) goto fail;
    (void)vein_wl_dispatch_once(f->disp, 50);

    int32_t arc;
    if (format == (uint32_t)WL_SHM_FORMAT_ARGB8888) {
        arc = vein_loop_test_shm_client_attach(f->cli_fd, f->memfd, pool_size,
                                               width, height, stride);
    } else {
        arc = shm_client_attach_fmt(f->cli_fd, f->memfd, pool_size, width, height,
                                    stride, format);
    }
    if (arc != 0) goto fail;
    (void)vein_wl_dispatch_once(f->disp, 50);

    VeinWlEvent ev;
    uint8_t payload[1024];
    while (vein_wl_pop_event(f->disp, &ev, payload, sizeof(payload)) == 1) {
        if (ev.kind == VEIN_WL_EV_REQUEST && ev.iface_idx == VEIN_IFACE_wl_surface &&
            ev.opcode == 1u && ev.arg_count >= 1u) {
            f->buffer_id = ev.args[0].obj_id;
            f->surface_id = ev.obj_id;
        }
    }
    if (f->buffer_id == 0u || f->surface_id == 0u) goto fail;
    return 0;

fail:
    fixture_destroy(f);
    return -1;
}

static void reset_memfd_zero(int32_t fd, uint32_t len) {
    uint8_t zeros[256];
    CHECK(len <= sizeof(zeros));
    if (len > sizeof(zeros)) return;
    memset(zeros, 0, len);
    CHECK_EQ_I32(vein_loop_test_memfd_write(fd, 0u, zeros, len), (int32_t)len);
}

static void copy_and_check(ShmFixture *f, const uint8_t *expect, size_t len, int line) {
    uint8_t got[256];
    if (len > sizeof(got)) {
        g_checks++;
        g_failures++;
        fprintf(stderr, "FAIL %s:%d: copy_and_check buffer too large (%zu)\n", __FILE__, line, len);
        return;
    }
    VeinShmCopyMeta meta;
    memset(&meta, 0, sizeof(meta));
    int32_t rc = vein_wl_shm_copy_buffer(f->buffer_id, got, len, &meta);
    g_checks++;
    if (rc != 0) {
        g_failures++;
        fprintf(stderr, "FAIL %s:%d: copy_buffer returned %d\n", __FILE__, line, (int)rc);
        return;
    }
    CHECK_MEM(got, expect, len);
}

// --- memfd / close_fd helpers ---

static void test_memfd_helpers(void) {
    // NULL data with a non-zero length is rejected.
    CHECK_EQ_I32(vein_wl_create_memfd_with_bytes(NULL, 1u), -1);
    CHECK_EQ_I32(vein_wl_create_memfd_with_bytes(NULL, 64u), -1);

    // NULL + 0 is a valid empty memfd.
    int32_t fd = vein_wl_create_memfd_with_bytes(NULL, 0u);
    CHECK(fd >= 0);
    if (fd >= 0) {
        CHECK_EQ_U64((uint64_t)lseek(fd, 0, SEEK_END), 0u);
        int flags = fcntl(fd, F_GETFD);
        CHECK(flags >= 0 && (flags & FD_CLOEXEC) != 0);
        char b = 1;
        CHECK_EQ_I32((int32_t)read(fd, &b, 1), 0);
        vein_wl_close_fd(fd);
        errno = 0;
        CHECK_EQ_I32(fcntl(fd, F_GETFD), -1);
        CHECK_EQ_I32(errno, EBADF);
    }

    // Non-NULL + 0 also yields an empty memfd positioned at 0.
    uint8_t dummy = 0x5a;
    fd = vein_wl_create_memfd_with_bytes(&dummy, 0u);
    CHECK(fd >= 0);
    if (fd >= 0) {
        struct stat st;
        CHECK_EQ_I32(fstat(fd, &st), 0);
        CHECK_EQ_U64((uint64_t)st.st_size, 0u);
        CHECK_EQ_U64((uint64_t)lseek(fd, 0, SEEK_CUR), 0u);
        vein_wl_close_fd(fd);
    }

    // Small payload roundtrip, including bytes >= 0x80 and NUL.
    static const uint8_t payload[5] = { 0x00, 0x01, 0x7f, 0x80, 0xff };
    fd = vein_wl_create_memfd_with_bytes(payload, sizeof(payload));
    CHECK(fd >= 0);
    if (fd >= 0) {
        uint8_t rbuf[8];
        memset(rbuf, 0, sizeof(rbuf));
        CHECK_EQ_U64((uint64_t)lseek(fd, 0, SEEK_CUR), 0u);
        ssize_t n = read(fd, rbuf, sizeof(rbuf));
        CHECK_EQ_U64((uint64_t)n, sizeof(payload));
        CHECK_MEM(rbuf, payload, sizeof(payload));
        CHECK_EQ_I32((int32_t)read(fd, rbuf, 1), 0);
        vein_wl_close_fd(fd);
    }

    // Larger payload exercises the write loop and full readback.
    const size_t big_len = 100000u;
    uint8_t *big = (uint8_t *)malloc(big_len);
    CHECK(big != NULL);
    if (big) {
        for (size_t i = 0; i < big_len; i++) big[i] = (uint8_t)(i * 7u + 3u);
        fd = vein_wl_create_memfd_with_bytes(big, big_len);
        CHECK(fd >= 0);
        if (fd >= 0) {
            struct stat st;
            CHECK_EQ_I32(fstat(fd, &st), 0);
            CHECK_EQ_U64((uint64_t)st.st_size, (uint64_t)big_len);
            uint8_t *rbig = (uint8_t *)malloc(big_len);
            CHECK(rbig != NULL);
            if (rbig) {
                size_t got = 0;
                while (got < big_len) {
                    ssize_t n = read(fd, rbig + got, big_len - got);
                    if (n <= 0) break;
                    got += (size_t)n;
                }
                CHECK_EQ_U64((uint64_t)got, (uint64_t)big_len);
                CHECK_MEM(rbig, big, big_len);
                free(rbig);
            }
            vein_wl_close_fd(fd);
        }
        free(big);
    }

    // close_fd ignores negative handles and closes valid ones.
    vein_wl_close_fd(-1);
    vein_wl_close_fd(-42);
    int p[2] = { -1, -1 };
    CHECK_EQ_I32(pipe(p), 0);
    if (p[0] >= 0) {
        vein_wl_close_fd(p[0]);
        errno = 0;
        CHECK_EQ_I32(fcntl(p[0], F_GETFD), -1);
        CHECK_EQ_I32(errno, EBADF);
        close(p[1]);
    }
}

// --- vein_wl_shm_init and invalid handle handling ---

static void test_shm_init_validation(void) {
    CHECK_EQ_I32(vein_wl_shm_init(0u), -1);
    CHECK_EQ_I32(vein_wl_shm_init(0xdeadbeefULL), -1);
    CHECK_EQ_I32(vein_wl_shm_init(~0ULL), -1);

    uint64_t disp = vein_wl_display_create();
    CHECK(disp != 0u);
    if (disp != 0u) {
        CHECK_EQ_I32(vein_wl_shm_init(disp), 0);
        vein_wl_display_destroy(disp);
        CHECK_EQ_I32(vein_wl_shm_init(disp), -1); // stale handle after destroy
    }

    CHECK_EQ_U64(vein_wl_shm_buffer_size(0u), 0u);
    CHECK_EQ_U64(vein_wl_shm_buffer_size(~0ULL), 0u);
    CHECK_EQ_U64(vein_wl_shm_buffer_size(0x12345678ULL), 0u);
}

// --- buffer size and copy_buffer ---

static void test_shm_buffer_size_and_copy(void) {
    ShmFixture f;
    CHECK_EQ_I32(fixture_create(&f, 4u, 4u, 16u, 64u,
                                (uint32_t)WL_SHM_FORMAT_ARGB8888, NULL, 0u), 0);
    if (!fixture_ready(&f)) return;

    CHECK_EQ_U64(vein_wl_obj_iface(f.buffer_id), VEIN_IFACE_wl_buffer);
    CHECK_EQ_U64(vein_wl_obj_iface(f.surface_id), VEIN_IFACE_wl_surface);

    CHECK_EQ_U64(vein_wl_shm_buffer_size(f.buffer_id), 64u);
    CHECK_EQ_U64(vein_wl_shm_buffer_size(f.surface_id), 0u);
    CHECK_EQ_U64(vein_wl_shm_buffer_size(0u), 0u);
    CHECK_EQ_U64(vein_wl_shm_buffer_size(~0ULL), 0u);

    // Fill the backing memfd with a known pattern and copy it out.
    uint8_t pattern[64];
    for (size_t i = 0; i < sizeof(pattern); i++) pattern[i] = (uint8_t)(i * 5u + 1u);
    CHECK_EQ_I32(vein_loop_test_memfd_write(f.memfd, 0u, pattern, sizeof(pattern)),
                 (int32_t)sizeof(pattern));

    uint8_t dst[64];
    memset(dst, 0xcd, sizeof(dst));
    VeinShmCopyMeta meta;
    memset(&meta, 0, sizeof(meta));
    CHECK_EQ_I32(vein_wl_shm_copy_buffer(f.buffer_id, dst, sizeof(dst), &meta), 0);
    CHECK_EQ_U64(meta.width, 4u);
    CHECK_EQ_U64(meta.height, 4u);
    CHECK_EQ_U64(meta.stride, 16u);
    CHECK_EQ_U64(meta.format, (uint64_t)WL_SHM_FORMAT_ARGB8888);
    CHECK_EQ_I32(meta.offset, 0);
    CHECK_EQ_U64(meta.data_len, 64u);
    CHECK_MEM(dst, pattern, sizeof(pattern));

    // Exact-fit succeeds; too-small destination capacity returns -4.
    memset(dst, 0xcd, sizeof(dst));
    CHECK_EQ_I32(vein_wl_shm_copy_buffer(f.buffer_id, dst, 64u, &meta), 0);
    CHECK_EQ_I32(vein_wl_shm_copy_buffer(f.buffer_id, dst, 60u, &meta), -4);
    CHECK_EQ_I32(vein_wl_shm_copy_buffer(f.buffer_id, dst, 0u, &meta), -4);

    // Invalid object handles, non-shm objects and missing metadata.
    CHECK_EQ_I32(vein_wl_shm_copy_buffer(0u, dst, sizeof(dst), &meta), -1);
    CHECK_EQ_I32(vein_wl_shm_copy_buffer(~0ULL, dst, sizeof(dst), &meta), -1);
    CHECK_EQ_I32(vein_wl_shm_copy_buffer(f.buffer_id, dst, sizeof(dst), NULL), -1);
    CHECK_EQ_I32(vein_wl_shm_copy_buffer(f.surface_id, dst, sizeof(dst), &meta), -2);

    fixture_destroy(&f);

    // Non-packed stride: buffer size is stride * height, not width * height * 4.
    ShmFixture g;
    CHECK_EQ_I32(fixture_create(&g, 3u, 2u, 16u, 32u,
                                (uint32_t)WL_SHM_FORMAT_ARGB8888, NULL, 0u), 0);
    if (fixture_ready(&g)) {
        CHECK_EQ_U64(vein_wl_shm_buffer_size(g.buffer_id), 32u);
        uint8_t gdst[32];
        memset(gdst, 0x11, sizeof(gdst));
        VeinShmCopyMeta gmeta;
        memset(&gmeta, 0, sizeof(gmeta));
        CHECK_EQ_I32(vein_wl_shm_copy_buffer(g.buffer_id, gdst, sizeof(gdst), &gmeta), 0);
        CHECK_EQ_U64(gmeta.width, 3u);
        CHECK_EQ_U64(gmeta.height, 2u);
        CHECK_EQ_U64(gmeta.stride, 16u);
        CHECK_EQ_U64(gmeta.data_len, 32u);
    }
    fixture_destroy(&g);
}

// --- write_buffer: ARGB8888 ---

static const uint8_t kSrc2x2[2 * 2 * 4] = {
    0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88,
    0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x01, 0x02,
};
static const uint8_t kFallback[4] = { 0x00, 0x00, 0x00, 0xff };

static void test_write_buffer_argb(void) {
    ShmFixture f;
    CHECK_EQ_I32(fixture_create(&f, 4u, 4u, 16u, 64u,
                                (uint32_t)WL_SHM_FORMAT_ARGB8888, NULL, 0u), 0);
    if (!fixture_ready(&f)) return;

    CHECK_EQ_I32(vein_wl_shm_write_buffer(f.buffer_id, kSrc2x2, sizeof(kSrc2x2),
                                          2u, 2u, 8u, 0, 0), 0);

    uint8_t expect[64];
    memset(expect, 0, sizeof(expect));
    // Row 0: two source pixels, then opaque-black out-of-range pixels.
    memcpy(expect + 0 * 16 + 0, kSrc2x2 + 0, 4);
    memcpy(expect + 0 * 16 + 4, kSrc2x2 + 4, 4);
    memcpy(expect + 0 * 16 + 8, kFallback, 4);
    memcpy(expect + 0 * 16 + 12, kFallback, 4);
    // Row 1: same for the second source row.
    memcpy(expect + 1 * 16 + 0, kSrc2x2 + 8, 4);
    memcpy(expect + 1 * 16 + 4, kSrc2x2 + 12, 4);
    memcpy(expect + 1 * 16 + 8, kFallback, 4);
    memcpy(expect + 1 * 16 + 12, kFallback, 4);
    // Rows 2-3: out-of-range rows are zeroed (transparent black).
    copy_and_check(&f, expect, sizeof(expect), __LINE__);

    fixture_destroy(&f);
}

// --- write_buffer: XRGB8888 forces opaque alpha ---

static void test_write_buffer_xrgb_opaque_alpha(void) {
    ShmFixture f;
    CHECK_EQ_I32(fixture_create(&f, 4u, 4u, 16u, 64u,
                                (uint32_t)WL_SHM_FORMAT_XRGB8888, NULL, 0u), 0);
    if (!fixture_ready(&f)) return;

    uint8_t src[64];
    uint8_t expect[64];
    for (size_t i = 0; i < 16u; i++) {
        uint8_t r = (uint8_t)(0xf0u - i * 7u);
        uint8_t g = (uint8_t)(i * 29u + 0x20u);
        uint8_t b = (uint8_t)(i * 13u + 1u);
        uint8_t a = (uint8_t)i; // includes 0x00 input alpha
        src[i * 4u + 0u] = r;
        src[i * 4u + 1u] = g;
        src[i * 4u + 2u] = b;
        src[i * 4u + 3u] = a;
        expect[i * 4u + 0u] = r;
        expect[i * 4u + 1u] = g;
        expect[i * 4u + 2u] = b;
        expect[i * 4u + 3u] = 0xffu;
    }

    CHECK_EQ_I32(vein_wl_shm_write_buffer(f.buffer_id, src, sizeof(src),
                                          4u, 4u, 16u, 0, 0), 0);
    copy_and_check(&f, expect, sizeof(expect), __LINE__);

    fixture_destroy(&f);
}

// --- write_buffer: ABGR8888 / XBGR8888 swizzle ---

static void fill_rgba_pattern(uint8_t src[64], uint8_t expect[64], int opaque) {
    for (size_t i = 0; i < 16u; i++) {
        uint8_t r = (uint8_t)(0xf0u - i * 7u);
        uint8_t g = (uint8_t)(i * 29u + 0x20u);
        uint8_t b = (uint8_t)(i * 13u + 1u);
        uint8_t a = (uint8_t)(i * 5u + 3u);
        src[i * 4u + 0u] = r;
        src[i * 4u + 1u] = g;
        src[i * 4u + 2u] = b;
        src[i * 4u + 3u] = a;
        expect[i * 4u + 0u] = b; // swizzled: stored byte 0 takes source byte 2
        expect[i * 4u + 1u] = g;
        expect[i * 4u + 2u] = r;
        expect[i * 4u + 3u] = opaque ? 0xffu : a;
    }
}

static void test_write_buffer_abgr_swizzle(void) {
    ShmFixture f;
    CHECK_EQ_I32(fixture_create(&f, 4u, 4u, 16u, 64u,
                                (uint32_t)WL_SHM_FORMAT_ABGR8888, NULL, 0u), 0);
    if (fixture_ready(&f)) {
        uint8_t src[64];
        uint8_t expect[64];
        fill_rgba_pattern(src, expect, 0);
        CHECK_EQ_I32(vein_wl_shm_write_buffer(f.buffer_id, src, sizeof(src),
                                              4u, 4u, 16u, 0, 0), 0);
        copy_and_check(&f, expect, sizeof(expect), __LINE__);
    }
    fixture_destroy(&f);

    ShmFixture g;
    CHECK_EQ_I32(fixture_create(&g, 4u, 4u, 16u, 64u,
                                (uint32_t)WL_SHM_FORMAT_XBGR8888, NULL, 0u), 0);
    if (fixture_ready(&g)) {
        uint8_t src[64];
        uint8_t expect[64];
        fill_rgba_pattern(src, expect, 1);
        CHECK_EQ_I32(vein_wl_shm_write_buffer(g.buffer_id, src, sizeof(src),
                                              4u, 4u, 16u, 0, 0), 0);
        copy_and_check(&g, expect, sizeof(expect), __LINE__);
    }
    fixture_destroy(&g);
}

// --- write_buffer: negative / out-of-bounds reg_x / reg_y clipping ---

static void test_write_buffer_reg_clipping(void) {
    ShmFixture f;
    CHECK_EQ_I32(fixture_create(&f, 4u, 4u, 16u, 64u,
                                (uint32_t)WL_SHM_FORMAT_ARGB8888, NULL, 0u), 0);
    if (!fixture_ready(&f)) return;

    uint8_t expect[64];

    // reg_x = -1, reg_y = -1: top row and left column clipped.
    reset_memfd_zero(f.memfd, 64u);
    CHECK_EQ_I32(vein_wl_shm_write_buffer(f.buffer_id, kSrc2x2, sizeof(kSrc2x2),
                                          2u, 2u, 8u, -1, -1), 0);
    memset(expect, 0, sizeof(expect));
    // row 0: sy = -1 -> zeroed row
    // row 1: sy = 0 -> fallback, src(0,0), src(1,0), fallback
    memcpy(expect + 1 * 16 + 0, kFallback, 4);
    memcpy(expect + 1 * 16 + 4, kSrc2x2 + 0, 4);
    memcpy(expect + 1 * 16 + 8, kSrc2x2 + 4, 4);
    memcpy(expect + 1 * 16 + 12, kFallback, 4);
    // row 2: sy = 1 -> fallback, src(0,1), src(1,1), fallback
    memcpy(expect + 2 * 16 + 0, kFallback, 4);
    memcpy(expect + 2 * 16 + 4, kSrc2x2 + 8, 4);
    memcpy(expect + 2 * 16 + 8, kSrc2x2 + 12, 4);
    memcpy(expect + 2 * 16 + 12, kFallback, 4);
    // row 3: sy = 2 -> zeroed row
    copy_and_check(&f, expect, sizeof(expect), __LINE__);

    // reg_x = 3, reg_y = 1: first row valid but all x out-of-range,
    // remaining rows y out-of-range.
    reset_memfd_zero(f.memfd, 64u);
    CHECK_EQ_I32(vein_wl_shm_write_buffer(f.buffer_id, kSrc2x2, sizeof(kSrc2x2),
                                          2u, 2u, 8u, 3, 1), 0);
    memset(expect, 0, sizeof(expect));
    for (size_t col = 0; col < 4u; col++) {
        memcpy(expect + col * 4u, kFallback, 4);
    }
    copy_and_check(&f, expect, sizeof(expect), __LINE__);

    // Far out-of-bounds positive offsets: every row out-of-range -> zeroed.
    reset_memfd_zero(f.memfd, 64u);
    CHECK_EQ_I32(vein_wl_shm_write_buffer(f.buffer_id, kSrc2x2, sizeof(kSrc2x2),
                                          2u, 2u, 8u, 100, 100), 0);
    memset(expect, 0, sizeof(expect));
    copy_and_check(&f, expect, sizeof(expect), __LINE__);

    // Far out-of-bounds negative offsets: every row before the source -> zeroed.
    reset_memfd_zero(f.memfd, 64u);
    CHECK_EQ_I32(vein_wl_shm_write_buffer(f.buffer_id, kSrc2x2, sizeof(kSrc2x2),
                                          2u, 2u, 8u, -100, -100), 0);
    memset(expect, 0, sizeof(expect));
    copy_and_check(&f, expect, sizeof(expect), __LINE__);

    fixture_destroy(&f);
}

// --- write_buffer: source stride padding and truncated source length ---

static void test_write_buffer_src_stride_and_truncation(void) {
    ShmFixture f;
    CHECK_EQ_I32(fixture_create(&f, 2u, 2u, 8u, 16u,
                                (uint32_t)WL_SHM_FORMAT_ARGB8888, NULL, 0u), 0);
    if (!fixture_ready(&f)) return;

    // Source stride 12 for a 2x2 image: 4 bytes of padding per row ignored.
    const uint8_t src_padded[2 * 12] = {
        0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0xee, 0xee, 0xee, 0xee,
        0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x01, 0x02, 0xee, 0xee, 0xee, 0xee,
    };
    uint8_t expect[16];
    memcpy(expect + 0, src_padded + 0, 8);
    memcpy(expect + 8, src_padded + 12, 8);

    reset_memfd_zero(f.memfd, 16u);
    CHECK_EQ_I32(vein_wl_shm_write_buffer(f.buffer_id, src_padded, sizeof(src_padded),
                                          2u, 2u, 12u, 0, 0), 0);
    copy_and_check(&f, expect, sizeof(expect), __LINE__);

    // Truncated source length (only row 0 available): row 1 pixels fall back
    // to opaque black instead of reading past src_len.
    reset_memfd_zero(f.memfd, 16u);
    CHECK_EQ_I32(vein_wl_shm_write_buffer(f.buffer_id, kSrc2x2, 8u,
                                          2u, 2u, 8u, 0, 0), 0);
    memcpy(expect + 0, kSrc2x2 + 0, 8);
    memcpy(expect + 8, kFallback, 4);
    memcpy(expect + 12, kFallback, 4);
    copy_and_check(&f, expect, sizeof(expect), __LINE__);

    fixture_destroy(&f);
}

// --- write_buffer: invalid handles / unsupported formats ---

static void test_write_buffer_errors(void) {
    ShmFixture f;
    CHECK_EQ_I32(fixture_create(&f, 4u, 4u, 16u, 64u,
                                (uint32_t)WL_SHM_FORMAT_ARGB8888, NULL, 0u), 0);
    if (fixture_ready(&f)) {
        uint8_t src[64];
        memset(src, 0, sizeof(src));
        CHECK_EQ_I32(vein_wl_shm_write_buffer(0u, src, sizeof(src), 4u, 4u, 16u, 0, 0), -1);
        CHECK_EQ_I32(vein_wl_shm_write_buffer(~0ULL, src, sizeof(src), 4u, 4u, 16u, 0, 0), -1);
        CHECK_EQ_I32(vein_wl_shm_write_buffer(f.buffer_id, NULL, sizeof(src),
                                              4u, 4u, 16u, 0, 0), -1);
        CHECK_EQ_I32(vein_wl_shm_write_buffer(f.surface_id, src, sizeof(src),
                                              4u, 4u, 16u, 0, 0), -2);
    }
    fixture_destroy(&f);

    // Unsupported pixel format: wl_shm buffer exists, write_buffer returns -4,
    // while raw copy_buffer still reports the buffer's format.
    ShmFixture u;
    CHECK_EQ_I32(fixture_create(&u, 4u, 4u, 16u, 64u,
                                (uint32_t)WL_SHM_FORMAT_RGB565, NULL, 0u), 0);
    if (fixture_ready(&u)) {
        uint8_t src[64];
        memset(src, 0, sizeof(src));
        CHECK_EQ_I32(vein_wl_shm_write_buffer(u.buffer_id, src, sizeof(src),
                                              4u, 4u, 16u, 0, 0), -4);
        uint8_t raw[64];
        memset(raw, 0, sizeof(raw));
        VeinShmCopyMeta meta;
        memset(&meta, 0, sizeof(meta));
        CHECK_EQ_I32(vein_wl_shm_copy_buffer(u.buffer_id, raw, sizeof(raw), &meta), 0);
        CHECK_EQ_U64(meta.format, (uint64_t)WL_SHM_FORMAT_RGB565);
    }
    fixture_destroy(&u);
}

// --- truncated-memfd SIGBUS recovery ---

static void test_sigbus_recovery(void) {
    ShmFixture f;
    CHECK_EQ_I32(fixture_create(&f, 16u, 16u, 64u, 4096u,
                                (uint32_t)WL_SHM_FORMAT_ARGB8888, NULL, 0u), 0);
    if (!fixture_ready(&f)) return;

    CHECK_EQ_U64(vein_wl_shm_buffer_size(f.buffer_id), 1024u);

    // Truncate the backing memfd after wl_shm has mapped it: touching the
    // mapping now raises SIGBUS, which copy_buffer must catch and report as -6.
    CHECK_EQ_I32(vein_loop_test_memfd_truncate(f.memfd, 0u), 0);

    uint8_t dst[1024];
    memset(dst, 0, sizeof(dst));
    VeinShmCopyMeta meta;
    memset(&meta, 0, sizeof(meta));
    CHECK_EQ_I32(vein_wl_shm_copy_buffer(f.buffer_id, dst, sizeof(dst), &meta), -6);
    // Metadata is populated before the faulting access.
    CHECK_EQ_U64(meta.width, 16u);
    CHECK_EQ_U64(meta.height, 16u);
    CHECK_EQ_U64(meta.stride, 64u);
    CHECK_EQ_U64(meta.format, (uint64_t)WL_SHM_FORMAT_ARGB8888);
    CHECK_EQ_U64(meta.data_len, 1024u);

    // write_buffer must also recover with -6 and leave the process alive.
    uint8_t src[1024];
    memset(src, 0x5a, sizeof(src));
    CHECK_EQ_I32(vein_wl_shm_write_buffer(f.buffer_id, src, sizeof(src),
                                          16u, 16u, 64u, 0, 0), -6);

    // Repeated faults recover as well (handler restored and jump state reusable).
    CHECK_EQ_I32(vein_wl_shm_copy_buffer(f.buffer_id, dst, sizeof(dst), &meta), -6);
    CHECK_EQ_I32(vein_wl_shm_write_buffer(f.buffer_id, src, sizeof(src),
                                          16u, 16u, 64u, 0, 0), -6);

    // Buffer metadata still reports its dimensions after the faults.
    CHECK_EQ_U64(vein_wl_shm_buffer_size(f.buffer_id), 1024u);

    fixture_destroy(&f);
}

int main(void) {
    test_memfd_helpers();
    test_shm_init_validation();
    test_shm_buffer_size_and_copy();
    test_write_buffer_argb();
    test_write_buffer_xrgb_opaque_alpha();
    test_write_buffer_abgr_swizzle();
    test_write_buffer_reg_clipping();
    test_write_buffer_src_stride_and_truncation();
    test_write_buffer_errors();
    test_sigbus_recovery();

    if (g_failures == 0) {
        printf("c_wl_core_shm_memfd: all %d checks passed\n", g_checks);
        return 0;
    }
    fprintf(stderr, "c_wl_core_shm_memfd: %d of %d checks failed\n", g_failures, g_checks);
    return 1;
}
