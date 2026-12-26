/*
 * Standalone C11 ABI layout and constant checks for the Vein C shim headers.
 *
 * Compile with ASan/UBSan:
 *   clang -std=c11 -Wall -Wextra -Werror -Wno-unused-parameter \
 *         -fsanitize=address,undefined -fno-omit-frame-pointer \
 *         -Ipkg/vein/c tests/c_vein_abi_layouts.c -o /tmp/c_vein_abi_layouts
 *
 * The static assertions pin the LP64 C ABI layouts shared with Blood's
 * @repr(C) mirror structs; the runtime checks re-validate the same layouts
 * and the enum/define value families under sanitizers.
 */

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#include "vein_abi.h"
#include "vein_input.h"
#include "vein_loop.h"
#include "vein_nested.h"
#include "vein_session_udev.h"
#include "vein_xwayland.h"

#define TEST_SA_SIZE(type, expected) \
    _Static_assert(sizeof(type) == (size_t)(expected), #type " sizeof mismatch")
#define TEST_SA_ALIGN(type, expected) \
    _Static_assert(_Alignof(type) == (size_t)(expected), #type " _Alignof mismatch")
#define TEST_SA_OFF(type, field, expected) \
    _Static_assert(offsetof(type, field) == (size_t)(expected), \
                   #type "." #field " offsetof mismatch")

/* ---- Static ABI layout assertions (LP64) ---- */

TEST_SA_SIZE(VeinWlArg, 48);
TEST_SA_ALIGN(VeinWlArg, 8);
TEST_SA_OFF(VeinWlArg, kind, 0);
TEST_SA_OFF(VeinWlArg, iface_idx, 4);
TEST_SA_OFF(VeinWlArg, i, 8);
TEST_SA_OFF(VeinWlArg, u, 12);
TEST_SA_OFF(VeinWlArg, fixed_raw, 16);
TEST_SA_OFF(VeinWlArg, obj_id, 24);
TEST_SA_OFF(VeinWlArg, offset, 32);
TEST_SA_OFF(VeinWlArg, len, 36);
TEST_SA_OFF(VeinWlArg, fd, 40);
TEST_SA_OFF(VeinWlArg, _pad, 44);

TEST_SA_SIZE(VeinWlEvent, 432);
TEST_SA_ALIGN(VeinWlEvent, 8);
TEST_SA_OFF(VeinWlEvent, kind, 0);
TEST_SA_OFF(VeinWlEvent, iface_idx, 4);
TEST_SA_OFF(VeinWlEvent, opcode, 8);
TEST_SA_OFF(VeinWlEvent, version, 12);
TEST_SA_OFF(VeinWlEvent, client_id, 16);
TEST_SA_OFF(VeinWlEvent, obj_id, 24);
TEST_SA_OFF(VeinWlEvent, new_obj_id, 32);
TEST_SA_OFF(VeinWlEvent, global_id, 40);
TEST_SA_OFF(VeinWlEvent, arg_count, 44);
TEST_SA_OFF(VeinWlEvent, args, 48);
_Static_assert(sizeof(((VeinWlEvent *)0)->args) == 384, "VeinWlEvent.args size mismatch");
_Static_assert(sizeof(((VeinWlEvent *)0)->args[0]) == sizeof(VeinWlArg),
               "VeinWlEvent.args element size mismatch");

TEST_SA_SIZE(VeinClientCreds, 16);
TEST_SA_ALIGN(VeinClientCreds, 4);
TEST_SA_OFF(VeinClientCreds, cap_mask, 0);
TEST_SA_OFF(VeinClientCreds, pid, 4);
TEST_SA_OFF(VeinClientCreds, uid, 8);
TEST_SA_OFF(VeinClientCreds, gid, 12);

TEST_SA_SIZE(VeinShmCopyMeta, 24);
TEST_SA_ALIGN(VeinShmCopyMeta, 4);
TEST_SA_OFF(VeinShmCopyMeta, width, 0);
TEST_SA_OFF(VeinShmCopyMeta, height, 4);
TEST_SA_OFF(VeinShmCopyMeta, stride, 8);
TEST_SA_OFF(VeinShmCopyMeta, format, 12);
TEST_SA_OFF(VeinShmCopyMeta, offset, 16);
TEST_SA_OFF(VeinShmCopyMeta, data_len, 20);

TEST_SA_SIZE(VeinRawInputEvent, 96);
TEST_SA_ALIGN(VeinRawInputEvent, 8);
TEST_SA_OFF(VeinRawInputEvent, kind, 0);
TEST_SA_OFF(VeinRawInputEvent, device_id, 4);
TEST_SA_OFF(VeinRawInputEvent, time_usec, 8);
TEST_SA_OFF(VeinRawInputEvent, code, 16);
TEST_SA_OFF(VeinRawInputEvent, state, 20);
TEST_SA_OFF(VeinRawInputEvent, slot, 24);
TEST_SA_OFF(VeinRawInputEvent, _pad, 28);
TEST_SA_OFF(VeinRawInputEvent, dx, 32);
TEST_SA_OFF(VeinRawInputEvent, dy, 40);
TEST_SA_OFF(VeinRawInputEvent, unaccel_dx, 48);
TEST_SA_OFF(VeinRawInputEvent, unaccel_dy, 56);
TEST_SA_OFF(VeinRawInputEvent, v120_x, 64);
TEST_SA_OFF(VeinRawInputEvent, v120_y, 72);
TEST_SA_OFF(VeinRawInputEvent, tool_serial, 80);
TEST_SA_OFF(VeinRawInputEvent, tool_id, 88);

TEST_SA_SIZE(VeinXkbKeyResult, 56);
TEST_SA_ALIGN(VeinXkbKeyResult, 4);
TEST_SA_OFF(VeinXkbKeyResult, keysym, 0);
TEST_SA_OFF(VeinXkbKeyResult, mods_depressed, 4);
TEST_SA_OFF(VeinXkbKeyResult, mods_latched, 8);
TEST_SA_OFF(VeinXkbKeyResult, mods_locked, 12);
TEST_SA_OFF(VeinXkbKeyResult, group, 16);
TEST_SA_OFF(VeinXkbKeyResult, utf8_len, 20);
TEST_SA_OFF(VeinXkbKeyResult, utf8, 24);
_Static_assert(sizeof(((VeinXkbKeyResult *)0)->utf8) == 32,
               "VeinXkbKeyResult.utf8 size mismatch");

TEST_SA_SIZE(VeinRawLoopEvent, 40);
TEST_SA_ALIGN(VeinRawLoopEvent, 8);
TEST_SA_OFF(VeinRawLoopEvent, token, 0);
TEST_SA_OFF(VeinRawLoopEvent, kind, 8);
TEST_SA_OFF(VeinRawLoopEvent, fd, 12);
TEST_SA_OFF(VeinRawLoopEvent, events_mask, 16);
TEST_SA_OFF(VeinRawLoopEvent, _pad, 20);
TEST_SA_OFF(VeinRawLoopEvent, timer_expirations, 24);
TEST_SA_OFF(VeinRawLoopEvent, signal_no, 32);
TEST_SA_OFF(VeinRawLoopEvent, _pad2, 36);

TEST_SA_SIZE(VeinNestedEvent, 72);
TEST_SA_ALIGN(VeinNestedEvent, 8);
TEST_SA_OFF(VeinNestedEvent, kind, 0);
TEST_SA_OFF(VeinNestedEvent, time_ms, 4);
TEST_SA_OFF(VeinNestedEvent, width, 8);
TEST_SA_OFF(VeinNestedEvent, height, 12);
TEST_SA_OFF(VeinNestedEvent, key, 16);
TEST_SA_OFF(VeinNestedEvent, state, 20);
TEST_SA_OFF(VeinNestedEvent, mods_depressed, 24);
TEST_SA_OFF(VeinNestedEvent, mods_latched, 28);
TEST_SA_OFF(VeinNestedEvent, mods_locked, 32);
TEST_SA_OFF(VeinNestedEvent, mods_group, 36);
TEST_SA_OFF(VeinNestedEvent, x, 40);
TEST_SA_OFF(VeinNestedEvent, y, 48);
TEST_SA_OFF(VeinNestedEvent, button, 56);
TEST_SA_OFF(VeinNestedEvent, axis, 60);
TEST_SA_OFF(VeinNestedEvent, value, 64);

TEST_SA_SIZE(VeinSeatEvent, 8);
TEST_SA_ALIGN(VeinSeatEvent, 4);
TEST_SA_OFF(VeinSeatEvent, kind, 0);
TEST_SA_OFF(VeinSeatEvent, _pad, 4);

TEST_SA_SIZE(VeinUdevDevice, 464);
TEST_SA_ALIGN(VeinUdevDevice, 8);
TEST_SA_OFF(VeinUdevDevice, devnum, 0);
TEST_SA_OFF(VeinUdevDevice, kind, 8);
TEST_SA_OFF(VeinUdevDevice, boot_vga, 12);
TEST_SA_OFF(VeinUdevDevice, devnode, 16);
TEST_SA_OFF(VeinUdevDevice, sysname, 144);
TEST_SA_OFF(VeinUdevDevice, syspath, 208);
_Static_assert(sizeof(((VeinUdevDevice *)0)->devnode) == 128,
               "VeinUdevDevice.devnode size mismatch");
_Static_assert(sizeof(((VeinUdevDevice *)0)->sysname) == 64,
               "VeinUdevDevice.sysname size mismatch");
_Static_assert(sizeof(((VeinUdevDevice *)0)->syspath) == 256,
               "VeinUdevDevice.syspath size mismatch");

TEST_SA_SIZE(VeinUdevEvent, 216);
TEST_SA_ALIGN(VeinUdevEvent, 8);
TEST_SA_OFF(VeinUdevEvent, action, 0);
TEST_SA_OFF(VeinUdevEvent, kind, 4);
TEST_SA_OFF(VeinUdevEvent, devnum, 8);
TEST_SA_OFF(VeinUdevEvent, boot_vga, 16);
TEST_SA_OFF(VeinUdevEvent, _pad, 20);
TEST_SA_OFF(VeinUdevEvent, devnode, 24);
TEST_SA_OFF(VeinUdevEvent, sysname, 152);
_Static_assert(sizeof(((VeinUdevEvent *)0)->devnode) == 128,
               "VeinUdevEvent.devnode size mismatch");
_Static_assert(sizeof(((VeinUdevEvent *)0)->sysname) == 64,
               "VeinUdevEvent.sysname size mismatch");

TEST_SA_SIZE(VeinX11Event, 64);
TEST_SA_ALIGN(VeinX11Event, 4);
TEST_SA_OFF(VeinX11Event, kind, 0);
TEST_SA_OFF(VeinX11Event, window, 4);
TEST_SA_OFF(VeinX11Event, parent, 8);
TEST_SA_OFF(VeinX11Event, atom, 12);
TEST_SA_OFF(VeinX11Event, target, 16);
TEST_SA_OFF(VeinX11Event, x, 20);
TEST_SA_OFF(VeinX11Event, y, 24);
TEST_SA_OFF(VeinX11Event, width, 28);
TEST_SA_OFF(VeinX11Event, height, 32);
TEST_SA_OFF(VeinX11Event, value_mask, 36);
TEST_SA_OFF(VeinX11Event, override_redirect, 40);
TEST_SA_OFF(VeinX11Event, data0, 44);
TEST_SA_OFF(VeinX11Event, data1, 48);
TEST_SA_OFF(VeinX11Event, data2, 52);
TEST_SA_OFF(VeinX11Event, data3, 56);
TEST_SA_OFF(VeinX11Event, data4, 60);

/* ---- Static constant/define assertions ---- */

_Static_assert(VEIN_ATOM_COUNT == 52u, "VEIN_ATOM_COUNT must be 52u");
_Static_assert(VEIN_MAX_ARGS == 8u, "VEIN_MAX_ARGS must be 8u");
_Static_assert(VEIN_XKB_MAX_KEYMAP_SIZE == (16u * 1024u * 1024u),
               "VEIN_XKB_MAX_KEYMAP_SIZE must be 16 MiB");
_Static_assert(VEIN_LOOP_SIG_TERM == 0x01u, "VEIN_LOOP_SIG_TERM bit");
_Static_assert(VEIN_LOOP_SIG_INT == 0x02u, "VEIN_LOOP_SIG_INT bit");
_Static_assert(VEIN_LOOP_SIG_CHLD == 0x04u, "VEIN_LOOP_SIG_CHLD bit");
_Static_assert(VEIN_LOOP_SIG_USR1 == 0x08u, "VEIN_LOOP_SIG_USR1 bit");
_Static_assert((VEIN_LOOP_SIG_TERM & VEIN_LOOP_SIG_INT) == 0u,
               "VEIN_LOOP_SIG_TERM/INT must be disjoint");
_Static_assert((VEIN_LOOP_SIG_TERM & VEIN_LOOP_SIG_CHLD) == 0u,
               "VEIN_LOOP_SIG_TERM/CHLD must be disjoint");
_Static_assert((VEIN_LOOP_SIG_TERM & VEIN_LOOP_SIG_USR1) == 0u,
               "VEIN_LOOP_SIG_TERM/USR1 must be disjoint");
_Static_assert((VEIN_LOOP_SIG_INT & VEIN_LOOP_SIG_CHLD) == 0u,
               "VEIN_LOOP_SIG_INT/CHLD must be disjoint");
_Static_assert((VEIN_LOOP_SIG_INT & VEIN_LOOP_SIG_USR1) == 0u,
               "VEIN_LOOP_SIG_INT/USR1 must be disjoint");
_Static_assert((VEIN_LOOP_SIG_CHLD & VEIN_LOOP_SIG_USR1) == 0u,
               "VEIN_LOOP_SIG_CHLD/USR1 must be disjoint");

/* ---- Runtime checks ---- */

static int g_failures = 0;

#define CHECK(expr)                                                            \
    do {                                                                       \
        if (!(expr)) {                                                         \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #expr);    \
            g_failures++;                                                      \
        }                                                                      \
    } while (0)

#define RT_SIZE(type, expected) CHECK(sizeof(type) == (size_t)(expected))
#define RT_ALIGN(type, expected) CHECK(_Alignof(type) == (size_t)(expected))
#define RT_OFF(type, field, expected) \
    CHECK(offsetof(type, field) == (size_t)(expected))

static void check_unique_u32(const char *family, const uint32_t *vals, size_t count) {
    for (size_t i = 0; i < count; i++) {
        for (size_t j = i + 1; j < count; j++) {
            if (vals[i] == vals[j]) {
                fprintf(stderr, "FAIL: duplicate %s value 0x%x at indices %zu and %zu\n",
                        family, (unsigned)vals[i], i, j);
                g_failures++;
            }
        }
    }
}

static void check_disjoint_bits(const char *family, const uint32_t *vals, size_t count) {
    for (size_t i = 0; i < count; i++) {
        if (vals[i] == 0u || (vals[i] & (vals[i] - 1u)) != 0u) {
            fprintf(stderr, "FAIL: %s[%zu]=0x%x is not a single bit\n",
                    family, i, (unsigned)vals[i]);
            g_failures++;
        }
        for (size_t j = i + 1; j < count; j++) {
            if ((vals[i] & vals[j]) != 0u) {
                fprintf(stderr, "FAIL: %s bits 0x%x and 0x%x overlap\n",
                        family, (unsigned)vals[i], (unsigned)vals[j]);
                g_failures++;
            }
        }
    }
}

static void check_layouts(void) {
    RT_SIZE(VeinWlArg, 48);
    RT_ALIGN(VeinWlArg, 8);
    RT_OFF(VeinWlArg, kind, 0);
    RT_OFF(VeinWlArg, iface_idx, 4);
    RT_OFF(VeinWlArg, i, 8);
    RT_OFF(VeinWlArg, u, 12);
    RT_OFF(VeinWlArg, fixed_raw, 16);
    RT_OFF(VeinWlArg, obj_id, 24);
    RT_OFF(VeinWlArg, offset, 32);
    RT_OFF(VeinWlArg, len, 36);
    RT_OFF(VeinWlArg, fd, 40);
    RT_OFF(VeinWlArg, _pad, 44);

    RT_SIZE(VeinWlEvent, 432);
    RT_ALIGN(VeinWlEvent, 8);
    RT_OFF(VeinWlEvent, kind, 0);
    RT_OFF(VeinWlEvent, iface_idx, 4);
    RT_OFF(VeinWlEvent, opcode, 8);
    RT_OFF(VeinWlEvent, version, 12);
    RT_OFF(VeinWlEvent, client_id, 16);
    RT_OFF(VeinWlEvent, obj_id, 24);
    RT_OFF(VeinWlEvent, new_obj_id, 32);
    RT_OFF(VeinWlEvent, global_id, 40);
    RT_OFF(VeinWlEvent, arg_count, 44);
    RT_OFF(VeinWlEvent, args, 48);
    CHECK(sizeof(((VeinWlEvent *)0)->args) == 384);
    CHECK(sizeof(((VeinWlEvent *)0)->args[0]) == sizeof(VeinWlArg));

    RT_SIZE(VeinClientCreds, 16);
    RT_ALIGN(VeinClientCreds, 4);
    RT_OFF(VeinClientCreds, cap_mask, 0);
    RT_OFF(VeinClientCreds, pid, 4);
    RT_OFF(VeinClientCreds, uid, 8);
    RT_OFF(VeinClientCreds, gid, 12);

    RT_SIZE(VeinShmCopyMeta, 24);
    RT_ALIGN(VeinShmCopyMeta, 4);
    RT_OFF(VeinShmCopyMeta, width, 0);
    RT_OFF(VeinShmCopyMeta, height, 4);
    RT_OFF(VeinShmCopyMeta, stride, 8);
    RT_OFF(VeinShmCopyMeta, format, 12);
    RT_OFF(VeinShmCopyMeta, offset, 16);
    RT_OFF(VeinShmCopyMeta, data_len, 20);

    RT_SIZE(VeinRawInputEvent, 96);
    RT_ALIGN(VeinRawInputEvent, 8);
    RT_OFF(VeinRawInputEvent, kind, 0);
    RT_OFF(VeinRawInputEvent, device_id, 4);
    RT_OFF(VeinRawInputEvent, time_usec, 8);
    RT_OFF(VeinRawInputEvent, code, 16);
    RT_OFF(VeinRawInputEvent, state, 20);
    RT_OFF(VeinRawInputEvent, slot, 24);
    RT_OFF(VeinRawInputEvent, _pad, 28);
    RT_OFF(VeinRawInputEvent, dx, 32);
    RT_OFF(VeinRawInputEvent, dy, 40);
    RT_OFF(VeinRawInputEvent, unaccel_dx, 48);
    RT_OFF(VeinRawInputEvent, unaccel_dy, 56);
    RT_OFF(VeinRawInputEvent, v120_x, 64);
    RT_OFF(VeinRawInputEvent, v120_y, 72);
    RT_OFF(VeinRawInputEvent, tool_serial, 80);
    RT_OFF(VeinRawInputEvent, tool_id, 88);

    RT_SIZE(VeinXkbKeyResult, 56);
    RT_ALIGN(VeinXkbKeyResult, 4);
    RT_OFF(VeinXkbKeyResult, keysym, 0);
    RT_OFF(VeinXkbKeyResult, mods_depressed, 4);
    RT_OFF(VeinXkbKeyResult, mods_latched, 8);
    RT_OFF(VeinXkbKeyResult, mods_locked, 12);
    RT_OFF(VeinXkbKeyResult, group, 16);
    RT_OFF(VeinXkbKeyResult, utf8_len, 20);
    RT_OFF(VeinXkbKeyResult, utf8, 24);
    CHECK(sizeof(((VeinXkbKeyResult *)0)->utf8) == 32);

    RT_SIZE(VeinRawLoopEvent, 40);
    RT_ALIGN(VeinRawLoopEvent, 8);
    RT_OFF(VeinRawLoopEvent, token, 0);
    RT_OFF(VeinRawLoopEvent, kind, 8);
    RT_OFF(VeinRawLoopEvent, fd, 12);
    RT_OFF(VeinRawLoopEvent, events_mask, 16);
    RT_OFF(VeinRawLoopEvent, _pad, 20);
    RT_OFF(VeinRawLoopEvent, timer_expirations, 24);
    RT_OFF(VeinRawLoopEvent, signal_no, 32);
    RT_OFF(VeinRawLoopEvent, _pad2, 36);

    RT_SIZE(VeinNestedEvent, 72);
    RT_ALIGN(VeinNestedEvent, 8);
    RT_OFF(VeinNestedEvent, kind, 0);
    RT_OFF(VeinNestedEvent, time_ms, 4);
    RT_OFF(VeinNestedEvent, width, 8);
    RT_OFF(VeinNestedEvent, height, 12);
    RT_OFF(VeinNestedEvent, key, 16);
    RT_OFF(VeinNestedEvent, state, 20);
    RT_OFF(VeinNestedEvent, mods_depressed, 24);
    RT_OFF(VeinNestedEvent, mods_latched, 28);
    RT_OFF(VeinNestedEvent, mods_locked, 32);
    RT_OFF(VeinNestedEvent, mods_group, 36);
    RT_OFF(VeinNestedEvent, x, 40);
    RT_OFF(VeinNestedEvent, y, 48);
    RT_OFF(VeinNestedEvent, button, 56);
    RT_OFF(VeinNestedEvent, axis, 60);
    RT_OFF(VeinNestedEvent, value, 64);

    RT_SIZE(VeinSeatEvent, 8);
    RT_ALIGN(VeinSeatEvent, 4);
    RT_OFF(VeinSeatEvent, kind, 0);
    RT_OFF(VeinSeatEvent, _pad, 4);

    RT_SIZE(VeinUdevDevice, 464);
    RT_ALIGN(VeinUdevDevice, 8);
    RT_OFF(VeinUdevDevice, devnum, 0);
    RT_OFF(VeinUdevDevice, kind, 8);
    RT_OFF(VeinUdevDevice, boot_vga, 12);
    RT_OFF(VeinUdevDevice, devnode, 16);
    RT_OFF(VeinUdevDevice, sysname, 144);
    RT_OFF(VeinUdevDevice, syspath, 208);
    CHECK(sizeof(((VeinUdevDevice *)0)->devnode) == 128);
    CHECK(sizeof(((VeinUdevDevice *)0)->sysname) == 64);
    CHECK(sizeof(((VeinUdevDevice *)0)->syspath) == 256);

    RT_SIZE(VeinUdevEvent, 216);
    RT_ALIGN(VeinUdevEvent, 8);
    RT_OFF(VeinUdevEvent, action, 0);
    RT_OFF(VeinUdevEvent, kind, 4);
    RT_OFF(VeinUdevEvent, devnum, 8);
    RT_OFF(VeinUdevEvent, boot_vga, 16);
    RT_OFF(VeinUdevEvent, _pad, 20);
    RT_OFF(VeinUdevEvent, devnode, 24);
    RT_OFF(VeinUdevEvent, sysname, 152);
    CHECK(sizeof(((VeinUdevEvent *)0)->devnode) == 128);
    CHECK(sizeof(((VeinUdevEvent *)0)->sysname) == 64);

    RT_SIZE(VeinX11Event, 64);
    RT_ALIGN(VeinX11Event, 4);
    RT_OFF(VeinX11Event, kind, 0);
    RT_OFF(VeinX11Event, window, 4);
    RT_OFF(VeinX11Event, parent, 8);
    RT_OFF(VeinX11Event, atom, 12);
    RT_OFF(VeinX11Event, target, 16);
    RT_OFF(VeinX11Event, x, 20);
    RT_OFF(VeinX11Event, y, 24);
    RT_OFF(VeinX11Event, width, 28);
    RT_OFF(VeinX11Event, height, 32);
    RT_OFF(VeinX11Event, value_mask, 36);
    RT_OFF(VeinX11Event, override_redirect, 40);
    RT_OFF(VeinX11Event, data0, 44);
    RT_OFF(VeinX11Event, data1, 48);
    RT_OFF(VeinX11Event, data2, 52);
    RT_OFF(VeinX11Event, data3, 56);
    RT_OFF(VeinX11Event, data4, 60);
}

static void check_constants(void) {
    CHECK(VEIN_ATOM_COUNT == 52u);
    CHECK(VEIN_MAX_ARGS == 8u);
    CHECK(VEIN_XKB_MAX_KEYMAP_SIZE == (16u * 1024u * 1024u));

    const uint32_t client_caps[] = {
        VEIN_CLIENT_CAP_DEFAULT, VEIN_CLIENT_CAP_XWAYLAND, VEIN_CLIENT_CAP_SANDBOXED,
    };
    check_unique_u32("VEIN_CLIENT_CAP_*", client_caps,
                     sizeof(client_caps) / sizeof(client_caps[0]));
    check_disjoint_bits("VEIN_CLIENT_CAP_*", client_caps,
                        sizeof(client_caps) / sizeof(client_caps[0]));

    const uint32_t wl_evs[] = {
        VEIN_WL_EV_CLIENT_CONNECT, VEIN_WL_EV_CLIENT_DISCONNECT,
        VEIN_WL_EV_GLOBAL_BIND, VEIN_WL_EV_REQUEST,
        VEIN_WL_EV_OBJ_DESTROY, VEIN_WL_EV_SHM_SIGBUS,
    };
    check_unique_u32("VEIN_WL_EV_*", wl_evs, sizeof(wl_evs) / sizeof(wl_evs[0]));

    const uint32_t arg_kinds[] = {
        VEIN_ARG_NONE, VEIN_ARG_INT, VEIN_ARG_UINT, VEIN_ARG_FIXED,
        VEIN_ARG_STR, VEIN_ARG_OBJ, VEIN_ARG_NEW_ID, VEIN_ARG_ARRAY,
        VEIN_ARG_FD,
    };
    check_unique_u32("VEIN_ARG_*", arg_kinds,
                     sizeof(arg_kinds) / sizeof(arg_kinds[0]));

    const uint32_t input_evs[] = {
        VEIN_IN_NONE, VEIN_IN_DEVICE_ADDED, VEIN_IN_DEVICE_REMOVED,
        VEIN_IN_KEY, VEIN_IN_POINTER_MOTION, VEIN_IN_POINTER_ABS,
        VEIN_IN_POINTER_BUTTON, VEIN_IN_POINTER_AXIS_WHEEL,
        VEIN_IN_POINTER_AXIS_FINGER, VEIN_IN_POINTER_AXIS_CONT,
        VEIN_IN_TOUCH_DOWN, VEIN_IN_TOUCH_UP, VEIN_IN_TOUCH_MOTION,
        VEIN_IN_TOUCH_FRAME, VEIN_IN_TOUCH_CANCEL,
        VEIN_IN_TABLET_AXIS, VEIN_IN_TABLET_PROXIMITY,
        VEIN_IN_TABLET_TIP, VEIN_IN_TABLET_BUTTON,
        VEIN_IN_GESTURE_SWIPE_BEGIN, VEIN_IN_GESTURE_SWIPE_UPD,
        VEIN_IN_GESTURE_SWIPE_END, VEIN_IN_GESTURE_PINCH_BEGIN,
        VEIN_IN_GESTURE_PINCH_UPD, VEIN_IN_GESTURE_PINCH_END,
        VEIN_IN_GESTURE_HOLD_BEGIN, VEIN_IN_GESTURE_HOLD_END,
    };
    check_unique_u32("VEIN_IN_*", input_evs,
                     sizeof(input_evs) / sizeof(input_evs[0]));
    for (size_t i = 0; i < sizeof(input_evs) / sizeof(input_evs[0]); i++) {
        CHECK(input_evs[i] == (uint32_t)i);
    }

    const uint32_t dev_caps[] = {
        VEIN_DEV_CAP_KEYBOARD, VEIN_DEV_CAP_POINTER, VEIN_DEV_CAP_TOUCH,
        VEIN_DEV_CAP_TABLET_TOOL, VEIN_DEV_CAP_TABLET_PAD, VEIN_DEV_CAP_GESTURE,
    };
    check_unique_u32("VEIN_DEV_CAP_*", dev_caps,
                     sizeof(dev_caps) / sizeof(dev_caps[0]));
    check_disjoint_bits("VEIN_DEV_CAP_*", dev_caps,
                        sizeof(dev_caps) / sizeof(dev_caps[0]));

    const uint32_t cfg_ids[] = {
        VEIN_CFG_TAP, VEIN_CFG_TAP_BUTTON_MAP, VEIN_CFG_NATURAL_SCROLL,
        VEIN_CFG_ACCEL_SPEED, VEIN_CFG_ACCEL_PROFILE, VEIN_CFG_LEFT_HANDED,
        VEIN_CFG_MIDDLE_EMULATION, VEIN_CFG_CLICK_METHOD, VEIN_CFG_SCROLL_METHOD,
        VEIN_CFG_DWT, VEIN_CFG_3FG_DRAG,
    };
    check_unique_u32("VEIN_CFG_*", cfg_ids,
                     sizeof(cfg_ids) / sizeof(cfg_ids[0]));

    const uint32_t loop_evs[] = {
        VEIN_LOOP_EV_FD, VEIN_LOOP_EV_TIMER, VEIN_LOOP_EV_SIGNAL, VEIN_LOOP_EV_WAKE,
    };
    check_unique_u32("VEIN_LOOP_EV_*", loop_evs,
                     sizeof(loop_evs) / sizeof(loop_evs[0]));

    const uint32_t loop_interest[] = {
        VEIN_LOOP_IN, VEIN_LOOP_OUT, VEIN_LOOP_ERR, VEIN_LOOP_HUP,
    };
    check_unique_u32("VEIN_LOOP_IN/OUT/ERR/HUP", loop_interest,
                     sizeof(loop_interest) / sizeof(loop_interest[0]));
    check_disjoint_bits("VEIN_LOOP_IN/OUT/ERR/HUP", loop_interest,
                        sizeof(loop_interest) / sizeof(loop_interest[0]));

    const uint32_t loop_sigs[] = {
        VEIN_LOOP_SIG_TERM, VEIN_LOOP_SIG_INT, VEIN_LOOP_SIG_CHLD, VEIN_LOOP_SIG_USR1,
    };
    check_unique_u32("VEIN_LOOP_SIG_*", loop_sigs,
                     sizeof(loop_sigs) / sizeof(loop_sigs[0]));
    check_disjoint_bits("VEIN_LOOP_SIG_*", loop_sigs,
                        sizeof(loop_sigs) / sizeof(loop_sigs[0]));

    const uint32_t nested_evs[] = {
        VEIN_NESTED_EV_NONE, VEIN_NESTED_EV_RESIZE, VEIN_NESTED_EV_CLOSE,
        VEIN_NESTED_EV_KEY, VEIN_NESTED_EV_MODIFIERS,
        VEIN_NESTED_EV_POINTER_ENTER, VEIN_NESTED_EV_POINTER_LEAVE,
        VEIN_NESTED_EV_POINTER_MOTION, VEIN_NESTED_EV_POINTER_BUTTON,
        VEIN_NESTED_EV_POINTER_AXIS, VEIN_NESTED_EV_FRAME,
    };
    check_unique_u32("VEIN_NESTED_EV_*", nested_evs,
                     sizeof(nested_evs) / sizeof(nested_evs[0]));
    for (size_t i = 0; i < sizeof(nested_evs) / sizeof(nested_evs[0]); i++) {
        CHECK(nested_evs[i] == (uint32_t)i);
    }

    const uint32_t seat_evs[] = {
        VEIN_SEAT_EV_NONE, VEIN_SEAT_EV_ENABLE, VEIN_SEAT_EV_DISABLE,
    };
    check_unique_u32("VEIN_SEAT_EV_*", seat_evs,
                     sizeof(seat_evs) / sizeof(seat_evs[0]));

    const uint32_t udev_devs[] = {
        VEIN_UDEV_DEV_NONE, VEIN_UDEV_DEV_DRM, VEIN_UDEV_DEV_INPUT,
    };
    check_unique_u32("VEIN_UDEV_DEV_*", udev_devs,
                     sizeof(udev_devs) / sizeof(udev_devs[0]));

    const uint32_t udev_acts[] = {
        VEIN_UDEV_ACT_NONE, VEIN_UDEV_ACT_ADD, VEIN_UDEV_ACT_REMOVE,
        VEIN_UDEV_ACT_CHANGE,
    };
    check_unique_u32("VEIN_UDEV_ACT_*", udev_acts,
                     sizeof(udev_acts) / sizeof(udev_acts[0]));

    const uint32_t x11_state[] = {
        VEIN_X11_STATE_MAXIMIZED_VERT, VEIN_X11_STATE_MAXIMIZED_HORZ,
        VEIN_X11_STATE_FULLSCREEN, VEIN_X11_STATE_MODAL,
        VEIN_X11_STATE_HIDDEN, VEIN_X11_STATE_DEMANDS_ATTN,
    };
    check_unique_u32("VEIN_X11_STATE_*", x11_state,
                     sizeof(x11_state) / sizeof(x11_state[0]));
    check_disjoint_bits("VEIN_X11_STATE_*", x11_state,
                        sizeof(x11_state) / sizeof(x11_state[0]));

    const uint32_t x11_evs[] = {
        VEIN_X11_EV_NONE, VEIN_X11_EV_MAP_REQUEST, VEIN_X11_EV_CONFIGURE_REQUEST,
        VEIN_X11_EV_CONFIGURE_NOTIFY, VEIN_X11_EV_DESTROY_NOTIFY,
        VEIN_X11_EV_UNMAP_NOTIFY, VEIN_X11_EV_PROPERTY_NOTIFY,
        VEIN_X11_EV_CLIENT_MESSAGE, VEIN_X11_EV_FOCUS_IN, VEIN_X11_EV_FOCUS_OUT,
        VEIN_X11_EV_SELECTION_REQUEST, VEIN_X11_EV_SELECTION_NOTIFY,
        VEIN_X11_EV_SELECTION_CLEAR, VEIN_X11_EV_CREATE_NOTIFY,
        VEIN_X11_EV_ERROR, VEIN_X11_EV_XFIXES_SEL_NOTIFY, VEIN_X11_EV_MAP_NOTIFY,
    };
    check_unique_u32("VEIN_X11_EV_*", x11_evs,
                     sizeof(x11_evs) / sizeof(x11_evs[0]));
    for (size_t i = 0; i < sizeof(x11_evs) / sizeof(x11_evs[0]); i++) {
        CHECK(x11_evs[i] == (uint32_t)i);
    }

    const uint32_t atoms[] = {
        VEIN_ATOM_WL_SURFACE_ID, VEIN_ATOM_WL_SURFACE_SERIAL,
        VEIN_ATOM_NET_WM_STATE, VEIN_ATOM_NET_WM_STATE_MAXIMIZED_VERT,
        VEIN_ATOM_NET_WM_STATE_MAXIMIZED_HORZ, VEIN_ATOM_NET_WM_STATE_FULLSCREEN,
        VEIN_ATOM_NET_WM_STATE_MODAL, VEIN_ATOM_NET_WM_STATE_HIDDEN,
        VEIN_ATOM_NET_WM_STATE_DEMANDS_ATTN, VEIN_ATOM_NET_WM_FULLSCREEN_MONITORS,
        VEIN_ATOM_NET_WM_MOVERESIZE, VEIN_ATOM_NET_WM_WINDOW_TYPE,
        VEIN_ATOM_NET_WM_WINDOW_TYPE_NORMAL, VEIN_ATOM_NET_WM_WINDOW_TYPE_DIALOG,
        VEIN_ATOM_NET_WM_WINDOW_TYPE_UTILITY, VEIN_ATOM_NET_WM_WINDOW_TYPE_POPUP_MENU,
        VEIN_ATOM_NET_WM_WINDOW_TYPE_DROPDOWN, VEIN_ATOM_NET_WM_WINDOW_TYPE_TOOLTIP,
        VEIN_ATOM_NET_WM_WINDOW_TYPE_NOTIF, VEIN_ATOM_NET_WM_WINDOW_TYPE_SPLASH,
        VEIN_ATOM_WM_PROTOCOLS, VEIN_ATOM_WM_DELETE_WINDOW, VEIN_ATOM_WM_TAKE_FOCUS,
        VEIN_ATOM_CLIPBOARD, VEIN_ATOM_PRIMARY, VEIN_ATOM_TARGETS,
        VEIN_ATOM_UTF8_STRING, VEIN_ATOM_INCR, VEIN_ATOM_XDND_AWARE,
        VEIN_ATOM_XDND_ENTER, VEIN_ATOM_XDND_POSITION, VEIN_ATOM_XDND_STATUS,
        VEIN_ATOM_XDND_DROP, VEIN_ATOM_XDND_FINISHED, VEIN_ATOM_XDND_SELECTION,
        VEIN_ATOM_XDND_TYPE_LIST, VEIN_ATOM_XDND_ACTION_COPY,
        VEIN_ATOM_XDND_ACTION_MOVE, VEIN_ATOM_XSETTINGS_S0,
        VEIN_ATOM_XSETTINGS_SETTINGS, VEIN_ATOM_NET_WM_NAME,
        VEIN_ATOM_NET_ACTIVE_WINDOW, VEIN_ATOM_WM_CHANGE_STATE, VEIN_ATOM_WM_NAME,
        VEIN_ATOM_WM_CLASS, VEIN_ATOM_WM_NORMAL_HINTS, VEIN_ATOM_WM_TRANSIENT_FOR,
        VEIN_ATOM_GTK_FRAME_EXTENTS, VEIN_ATOM_TEXT_PLAIN,
        VEIN_ATOM_TEXT_PLAIN_UTF8, VEIN_ATOM_STRING, VEIN_ATOM_ATOM,
    };
    CHECK(sizeof(atoms) / sizeof(atoms[0]) == VEIN_ATOM_COUNT);
    check_unique_u32("VEIN_ATOM_*", atoms, sizeof(atoms) / sizeof(atoms[0]));
    for (size_t i = 0; i < sizeof(atoms) / sizeof(atoms[0]); i++) {
        CHECK(atoms[i] == (uint32_t)i);
        CHECK(atoms[i] < VEIN_ATOM_COUNT);
    }
}

int main(void) {
    check_layouts();
    check_constants();
    if (g_failures != 0) {
        fprintf(stderr, "c_vein_abi_layouts: %d failure(s)\n", g_failures);
        return 1;
    }
    printf("c_vein_abi_layouts: OK (12 structs, constants, enums)\n");
    return 0;
}
