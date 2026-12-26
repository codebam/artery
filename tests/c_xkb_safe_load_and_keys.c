#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "vein_input.h"
#include "vein_session_udev.h"

#include <fcntl.h>
#include <linux/input-event-codes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <xkbcommon/xkbcommon.h>
#include <xkbcommon/xkbcommon-keysyms.h>

static int g_failures;

#define CHECK(cond)                                                          \
    do {                                                                     \
        if (!(cond)) {                                                       \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
            g_failures++;                                                    \
        }                                                                    \
    } while (0)

static uint64_t g_created[16];
static size_t g_created_count;

static uint64_t expect_rejected(const char *what, int32_t fd, uint64_t claimed_size) {
    uint64_t id = vein_xkb_keymap_from_fd_safe(fd, claimed_size);
    if (id != 0u) {
        fprintf(stderr, "FAIL: %s unexpectedly accepted\n", what);
        g_failures++;
        if (g_created_count < sizeof(g_created) / sizeof(g_created[0])) {
            g_created[g_created_count++] = id;
        } else {
            vein_xkb_destroy(id);
        }
    }
    return id;
}

static void test_rejections(int32_t valid_fd, uint64_t valid_size) {
    // Negative descriptor.
    expect_rejected("negative fd", -1, 1u);

    // Zero claimed size.
    expect_rejected("claimed_size == 0", valid_fd, 0u);

    // Claimed size above the hard 16 MiB cap.
    expect_rejected("claimed_size > VEIN_XKB_MAX_KEYMAP_SIZE", valid_fd,
                    (uint64_t)VEIN_XKB_MAX_KEYMAP_SIZE + 1u);

    // Claimed size larger than the backing regular file.
    expect_rejected("claimed_size > st_size", valid_fd, valid_size + 1u);

    // Non-regular file descriptor (pipe), even with plausible small payload.
    int pfd[2] = {-1, -1};
    CHECK(pipe(pfd) == 0);
    if (pfd[0] >= 0 && pfd[1] >= 0) {
        static const char pipe_payload[] = "xkb_keymap { xkb_keycodes { include \"evdev\" }; };";
        size_t payload_len = sizeof(pipe_payload) - 1u;
        ssize_t n = write(pfd[1], pipe_payload, payload_len);
        CHECK(n == (ssize_t)payload_len);
        expect_rejected("non-regular fd (pipe)", pfd[0], (uint64_t)payload_len);
        close(pfd[0]);
        close(pfd[1]);
    }

    // Regular file containing invalid keymap text.
    static const char invalid_keymap[] = "this is definitely not an xkb keymap\n";
    size_t invalid_len = sizeof(invalid_keymap) - 1u;
    int bad_fd = vein_xkb_create_test_memfd((const uint8_t *)invalid_keymap,
                                            invalid_len, (uint64_t)invalid_len);
    CHECK(bad_fd >= 0);
    if (bad_fd >= 0) {
        expect_rejected("invalid keymap text", bad_fd, (uint64_t)invalid_len);
        close(bad_fd);
    }

    // Truncated backing file: claimed size matches declared length but st_size is 0.
    int empty_fd = vein_xkb_create_test_memfd((const uint8_t *)"", 0u, 0u);
    CHECK(empty_fd >= 0);
    if (empty_fd >= 0) {
        expect_rejected("empty backing file", empty_fd, 1u);
        close(empty_fd);
    }
}

static void check_utf8(const VeinXkbKeyResult *res, const char *expected) {
    CHECK(res->utf8_len < sizeof(res->utf8));
    CHECK((size_t)res->utf8_len == strlen(expected));
    CHECK(strcmp((const char *)res->utf8, expected) == 0);
}

static void test_feeding(uint64_t xkb_id) {
    VeinXkbKeyResult res;
    uint32_t dep = 0u, lat = 0u, lock = 0u, group = 0u;

    // Baseline: no modifiers.
    CHECK(vein_xkb_get_mods(xkb_id, &dep, &lat, &lock, &group) == 0);
    CHECK(dep == 0u);
    CHECK(lat == 0u);
    CHECK(lock == 0u);
    CHECK(group == 0u);

    // KEY_A down -> lowercase 'a' keysym + UTF-8.
    memset(&res, 0, sizeof(res));
    CHECK(vein_xkb_feed_key(xkb_id, KEY_A, 1u, &res) == 0);
    CHECK(res.keysym == XKB_KEY_a);
    check_utf8(&res, "a");

    CHECK(vein_xkb_feed_key(xkb_id, KEY_A, 0u, &res) == 0);
    CHECK(res.keysym == XKB_KEY_a);
    check_utf8(&res, "a");

    // KEY_LEFTSHIFT down -> Shift_L keysym, no UTF-8, Shift modifier depressed.
    memset(&res, 0, sizeof(res));
    CHECK(vein_xkb_feed_key(xkb_id, KEY_LEFTSHIFT, 1u, &res) == 0);
    CHECK(res.keysym == XKB_KEY_Shift_L);
    CHECK(res.utf8_len == 0u);
    CHECK(res.mods_depressed != 0u);
    CHECK(res.mods_latched == 0u);
    CHECK(res.mods_locked == 0u);

    CHECK(vein_xkb_get_mods(xkb_id, &dep, &lat, &lock, &group) == 0);
    CHECK(dep != 0u);
    CHECK(dep == res.mods_depressed);
    CHECK(lat == 0u);
    CHECK(lock == 0u);

    // KEY_A with Shift held -> uppercase 'A'.
    memset(&res, 0, sizeof(res));
    CHECK(vein_xkb_feed_key(xkb_id, KEY_A, 1u, &res) == 0);
    CHECK(res.keysym == XKB_KEY_A);
    check_utf8(&res, "A");
    CHECK(res.mods_depressed != 0u);

    CHECK(vein_xkb_feed_key(xkb_id, KEY_A, 0u, &res) == 0);
    CHECK(res.keysym == XKB_KEY_A);
    check_utf8(&res, "A");

    // KEY_LEFTSHIFT up -> modifiers released.
    memset(&res, 0, sizeof(res));
    CHECK(vein_xkb_feed_key(xkb_id, KEY_LEFTSHIFT, 0u, &res) == 0);
    CHECK(res.keysym == XKB_KEY_Shift_L);
    CHECK(res.utf8_len == 0u);
    CHECK(res.mods_depressed == 0u);

    CHECK(vein_xkb_get_mods(xkb_id, &dep, &lat, &lock, &group) == 0);
    CHECK(dep == 0u);
    CHECK(lat == 0u);
    CHECK(lock == 0u);
    CHECK(group == 0u);

    // KEY_CAPSLOCK down -> locks modifiers, no UTF-8.
    // While the lock key is held xkbcommon also reports the locked mask as
    // transiently depressed; only latched must remain clear.
    memset(&res, 0, sizeof(res));
    CHECK(vein_xkb_feed_key(xkb_id, KEY_CAPSLOCK, 1u, &res) == 0);
    CHECK(res.keysym == XKB_KEY_Caps_Lock);
    CHECK(res.utf8_len == 0u);
    CHECK(res.mods_latched == 0u);
    CHECK(res.mods_locked != 0u);

    CHECK(vein_xkb_get_mods(xkb_id, &dep, &lat, &lock, &group) == 0);
    CHECK(lat == 0u);
    CHECK(lock != 0u);
    CHECK(lock == res.mods_locked);

    // KEY_CAPSLOCK up -> transient depression clears, Lock stays active.
    memset(&res, 0, sizeof(res));
    CHECK(vein_xkb_feed_key(xkb_id, KEY_CAPSLOCK, 0u, &res) == 0);
    CHECK(res.keysym == XKB_KEY_Caps_Lock);
    CHECK(res.utf8_len == 0u);
    CHECK(res.mods_depressed == 0u);
    CHECK(res.mods_locked != 0u);

    CHECK(vein_xkb_get_mods(xkb_id, &dep, &lat, &lock, &group) == 0);
    CHECK(dep == 0u);
    CHECK(lat == 0u);
    CHECK(lock != 0u);

    // KEY_A with Caps Lock active -> uppercase 'A' via locked state.
    memset(&res, 0, sizeof(res));
    CHECK(vein_xkb_feed_key(xkb_id, KEY_A, 1u, &res) == 0);
    CHECK(res.keysym == XKB_KEY_A);
    check_utf8(&res, "A");
    CHECK(res.mods_depressed == 0u);
    CHECK(res.mods_locked == lock);

    CHECK(vein_xkb_feed_key(xkb_id, KEY_A, 0u, &res) == 0);
    CHECK(res.keysym == XKB_KEY_A);
    check_utf8(&res, "A");

    CHECK(vein_xkb_get_mods(xkb_id, &dep, &lat, &lock, &group) == 0);
    CHECK(lock != 0u);

    // Toggle Caps Lock off and verify get_mods reports the unlocked state.
    CHECK(vein_xkb_feed_key(xkb_id, KEY_CAPSLOCK, 1u, &res) == 0);
    CHECK(vein_xkb_feed_key(xkb_id, KEY_CAPSLOCK, 0u, &res) == 0);
    CHECK(vein_xkb_get_mods(xkb_id, &dep, &lat, &lock, &group) == 0);
    CHECK(dep == 0u);
    CHECK(lat == 0u);
    CHECK(lock == 0u);

    // Invalid handle / NULL output are rejected without touching state.
    CHECK(vein_xkb_feed_key(0u, KEY_A, 1u, &res) == -1);
    CHECK(vein_xkb_feed_key(0xffffffffu, KEY_A, 1u, &res) == -1);
    CHECK(vein_xkb_feed_key(xkb_id, KEY_A, 1u, NULL) == -1);
    CHECK(vein_xkb_get_mods(0u, &dep, &lat, &lock, &group) == -1);
}

int main(void) {
    // Create the default US RMLVO keymap.
    uint64_t xkb_id = vein_xkb_create_rmlvo(NULL, NULL, "us", NULL, NULL);
    CHECK(xkb_id != 0u);
    if (xkb_id == 0u) {
        fprintf(stderr, "unable to create US keymap (XKB_CONFIG_ROOT missing?)\n");
        return 1;
    }

    // Export to a sealed memfd and roundtrip it through the safe loader.
    uint64_t exported_size = 0u;
    int32_t fd = vein_xkb_export_keymap_memfd(xkb_id, &exported_size);
    CHECK(fd >= 0);
    CHECK(exported_size > 1u);
    CHECK(exported_size <= (uint64_t)VEIN_XKB_MAX_KEYMAP_SIZE);

    uint64_t roundtrip_id = 0u;
    if (fd >= 0) {
        roundtrip_id = vein_xkb_keymap_from_fd_safe(fd, exported_size);
        CHECK(roundtrip_id != 0u);

        // Rejection cases against the valid exported memfd and hostile inputs.
        test_rejections(fd, exported_size);
        close(fd);
    }

    if (roundtrip_id != 0u) {
        test_feeding(roundtrip_id);
    }

    // Cleanup all slots / resources before ASan leak checking.
    for (size_t i = 0; i < g_created_count; i++) {
        vein_xkb_destroy(g_created[i]);
    }
    if (roundtrip_id != 0u) vein_xkb_destroy(roundtrip_id);
    vein_xkb_destroy(xkb_id);

    if (g_failures != 0) {
        fprintf(stderr, "c_xkb_safe_load_and_keys: %d failure(s)\n", g_failures);
        return 1;
    }
    printf("c_xkb_safe_load_and_keys: ok\n");
    return 0;
}
