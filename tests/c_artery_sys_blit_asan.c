/* Standalone ASan/UBSan harness for artery_sys.c blit/fill routines.
 * Build (from repo root):
 *   clang -Wall -Wextra -Werror -fsanitize=address,undefined \
 *     -Iapps/artery/c tests/c_artery_sys_blit_asan.c apps/artery/c/artery_sys.c \
 *     -ldl -lpthread -o c_artery_sys_blit_asan
 */
#include "artery_sys.h"

#include <inttypes.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define FB_W 16
#define FB_H 12
#define FB_BYTES ((size_t)FB_W * (size_t)FB_H * 4u)
#define SRC_W 10
#define SRC_H 8
#define SRC_BYTES ((size_t)SRC_W * (size_t)SRC_H * 4u)
#define SLACK 64u

static const uint32_t PIXEL_FORMATS[4] = {
    0u,          /* ARGB8888 */
    1u,          /* XRGB8888 */
    0x34324241u, /* ABGR8888 */
    0x34324258u, /* XBGR8888 */
};

static int g_failures = 0;
static uint64_t g_calls = 0;

static void check(int cond, const char *what) {
    if (!cond) {
        g_failures++;
        fprintf(stderr, "FAIL: %s\n", what);
    }
}

static uint8_t pattern_byte(size_t i) {
    return (uint8_t)((i * 37u + 11u) & 0xffu);
}

static void fill_pattern(uint8_t *p, size_t n) {
    for (size_t i = 0; i < n; i++) p[i] = pattern_byte(i);
}

/* Verify bytes in [start, n) still hold pattern_byte(i). */
static int region_is_pattern(const uint8_t *p, size_t n, size_t start) {
    for (size_t i = start; i < n; i++) {
        if (p[i] != pattern_byte(i)) return 0;
    }
    return 1;
}

static void exercise_all_ops(
    uint8_t *dst_base, size_t dst_cap, size_t doff, size_t dst_len,
    const uint8_t *src_base, size_t src_cap, size_t soff, size_t src_len,
    int32_t fw, int32_t fh, int32_t sw, int32_t sh, uint32_t stride,
    uint32_t fmt, int32_t dx, int32_t dy, int32_t sx, int32_t sy,
    int32_t dw, int32_t dh, int32_t sw2, int32_t sh2,
    int32_t rw, int32_t rh, int32_t thick, int flip_y, uint8_t alpha
) {
    (void)dst_cap;
    (void)src_cap;
    uint8_t *dst = dst_base + doff;
    const uint8_t *src = src_base + soff;

    /* Reset guard prefix/suffix before each op to detect stray writes. */
    fill_pattern(dst_base, dst_cap);

    artery_sys_blit_surface(
        dst, dst_len, fw, fh, src, src_len, sw, sh, stride, fmt, dx, dy, sx, sy);
    g_calls++;
    check(region_is_pattern(dst_base, doff, 0), "blit_surface prefix canary");
    check(region_is_pattern(dst_base, dst_cap, doff + dst_len), "blit_surface suffix canary");

    fill_pattern(dst_base, dst_cap);
    artery_sys_blit_surface_alpha(
        dst, dst_len, fw, fh, src, src_len, sw, sh, stride, fmt, dx, dy, sx, sy, alpha);
    g_calls++;
    check(region_is_pattern(dst_base, doff, 0), "blit_surface_alpha prefix canary");
    check(region_is_pattern(dst_base, dst_cap, doff + dst_len), "blit_surface_alpha suffix canary");

    fill_pattern(dst_base, dst_cap);
    artery_sys_blit_surface_scaled(
        dst, dst_len, fw, fh, src, src_len, sw, sh, stride, fmt,
        dx, dy, dw, dh, sx, sy, sw2, sh2, alpha);
    g_calls++;
    check(region_is_pattern(dst_base, doff, 0), "blit_surface_scaled prefix canary");
    check(region_is_pattern(dst_base, dst_cap, doff + dst_len), "blit_surface_scaled suffix canary");

    fill_pattern(dst_base, dst_cap);
    artery_sys_fill_rect_alpha(
        dst, dst_len, fw, fh, dx, dy, rw, rh, 10u, 20u, 30u, alpha);
    g_calls++;
    check(region_is_pattern(dst_base, doff, 0), "fill_rect_alpha prefix canary");
    check(region_is_pattern(dst_base, dst_cap, doff + dst_len), "fill_rect_alpha suffix canary");

    fill_pattern(dst_base, dst_cap);
    artery_sys_rgba_to_bgra_region(
        dst, dst_len, fw, fh, src, src_len, dx, dy, rw, rh, flip_y);
    g_calls++;
    check(region_is_pattern(dst_base, doff, 0), "rgba_to_bgra_region prefix canary");
    check(region_is_pattern(dst_base, dst_cap, doff + dst_len), "rgba_to_bgra_region suffix canary");

    fill_pattern(dst_base, dst_cap);
    artery_sys_draw_border_alpha(
        dst, dst_len, fw, fh, dx, dy, rw, rh, thick, 40u, 50u, 60u, alpha);
    g_calls++;
    check(region_is_pattern(dst_base, doff, 0), "draw_border_alpha prefix canary");
    check(region_is_pattern(dst_base, dst_cap, doff + dst_len), "draw_border_alpha suffix canary");

    fill_pattern(dst_base, dst_cap);
    artery_sys_fill_bg(dst, dst_len, 11u, 22u, 33u);
    g_calls++;
    check(region_is_pattern(dst_base, doff, 0), "fill_bg prefix canary");
    check(region_is_pattern(dst_base, dst_cap, doff + dst_len), "fill_bg suffix canary");
    /* fill_bg only writes whole 4-byte pixels inside dst_len. */
    if (dst_len >= 4u && dst_len < doff + dst_cap) {
        size_t tail_start = doff + (dst_len / 4u) * 4u;
        size_t tail_end = doff + dst_len;
        for (size_t i = tail_start; i < tail_end; i++) {
            if (dst_base[i] != pattern_byte(i)) {
                check(0, "fill_bg tail remainder untouched");
                break;
            }
        }
    }
}

static void test_basic_semantics(void) {
    uint8_t *dst = (uint8_t *)malloc(FB_BYTES);
    uint8_t *src = (uint8_t *)malloc(SRC_BYTES);
    uint8_t rgba[4 * 4] = {
        1, 2, 3, 255,      4, 5, 6, 255,
        7, 8, 9, 255,     10, 11, 12, 255,
    };
    if (!dst || !src) exit(2);

    /* 1:1 opaque blit places src at dst offset. */
    for (size_t i = 0; i < SRC_BYTES; i++) src[i] = (uint8_t)(i + 1u);
    memset(dst, 0xee, FB_BYTES);
    artery_sys_blit_surface(dst, FB_BYTES, 8, 8, src, 4u * 4u * 4u, 4, 4, 16u, 1u, 1, 2, 0, 0);
    g_calls++;
    int ok = 1;
    for (int y = 0; y < 8; y++) {
        for (int x = 0; x < 8; x++) {
            const uint8_t *px = dst + ((size_t)y * 8u + (size_t)x) * 4u;
            if (x >= 1 && x < 5 && y >= 2 && y < 6) {
                size_t sidx = ((size_t)(y - 2) * 4u + (size_t)(x - 1)) * 4u;
                if (px[0] != src[sidx] || px[1] != src[sidx + 1u] || px[2] != src[sidx + 2u]) ok = 0;
            } else if (px[0] != 0xeeu || px[1] != 0xeeu || px[2] != 0xeeu) {
                ok = 0;
            }
        }
    }
    check(ok, "blit_surface 1:1 opaque placement and clipping");

    /* rgba_to_bgra_region flip_y=0 vs flip_y=1 row ordering. */
    for (int flip = 0; flip <= 1; flip++) {
        memset(dst, 0, FB_BYTES);
        artery_sys_rgba_to_bgra_region(dst, FB_BYTES, 8, 8, rgba, sizeof(rgba), 0, 0, 2, 2, flip);
        g_calls++;
        int sy_row = flip ? 1 : 0; /* source row index appearing on fb row 0 */
        const uint8_t *p00 = dst;
        const uint8_t *p10 = dst + 4u;
        check(p00[0] == rgba[sy_row * 8 + 2] && p00[1] == rgba[sy_row * 8 + 1] &&
              p00[2] == rgba[sy_row * 8 + 0] && p00[3] == 0xffu &&
              p10[0] == rgba[sy_row * 8 + 6],
              "rgba_to_bgra_region flip_y channel swap and row order");
    }

    /* blit_surface_scaled channel layout across all 4 formats (non-1:1 path). */
    for (size_t f = 0; f < 4; f++) {
        uint32_t fmt = PIXEL_FORMATS[f];
        for (int y = 0; y < SRC_H; y++) {
            for (int x = 0; x < SRC_W; x++) {
                uint8_t *p = src + ((size_t)y * SRC_W + (size_t)x) * 4u;
                p[0] = 10u; p[1] = 20u; p[2] = 30u; p[3] = 255u;
            }
        }
        memset(dst, 0, FB_BYTES);
        artery_sys_blit_surface_scaled(
            dst, FB_BYTES, FB_W, FB_H, src, SRC_BYTES, SRC_W, SRC_H, SRC_W * 4u, fmt,
            3, 3, 5, 5, 0, 0, SRC_W, SRC_H, 255u);
        g_calls++;
        const uint8_t *px = dst + ((size_t)4 * FB_W + 4u) * 4u;
        if (fmt == 0x34324241u || fmt == 0x34324258u) {
            check(px[0] == 30u && px[1] == 20u && px[2] == 10u && px[3] == 0xffu,
                  "scaled swap_rb format maps R/B correctly");
        } else {
            check(px[0] == 10u && px[1] == 20u && px[2] == 30u && px[3] == 0xffu,
                  "scaled BGR format maps B/G/R correctly");
        }
    }

    /* fill_bg on short and non-multiple-of-4 dst_len, including unaligned pointer. */
    uint8_t raw[40];
    for (size_t len = 0; len <= 32u; len++) {
        for (size_t off = 0; off < 8u; off++) {
            memset(raw, 0x5a, sizeof(raw));
            artery_sys_fill_bg(raw + off, len, 1u, 2u, 3u);
            g_calls++;
            int clean = 1;
            for (size_t i = 0; i < sizeof(raw); i++) {
                int inside_px = (i >= off && i < off + (len / 4u) * 4u);
                if (inside_px) {
                    uint8_t want = (uint8_t)((i - off) % 4u == 0u ? 1u :
                                             (i - off) % 4u == 1u ? 2u :
                                             (i - off) % 4u == 2u ? 3u : 0xffu);
                    if (raw[i] != want) clean = 0;
                } else if (raw[i] != 0x5au) {
                    clean = 0;
                }
            }
            check(clean, "fill_bg exact byte range on unaligned buffers");
        }
    }

    /* NULL and zero-dimension no-op / early-return safety. */
    artery_sys_blit_surface(NULL, FB_BYTES, FB_W, FB_H, src, SRC_BYTES, SRC_W, SRC_H, SRC_W * 4u, 0u, 0, 0, 0, 0);
    artery_sys_blit_surface(dst, FB_BYTES, FB_W, FB_H, NULL, SRC_BYTES, SRC_W, SRC_H, SRC_W * 4u, 0u, 0, 0, 0, 0);
    artery_sys_blit_surface_alpha(dst, FB_BYTES, FB_W, FB_H, src, SRC_BYTES, SRC_W, SRC_H, SRC_W * 4u, 0u, 0, 0, 0, 0, 0u);
    artery_sys_blit_surface_scaled(dst, FB_BYTES, 0, -1, src, SRC_BYTES, 0, -4, 0u, 1u, 0, 0, -1, 0, 0, 0, INT32_MIN, INT32_MAX, 255u);
    artery_sys_fill_rect_alpha(NULL, 0, 0, 0, 0, 0, -1, INT32_MIN, 1u, 2u, 3u, 255u);
    artery_sys_rgba_to_bgra_region(NULL, 0, 0, 0, NULL, 0, 0, 0, 0, -5, INT32_MAX);
    artery_sys_draw_border_alpha(NULL, 0, 0, 0, 0, 0, -1, -1, INT32_MIN, 1u, 2u, 3u, 255u);
    artery_sys_fill_bg(NULL, 0, 1u, 2u, 3u);
    g_calls += 8;

    free(dst);
    free(src);
}

int main(void) {
    test_basic_semantics();

    uint8_t *dst_alloc = (uint8_t *)malloc(FB_BYTES + SLACK);
    uint8_t *src_alloc = (uint8_t *)malloc(SRC_BYTES + SLACK);
    if (!dst_alloc || !src_alloc) return 2;

    const int32_t coords[] = {
        INT32_MIN, INT32_MIN + 1, -65536, -64, -16, -1, 0, 1, 3, 15, 16, 64, 65535, INT32_MAX - 1, INT32_MAX
    };
    const size_t ncoords = sizeof(coords) / sizeof(coords[0]);
    const int32_t extents[] = { -16, -1, 0, 1, 2, 5, 16, 64, INT32_MAX, INT32_MIN };
    const size_t nextents = sizeof(extents) / sizeof(extents[0]);
    const size_t trunc_lens[] = { 0u, 1u, 3u, 4u, 15u, 16u, 63u, 64u, 65u, 255u, 256u, 511u, 512u, 767u, FB_BYTES };
    const size_t ntrunc = sizeof(trunc_lens) / sizeof(trunc_lens[0]);
    const uint32_t strides[] = { 0u, 1u, 3u, 4u, 16u, 20u, 40u, 0xfffffff0u, 0xffffffffu };
    const size_t nstrides = sizeof(strides) / sizeof(strides[0]);
    const uint8_t alphas[] = { 0u, 1u, 128u, 255u };

    /* 1) Unaligned buffers x all formats x truncated lengths. */
    for (size_t f = 0; f < 4; f++) {
        for (size_t doff = 0; doff < 8; doff++) {
            for (size_t soff = 0; soff < 8; soff++) {
                size_t slen = trunc_lens[(doff + soff + f) % ntrunc];
                size_t dlen = trunc_lens[(doff * 2u + soff + f) % ntrunc];
                exercise_all_ops(
                    dst_alloc, FB_BYTES + doff, doff, dlen,
                    src_alloc, SRC_BYTES + soff, soff, slen,
                    FB_W, FB_H, SRC_W, SRC_H, strides[(doff + soff) % nstrides], PIXEL_FORMATS[f],
                    -3, 2, -2, 1, 7, 6, 8, 6, 9, 7, 2, (int)(doff % 2u), 128u);
            }
        }
    }

    /* 2) Coordinate extremes (INT32_MIN/MAX, negative src/dst) across all formats. */
    for (size_t f = 0; f < 4; f++) {
        for (size_t i = 0; i < ncoords; i++) {
            for (size_t j = 0; j < ncoords; j++) {
                exercise_all_ops(
                    dst_alloc, FB_BYTES + 7, (i + j) % 8u, trunc_lens[(i + j) % ntrunc],
                    src_alloc, SRC_BYTES + 7, (i * 3u + j) % 8u, trunc_lens[(i * 2u + j) % ntrunc],
                    FB_W, FB_H, SRC_W, SRC_H, strides[(i + j) % nstrides], PIXEL_FORMATS[f],
                    coords[i], coords[j], coords[j], coords[i],
                    extents[(i + j) % nextents], extents[(i * 3u + j) % nextents],
                    extents[j % nextents], extents[i % nextents],
                    extents[(i + 3u * j) % nextents], extents[(2u * i + j) % nextents],
                    (int32_t)(extents[i % nextents] % 32), (int)(i % 3u), alphas[(i + j) % 4u]);
            }
        }
    }

    /* 3) Extreme framebuffer / source dimensions and tiny dst_len/src_len combos. */
    const int32_t dims[] = { -1, 0, 1, 4, 16, INT32_MAX, INT32_MIN };
    for (size_t d = 0; d < sizeof(dims) / sizeof(dims[0]); d++) {
        for (size_t f = 0; f < 4; f++) {
            exercise_all_ops(
                dst_alloc, FB_BYTES + 8, 1u, trunc_lens[(d + f) % ntrunc],
                src_alloc, SRC_BYTES + 8, 5u, trunc_lens[(d * 2u + f) % ntrunc],
                dims[d], dims[(d + 3u) % 7u], dims[(d + 1u) % 7u], dims[(d + 2u) % 7u],
                32u, PIXEL_FORMATS[f],
                dims[(d + 2u) % 7u], dims[d], dims[(d + 4u) % 7u], dims[(d + 5u) % 7u],
                dims[(d + 3u) % 7u], dims[(d + 1u) % 7u], dims[d], dims[(d + 6u) % 7u],
                dims[d], dims[(d + 2u) % 7u], dims[(d + 4u) % 7u], -1, 255u);
        }
    }

    free(dst_alloc);
    free(src_alloc);

    if (g_failures != 0) {
        fprintf(stderr, "BLIT_ASAN FAILED: %d failures across %" PRIu64 " calls\n", g_failures, g_calls);
        return 1;
    }
    printf("BLIT_ASAN OK: calls=%" PRIu64 " checks clean\n", g_calls);
    return 0;
}
