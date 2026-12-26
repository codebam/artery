#define _POSIX_C_SOURCE 200809L
#include "vein_input.h"

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static int g_failures = 0;

#define EXPECT_I64(expr, want)                                                 \
    do {                                                                       \
        int64_t got_ = (int64_t)(expr);                                        \
        int64_t want_ = (int64_t)(want);                                       \
        if (got_ != want_) {                                                   \
            fprintf(stderr, "FAIL %s:%d: %s = %lld, want %lld\n",              \
                    __FILE__, __LINE__, #expr, (long long)got_,                \
                    (long long)want_);                                         \
            g_failures++;                                                      \
        }                                                                      \
    } while (0)

#define EXPECT_TRUE(expr)                                                      \
    do {                                                                       \
        if (!(expr)) {                                                         \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #expr);    \
            g_failures++;                                                      \
        }                                                                      \
    } while (0)

static void test_invalid_input_handles(void) {
    static const uint64_t ctx_ids[] = {
        0u, 1u, 8u, 9u, UINT64_MAX
    };
    const float matrix[6] = { 1.0f, 0.0f, 0.0f, 0.0f, 1.0f, 0.0f };
    uint8_t name_buf[64];

    for (size_t i = 0; i < sizeof(ctx_ids) / sizeof(ctx_ids[0]); i++) {
        uint64_t ctx_id = ctx_ids[i];
        VeinRawInputEvent ev;
        memset(&ev, 0, sizeof(ev));
        memset(name_buf, 0xaa, sizeof(name_buf));

        vein_input_destroy(ctx_id);
        EXPECT_I64(vein_input_get_fd(ctx_id), -1);
        EXPECT_I64(vein_input_dispatch(ctx_id), -1);
        EXPECT_I64(vein_input_pop_event(ctx_id, &ev), -1);
        EXPECT_I64(vein_input_pop_event(ctx_id, NULL), -1);
        EXPECT_I64(vein_input_suspend(ctx_id), -1);
        EXPECT_I64(vein_input_resume(ctx_id), -1);

        EXPECT_I64(vein_input_device_name(ctx_id, 0u, name_buf, sizeof(name_buf)), -1);
        EXPECT_I64(vein_input_device_name(ctx_id, 0u, name_buf, 0u), -1);
        EXPECT_I64(vein_input_device_name(ctx_id, 0u, NULL, sizeof(name_buf)), -1);
        EXPECT_I64(vein_input_device_name(ctx_id, 0u, NULL, 0u), -1);

        EXPECT_I64(vein_input_device_config_i32(ctx_id, 0u, VEIN_CFG_TAP, 1), -ENODEV);
        EXPECT_I64(vein_input_device_config_i32(ctx_id, 0u, VEIN_CFG_ACCEL_PROFILE, 1), -ENODEV);
        EXPECT_I64(vein_input_device_config_i32(ctx_id, 0u, 9999u, 0), -ENODEV);

        EXPECT_I64(vein_input_device_config_f64(ctx_id, 0u, VEIN_CFG_ACCEL_SPEED, 0.25), -ENODEV);
        EXPECT_I64(vein_input_device_config_f64(ctx_id, 0u, 9999u, 0.0), -ENODEV);

        EXPECT_I64(vein_input_device_config_calib_matrix(ctx_id, 0u, matrix), -EINVAL);
        EXPECT_I64(vein_input_device_config_calib_matrix(ctx_id, 0u, NULL), -EINVAL);
    }
}

static void test_invalid_xkb_handles(void) {
    static const uint64_t xkb_ids[] = {
        0u, 1u, 65u, UINT64_MAX
    };

    for (size_t i = 0; i < sizeof(xkb_ids) / sizeof(xkb_ids[0]); i++) {
        uint64_t xkb_id = xkb_ids[i];
        VeinXkbKeyResult res;
        uint32_t dep = 0u, lat = 0u, lock = 0u, group = 0u;
        uint64_t size = 0u;
        memset(&res, 0, sizeof(res));

        vein_xkb_destroy(xkb_id);
        vein_xkb_destroy(xkb_id);

        EXPECT_I64(vein_xkb_feed_key(xkb_id, 30u, 1u, &res), -1);
        EXPECT_I64(vein_xkb_feed_key(xkb_id, 30u, 1u, NULL), -1);
        EXPECT_I64(vein_xkb_get_mods(xkb_id, &dep, &lat, &lock, &group), -1);
        EXPECT_I64(vein_xkb_export_keymap_memfd(xkb_id, &size), -1);
    }

    /* If the xkb keymap data is available, exercise double-destroy on a live
       handle as well; still safe when the host has no keymap files installed. */
    uint64_t xid = vein_xkb_create_rmlvo(NULL, NULL, "us", NULL, NULL);
    if (xid != 0u) {
        EXPECT_TRUE(xid >= 1u && xid <= 64u);
        VeinXkbKeyResult res;
        uint32_t dep = 0u, lat = 0u, lock = 0u, group = 0u;
        memset(&res, 0, sizeof(res));
        EXPECT_I64(vein_xkb_feed_key(xid, 30u, 1u, &res), 0);
        EXPECT_I64(vein_xkb_get_mods(xid, &dep, &lat, &lock, &group), 0);
        vein_xkb_destroy(xid);
        vein_xkb_destroy(xid);
    }
}

int main(void) {
    test_invalid_input_handles();
    test_invalid_xkb_handles();

    if (g_failures != 0) {
        fprintf(stderr, "c_input_invalid_handles: %d failure(s)\n", g_failures);
        return 1;
    }
    printf("c_input_invalid_handles: ok\n");
    return 0;
}
