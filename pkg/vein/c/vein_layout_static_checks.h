#pragma once
// Compile-time ABI layout guards matching Blood @repr(C) structs in pkg/vein.
// Included outside extern "C" blocks by the vein C headers.
#include <stddef.h>
#include "vein_gles.h"
#include "vein_vulkan.h"
#include "vein_nested.h"
#include "vein_session_udev.h"
#include "vein_input.h"
#include "vein_drm_gbm.h"
#include "vein_xwayland.h"
#include "vein_loop.h"

// VeinGlesDmabuf <-> RawGlesDmabuf
_Static_assert(sizeof(VeinGlesDmabuf) == 104u, "VeinGlesDmabuf layout mismatch: sizeof(VeinGlesDmabuf)");
_Static_assert(_Alignof(VeinGlesDmabuf) == 8u, "VeinGlesDmabuf layout mismatch: _Alignof(VeinGlesDmabuf)");
_Static_assert(offsetof(VeinGlesDmabuf, width) == 0u, "VeinGlesDmabuf layout mismatch: offsetof(VeinGlesDmabuf, width)");
_Static_assert(offsetof(VeinGlesDmabuf, height) == 4u, "VeinGlesDmabuf layout mismatch: offsetof(VeinGlesDmabuf, height)");
_Static_assert(offsetof(VeinGlesDmabuf, fourcc) == 8u, "VeinGlesDmabuf layout mismatch: offsetof(VeinGlesDmabuf, fourcc)");
_Static_assert(offsetof(VeinGlesDmabuf, num_planes) == 12u, "VeinGlesDmabuf layout mismatch: offsetof(VeinGlesDmabuf, num_planes)");
_Static_assert(offsetof(VeinGlesDmabuf, flags) == 16u, "VeinGlesDmabuf layout mismatch: offsetof(VeinGlesDmabuf, flags)");
_Static_assert(offsetof(VeinGlesDmabuf, _pad) == 20u, "VeinGlesDmabuf layout mismatch: offsetof(VeinGlesDmabuf, _pad)");
_Static_assert(offsetof(VeinGlesDmabuf, fds) == 24u, "VeinGlesDmabuf layout mismatch: offsetof(VeinGlesDmabuf, fds)");
_Static_assert(offsetof(VeinGlesDmabuf, offsets) == 40u, "VeinGlesDmabuf layout mismatch: offsetof(VeinGlesDmabuf, offsets)");
_Static_assert(offsetof(VeinGlesDmabuf, strides) == 56u, "VeinGlesDmabuf layout mismatch: offsetof(VeinGlesDmabuf, strides)");
_Static_assert(offsetof(VeinGlesDmabuf, modifiers) == 72u, "VeinGlesDmabuf layout mismatch: offsetof(VeinGlesDmabuf, modifiers)");

// VeinVkDmabuf <-> RawVkDmabuf
_Static_assert(sizeof(VeinVkDmabuf) == 112u, "VeinVkDmabuf layout mismatch: sizeof(VeinVkDmabuf)");
_Static_assert(_Alignof(VeinVkDmabuf) == 8u, "VeinVkDmabuf layout mismatch: _Alignof(VeinVkDmabuf)");
_Static_assert(offsetof(VeinVkDmabuf, width) == 0u, "VeinVkDmabuf layout mismatch: offsetof(VeinVkDmabuf, width)");
_Static_assert(offsetof(VeinVkDmabuf, height) == 4u, "VeinVkDmabuf layout mismatch: offsetof(VeinVkDmabuf, height)");
_Static_assert(offsetof(VeinVkDmabuf, fourcc) == 8u, "VeinVkDmabuf layout mismatch: offsetof(VeinVkDmabuf, fourcc)");
_Static_assert(offsetof(VeinVkDmabuf, num_planes) == 12u, "VeinVkDmabuf layout mismatch: offsetof(VeinVkDmabuf, num_planes)");
_Static_assert(offsetof(VeinVkDmabuf, ycbcr_matrix) == 16u, "VeinVkDmabuf layout mismatch: offsetof(VeinVkDmabuf, ycbcr_matrix)");
_Static_assert(offsetof(VeinVkDmabuf, ycbcr_range) == 20u, "VeinVkDmabuf layout mismatch: offsetof(VeinVkDmabuf, ycbcr_range)");
_Static_assert(offsetof(VeinVkDmabuf, ycbcr_siting) == 24u, "VeinVkDmabuf layout mismatch: offsetof(VeinVkDmabuf, ycbcr_siting)");
_Static_assert(offsetof(VeinVkDmabuf, _pad) == 28u, "VeinVkDmabuf layout mismatch: offsetof(VeinVkDmabuf, _pad)");
_Static_assert(offsetof(VeinVkDmabuf, fds) == 32u, "VeinVkDmabuf layout mismatch: offsetof(VeinVkDmabuf, fds)");
_Static_assert(offsetof(VeinVkDmabuf, offsets) == 48u, "VeinVkDmabuf layout mismatch: offsetof(VeinVkDmabuf, offsets)");
_Static_assert(offsetof(VeinVkDmabuf, strides) == 64u, "VeinVkDmabuf layout mismatch: offsetof(VeinVkDmabuf, strides)");
_Static_assert(offsetof(VeinVkDmabuf, modifiers) == 80u, "VeinVkDmabuf layout mismatch: offsetof(VeinVkDmabuf, modifiers)");

// VeinVkPush <-> RawVkPush
_Static_assert(sizeof(VeinVkPush) == 128u, "VeinVkPush layout mismatch: sizeof(VeinVkPush)");
_Static_assert(_Alignof(VeinVkPush) == 4u, "VeinVkPush layout mismatch: _Alignof(VeinVkPush)");
_Static_assert(offsetof(VeinVkPush, pos_a) == 0u, "VeinVkPush layout mismatch: offsetof(VeinVkPush, pos_a)");
_Static_assert(offsetof(VeinVkPush, pos_b) == 16u, "VeinVkPush layout mismatch: offsetof(VeinVkPush, pos_b)");
_Static_assert(offsetof(VeinVkPush, tex_a) == 32u, "VeinVkPush layout mismatch: offsetof(VeinVkPush, tex_a)");
_Static_assert(offsetof(VeinVkPush, color) == 48u, "VeinVkPush layout mismatch: offsetof(VeinVkPush, color)");
_Static_assert(offsetof(VeinVkPush, misc) == 64u, "VeinVkPush layout mismatch: offsetof(VeinVkPush, misc)");
_Static_assert(offsetof(VeinVkPush, csc0) == 80u, "VeinVkPush layout mismatch: offsetof(VeinVkPush, csc0)");
_Static_assert(offsetof(VeinVkPush, csc1) == 96u, "VeinVkPush layout mismatch: offsetof(VeinVkPush, csc1)");
_Static_assert(offsetof(VeinVkPush, csc2) == 112u, "VeinVkPush layout mismatch: offsetof(VeinVkPush, csc2)");

// VeinNestedEvent <-> RawNestedEvent
_Static_assert(sizeof(VeinNestedEvent) == 72u, "VeinNestedEvent layout mismatch: sizeof(VeinNestedEvent)");
_Static_assert(_Alignof(VeinNestedEvent) == 8u, "VeinNestedEvent layout mismatch: _Alignof(VeinNestedEvent)");
_Static_assert(offsetof(VeinNestedEvent, kind) == 0u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, kind)");
_Static_assert(offsetof(VeinNestedEvent, time_ms) == 4u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, time_ms)");
_Static_assert(offsetof(VeinNestedEvent, width) == 8u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, width)");
_Static_assert(offsetof(VeinNestedEvent, height) == 12u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, height)");
_Static_assert(offsetof(VeinNestedEvent, key) == 16u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, key)");
_Static_assert(offsetof(VeinNestedEvent, state) == 20u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, state)");
_Static_assert(offsetof(VeinNestedEvent, mods_depressed) == 24u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, mods_depressed)");
_Static_assert(offsetof(VeinNestedEvent, mods_latched) == 28u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, mods_latched)");
_Static_assert(offsetof(VeinNestedEvent, mods_locked) == 32u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, mods_locked)");
_Static_assert(offsetof(VeinNestedEvent, mods_group) == 36u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, mods_group)");
_Static_assert(offsetof(VeinNestedEvent, x) == 40u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, x)");
_Static_assert(offsetof(VeinNestedEvent, y) == 48u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, y)");
_Static_assert(offsetof(VeinNestedEvent, button) == 56u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, button)");
_Static_assert(offsetof(VeinNestedEvent, axis) == 60u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, axis)");
_Static_assert(offsetof(VeinNestedEvent, value) == 64u, "VeinNestedEvent layout mismatch: offsetof(VeinNestedEvent, value)");

// VeinSeatEvent <-> RawSeatEvent
_Static_assert(sizeof(VeinSeatEvent) == 8u, "VeinSeatEvent layout mismatch: sizeof(VeinSeatEvent)");
_Static_assert(_Alignof(VeinSeatEvent) == 4u, "VeinSeatEvent layout mismatch: _Alignof(VeinSeatEvent)");
_Static_assert(offsetof(VeinSeatEvent, kind) == 0u, "VeinSeatEvent layout mismatch: offsetof(VeinSeatEvent, kind)");
_Static_assert(offsetof(VeinSeatEvent, _pad) == 4u, "VeinSeatEvent layout mismatch: offsetof(VeinSeatEvent, _pad)");

// VeinUdevDevice <-> RawUdevDevice
_Static_assert(sizeof(VeinUdevDevice) == 464u, "VeinUdevDevice layout mismatch: sizeof(VeinUdevDevice)");
_Static_assert(_Alignof(VeinUdevDevice) == 8u, "VeinUdevDevice layout mismatch: _Alignof(VeinUdevDevice)");
_Static_assert(offsetof(VeinUdevDevice, devnum) == 0u, "VeinUdevDevice layout mismatch: offsetof(VeinUdevDevice, devnum)");
_Static_assert(offsetof(VeinUdevDevice, kind) == 8u, "VeinUdevDevice layout mismatch: offsetof(VeinUdevDevice, kind)");
_Static_assert(offsetof(VeinUdevDevice, boot_vga) == 12u, "VeinUdevDevice layout mismatch: offsetof(VeinUdevDevice, boot_vga)");
_Static_assert(offsetof(VeinUdevDevice, devnode) == 16u, "VeinUdevDevice layout mismatch: offsetof(VeinUdevDevice, devnode)");
_Static_assert(offsetof(VeinUdevDevice, sysname) == 144u, "VeinUdevDevice layout mismatch: offsetof(VeinUdevDevice, sysname)");
_Static_assert(offsetof(VeinUdevDevice, syspath) == 208u, "VeinUdevDevice layout mismatch: offsetof(VeinUdevDevice, syspath)");

// VeinUdevEvent <-> RawUdevEvent
_Static_assert(sizeof(VeinUdevEvent) == 216u, "VeinUdevEvent layout mismatch: sizeof(VeinUdevEvent)");
_Static_assert(_Alignof(VeinUdevEvent) == 8u, "VeinUdevEvent layout mismatch: _Alignof(VeinUdevEvent)");
_Static_assert(offsetof(VeinUdevEvent, action) == 0u, "VeinUdevEvent layout mismatch: offsetof(VeinUdevEvent, action)");
_Static_assert(offsetof(VeinUdevEvent, kind) == 4u, "VeinUdevEvent layout mismatch: offsetof(VeinUdevEvent, kind)");
_Static_assert(offsetof(VeinUdevEvent, devnum) == 8u, "VeinUdevEvent layout mismatch: offsetof(VeinUdevEvent, devnum)");
_Static_assert(offsetof(VeinUdevEvent, boot_vga) == 16u, "VeinUdevEvent layout mismatch: offsetof(VeinUdevEvent, boot_vga)");
_Static_assert(offsetof(VeinUdevEvent, _pad) == 20u, "VeinUdevEvent layout mismatch: offsetof(VeinUdevEvent, _pad)");
_Static_assert(offsetof(VeinUdevEvent, devnode) == 24u, "VeinUdevEvent layout mismatch: offsetof(VeinUdevEvent, devnode)");
_Static_assert(offsetof(VeinUdevEvent, sysname) == 152u, "VeinUdevEvent layout mismatch: offsetof(VeinUdevEvent, sysname)");

// VeinRawInputEvent <-> RawInputEvent
_Static_assert(sizeof(VeinRawInputEvent) == 96u, "VeinRawInputEvent layout mismatch: sizeof(VeinRawInputEvent)");
_Static_assert(_Alignof(VeinRawInputEvent) == 8u, "VeinRawInputEvent layout mismatch: _Alignof(VeinRawInputEvent)");
_Static_assert(offsetof(VeinRawInputEvent, kind) == 0u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, kind)");
_Static_assert(offsetof(VeinRawInputEvent, device_id) == 4u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, device_id)");
_Static_assert(offsetof(VeinRawInputEvent, time_usec) == 8u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, time_usec)");
_Static_assert(offsetof(VeinRawInputEvent, code) == 16u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, code)");
_Static_assert(offsetof(VeinRawInputEvent, state) == 20u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, state)");
_Static_assert(offsetof(VeinRawInputEvent, slot) == 24u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, slot)");
_Static_assert(offsetof(VeinRawInputEvent, _pad) == 28u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, _pad)");
_Static_assert(offsetof(VeinRawInputEvent, dx) == 32u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, dx)");
_Static_assert(offsetof(VeinRawInputEvent, dy) == 40u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, dy)");
_Static_assert(offsetof(VeinRawInputEvent, unaccel_dx) == 48u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, unaccel_dx)");
_Static_assert(offsetof(VeinRawInputEvent, unaccel_dy) == 56u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, unaccel_dy)");
_Static_assert(offsetof(VeinRawInputEvent, v120_x) == 64u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, v120_x)");
_Static_assert(offsetof(VeinRawInputEvent, v120_y) == 72u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, v120_y)");
_Static_assert(offsetof(VeinRawInputEvent, tool_serial) == 80u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, tool_serial)");
_Static_assert(offsetof(VeinRawInputEvent, tool_id) == 88u, "VeinRawInputEvent layout mismatch: offsetof(VeinRawInputEvent, tool_id)");

// VeinXkbKeyResult <-> RawXkbKeyResult
_Static_assert(sizeof(VeinXkbKeyResult) == 56u, "VeinXkbKeyResult layout mismatch: sizeof(VeinXkbKeyResult)");
_Static_assert(_Alignof(VeinXkbKeyResult) == 4u, "VeinXkbKeyResult layout mismatch: _Alignof(VeinXkbKeyResult)");
_Static_assert(offsetof(VeinXkbKeyResult, keysym) == 0u, "VeinXkbKeyResult layout mismatch: offsetof(VeinXkbKeyResult, keysym)");
_Static_assert(offsetof(VeinXkbKeyResult, mods_depressed) == 4u, "VeinXkbKeyResult layout mismatch: offsetof(VeinXkbKeyResult, mods_depressed)");
_Static_assert(offsetof(VeinXkbKeyResult, mods_latched) == 8u, "VeinXkbKeyResult layout mismatch: offsetof(VeinXkbKeyResult, mods_latched)");
_Static_assert(offsetof(VeinXkbKeyResult, mods_locked) == 12u, "VeinXkbKeyResult layout mismatch: offsetof(VeinXkbKeyResult, mods_locked)");
_Static_assert(offsetof(VeinXkbKeyResult, group) == 16u, "VeinXkbKeyResult layout mismatch: offsetof(VeinXkbKeyResult, group)");
_Static_assert(offsetof(VeinXkbKeyResult, utf8_len) == 20u, "VeinXkbKeyResult layout mismatch: offsetof(VeinXkbKeyResult, utf8_len)");
_Static_assert(offsetof(VeinXkbKeyResult, utf8) == 24u, "VeinXkbKeyResult layout mismatch: offsetof(VeinXkbKeyResult, utf8)");

// VeinDrmMode <-> RawDrmMode
_Static_assert(sizeof(VeinDrmMode) == 64u, "VeinDrmMode layout mismatch: sizeof(VeinDrmMode)");
_Static_assert(_Alignof(VeinDrmMode) == 4u, "VeinDrmMode layout mismatch: _Alignof(VeinDrmMode)");
_Static_assert(offsetof(VeinDrmMode, width) == 0u, "VeinDrmMode layout mismatch: offsetof(VeinDrmMode, width)");
_Static_assert(offsetof(VeinDrmMode, height) == 4u, "VeinDrmMode layout mismatch: offsetof(VeinDrmMode, height)");
_Static_assert(offsetof(VeinDrmMode, refresh_mhz) == 8u, "VeinDrmMode layout mismatch: offsetof(VeinDrmMode, refresh_mhz)");
_Static_assert(offsetof(VeinDrmMode, flags) == 12u, "VeinDrmMode layout mismatch: offsetof(VeinDrmMode, flags)");
_Static_assert(offsetof(VeinDrmMode, type) == 16u, "VeinDrmMode layout mismatch: offsetof(VeinDrmMode, type)");
_Static_assert(offsetof(VeinDrmMode, preferred) == 20u, "VeinDrmMode layout mismatch: offsetof(VeinDrmMode, preferred)");
_Static_assert(offsetof(VeinDrmMode, clock_khz) == 24u, "VeinDrmMode layout mismatch: offsetof(VeinDrmMode, clock_khz)");
_Static_assert(offsetof(VeinDrmMode, _pad) == 28u, "VeinDrmMode layout mismatch: offsetof(VeinDrmMode, _pad)");
_Static_assert(offsetof(VeinDrmMode, name) == 32u, "VeinDrmMode layout mismatch: offsetof(VeinDrmMode, name)");

// VeinDrmConnectorInfo <-> RawDrmConnectorInfo
_Static_assert(sizeof(VeinDrmConnectorInfo) == 152u, "VeinDrmConnectorInfo layout mismatch: sizeof(VeinDrmConnectorInfo)");
_Static_assert(_Alignof(VeinDrmConnectorInfo) == 4u, "VeinDrmConnectorInfo layout mismatch: _Alignof(VeinDrmConnectorInfo)");
_Static_assert(offsetof(VeinDrmConnectorInfo, connector_id) == 0u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, connector_id)");
_Static_assert(offsetof(VeinDrmConnectorInfo, connector_type) == 4u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, connector_type)");
_Static_assert(offsetof(VeinDrmConnectorInfo, connector_type_id) == 8u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, connector_type_id)");
_Static_assert(offsetof(VeinDrmConnectorInfo, connected) == 12u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, connected)");
_Static_assert(offsetof(VeinDrmConnectorInfo, crtc_id) == 16u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, crtc_id)");
_Static_assert(offsetof(VeinDrmConnectorInfo, physical_w_mm) == 20u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, physical_w_mm)");
_Static_assert(offsetof(VeinDrmConnectorInfo, physical_h_mm) == 24u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, physical_h_mm)");
_Static_assert(offsetof(VeinDrmConnectorInfo, non_desktop) == 28u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, non_desktop)");
_Static_assert(offsetof(VeinDrmConnectorInfo, mode_count) == 32u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, mode_count)");
_Static_assert(offsetof(VeinDrmConnectorInfo, has_hdr_metadata) == 36u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, has_hdr_metadata)");
_Static_assert(offsetof(VeinDrmConnectorInfo, hdr_max_cll) == 40u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, hdr_max_cll)");
_Static_assert(offsetof(VeinDrmConnectorInfo, hdr_max_fall) == 44u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, hdr_max_fall)");
_Static_assert(offsetof(VeinDrmConnectorInfo, hdr_min_luma_0001) == 48u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, hdr_min_luma_0001)");
_Static_assert(offsetof(VeinDrmConnectorInfo, vrr_capable) == 52u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, vrr_capable)");
_Static_assert(offsetof(VeinDrmConnectorInfo, make) == 56u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, make)");
_Static_assert(offsetof(VeinDrmConnectorInfo, model) == 88u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, model)");
_Static_assert(offsetof(VeinDrmConnectorInfo, serial) == 120u, "VeinDrmConnectorInfo layout mismatch: offsetof(VeinDrmConnectorInfo, serial)");

// VeinDrmCrtcInfo <-> RawDrmCrtcInfo
_Static_assert(sizeof(VeinDrmCrtcInfo) == 24u, "VeinDrmCrtcInfo layout mismatch: sizeof(VeinDrmCrtcInfo)");
_Static_assert(_Alignof(VeinDrmCrtcInfo) == 4u, "VeinDrmCrtcInfo layout mismatch: _Alignof(VeinDrmCrtcInfo)");
_Static_assert(offsetof(VeinDrmCrtcInfo, crtc_id) == 0u, "VeinDrmCrtcInfo layout mismatch: offsetof(VeinDrmCrtcInfo, crtc_id)");
_Static_assert(offsetof(VeinDrmCrtcInfo, active) == 4u, "VeinDrmCrtcInfo layout mismatch: offsetof(VeinDrmCrtcInfo, active)");
_Static_assert(offsetof(VeinDrmCrtcInfo, mode_valid) == 8u, "VeinDrmCrtcInfo layout mismatch: offsetof(VeinDrmCrtcInfo, mode_valid)");
_Static_assert(offsetof(VeinDrmCrtcInfo, width) == 12u, "VeinDrmCrtcInfo layout mismatch: offsetof(VeinDrmCrtcInfo, width)");
_Static_assert(offsetof(VeinDrmCrtcInfo, height) == 16u, "VeinDrmCrtcInfo layout mismatch: offsetof(VeinDrmCrtcInfo, height)");
_Static_assert(offsetof(VeinDrmCrtcInfo, refresh_mhz) == 20u, "VeinDrmCrtcInfo layout mismatch: offsetof(VeinDrmCrtcInfo, refresh_mhz)");

// VeinDrmPlaneInfo <-> RawDrmPlaneInfo
_Static_assert(sizeof(VeinDrmPlaneInfo) == 16u, "VeinDrmPlaneInfo layout mismatch: sizeof(VeinDrmPlaneInfo)");
_Static_assert(_Alignof(VeinDrmPlaneInfo) == 4u, "VeinDrmPlaneInfo layout mismatch: _Alignof(VeinDrmPlaneInfo)");
_Static_assert(offsetof(VeinDrmPlaneInfo, plane_id) == 0u, "VeinDrmPlaneInfo layout mismatch: offsetof(VeinDrmPlaneInfo, plane_id)");
_Static_assert(offsetof(VeinDrmPlaneInfo, possible_crtcs) == 4u, "VeinDrmPlaneInfo layout mismatch: offsetof(VeinDrmPlaneInfo, possible_crtcs)");
_Static_assert(offsetof(VeinDrmPlaneInfo, plane_type) == 8u, "VeinDrmPlaneInfo layout mismatch: offsetof(VeinDrmPlaneInfo, plane_type)");
_Static_assert(offsetof(VeinDrmPlaneInfo, crtc_id) == 12u, "VeinDrmPlaneInfo layout mismatch: offsetof(VeinDrmPlaneInfo, crtc_id)");

// VeinDrmFlipEvent <-> RawDrmFlipEvent
_Static_assert(sizeof(VeinDrmFlipEvent) == 24u, "VeinDrmFlipEvent layout mismatch: sizeof(VeinDrmFlipEvent)");
_Static_assert(_Alignof(VeinDrmFlipEvent) == 8u, "VeinDrmFlipEvent layout mismatch: _Alignof(VeinDrmFlipEvent)");
_Static_assert(offsetof(VeinDrmFlipEvent, crtc_id) == 0u, "VeinDrmFlipEvent layout mismatch: offsetof(VeinDrmFlipEvent, crtc_id)");
_Static_assert(offsetof(VeinDrmFlipEvent, frame) == 4u, "VeinDrmFlipEvent layout mismatch: offsetof(VeinDrmFlipEvent, frame)");
_Static_assert(offsetof(VeinDrmFlipEvent, sec) == 8u, "VeinDrmFlipEvent layout mismatch: offsetof(VeinDrmFlipEvent, sec)");
_Static_assert(offsetof(VeinDrmFlipEvent, usec) == 12u, "VeinDrmFlipEvent layout mismatch: offsetof(VeinDrmFlipEvent, usec)");
_Static_assert(offsetof(VeinDrmFlipEvent, user_data) == 16u, "VeinDrmFlipEvent layout mismatch: offsetof(VeinDrmFlipEvent, user_data)");

// VeinGbmExport <-> RawGbmExport
_Static_assert(sizeof(VeinGbmExport) == 80u, "VeinGbmExport layout mismatch: sizeof(VeinGbmExport)");
_Static_assert(_Alignof(VeinGbmExport) == 8u, "VeinGbmExport layout mismatch: _Alignof(VeinGbmExport)");
_Static_assert(offsetof(VeinGbmExport, bo_handle) == 0u, "VeinGbmExport layout mismatch: offsetof(VeinGbmExport, bo_handle)");
_Static_assert(offsetof(VeinGbmExport, width) == 8u, "VeinGbmExport layout mismatch: offsetof(VeinGbmExport, width)");
_Static_assert(offsetof(VeinGbmExport, height) == 12u, "VeinGbmExport layout mismatch: offsetof(VeinGbmExport, height)");
_Static_assert(offsetof(VeinGbmExport, format) == 16u, "VeinGbmExport layout mismatch: offsetof(VeinGbmExport, format)");
_Static_assert(offsetof(VeinGbmExport, num_planes) == 20u, "VeinGbmExport layout mismatch: offsetof(VeinGbmExport, num_planes)");
_Static_assert(offsetof(VeinGbmExport, modifier) == 24u, "VeinGbmExport layout mismatch: offsetof(VeinGbmExport, modifier)");
_Static_assert(offsetof(VeinGbmExport, fds) == 32u, "VeinGbmExport layout mismatch: offsetof(VeinGbmExport, fds)");
_Static_assert(offsetof(VeinGbmExport, strides) == 48u, "VeinGbmExport layout mismatch: offsetof(VeinGbmExport, strides)");
_Static_assert(offsetof(VeinGbmExport, offsets) == 64u, "VeinGbmExport layout mismatch: offsetof(VeinGbmExport, offsets)");

// VeinHdrStaticMeta <-> RawHdrStaticMeta
_Static_assert(sizeof(VeinHdrStaticMeta) == 24u, "VeinHdrStaticMeta layout mismatch: sizeof(VeinHdrStaticMeta)");
_Static_assert(_Alignof(VeinHdrStaticMeta) == 4u, "VeinHdrStaticMeta layout mismatch: _Alignof(VeinHdrStaticMeta)");
_Static_assert(offsetof(VeinHdrStaticMeta, eotf) == 0u, "VeinHdrStaticMeta layout mismatch: offsetof(VeinHdrStaticMeta, eotf)");
_Static_assert(offsetof(VeinHdrStaticMeta, max_cll) == 4u, "VeinHdrStaticMeta layout mismatch: offsetof(VeinHdrStaticMeta, max_cll)");
_Static_assert(offsetof(VeinHdrStaticMeta, max_fall) == 8u, "VeinHdrStaticMeta layout mismatch: offsetof(VeinHdrStaticMeta, max_fall)");
_Static_assert(offsetof(VeinHdrStaticMeta, max_luma) == 12u, "VeinHdrStaticMeta layout mismatch: offsetof(VeinHdrStaticMeta, max_luma)");
_Static_assert(offsetof(VeinHdrStaticMeta, min_luma_0001) == 16u, "VeinHdrStaticMeta layout mismatch: offsetof(VeinHdrStaticMeta, min_luma_0001)");
_Static_assert(offsetof(VeinHdrStaticMeta, _pad) == 20u, "VeinHdrStaticMeta layout mismatch: offsetof(VeinHdrStaticMeta, _pad)");

// VeinX11Event <-> RawX11Event
_Static_assert(sizeof(VeinX11Event) == 64u, "VeinX11Event layout mismatch: sizeof(VeinX11Event)");
_Static_assert(_Alignof(VeinX11Event) == 4u, "VeinX11Event layout mismatch: _Alignof(VeinX11Event)");
_Static_assert(offsetof(VeinX11Event, kind) == 0u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, kind)");
_Static_assert(offsetof(VeinX11Event, window) == 4u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, window)");
_Static_assert(offsetof(VeinX11Event, parent) == 8u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, parent)");
_Static_assert(offsetof(VeinX11Event, atom) == 12u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, atom)");
_Static_assert(offsetof(VeinX11Event, target) == 16u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, target)");
_Static_assert(offsetof(VeinX11Event, x) == 20u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, x)");
_Static_assert(offsetof(VeinX11Event, y) == 24u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, y)");
_Static_assert(offsetof(VeinX11Event, width) == 28u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, width)");
_Static_assert(offsetof(VeinX11Event, height) == 32u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, height)");
_Static_assert(offsetof(VeinX11Event, value_mask) == 36u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, value_mask)");
_Static_assert(offsetof(VeinX11Event, override_redirect) == 40u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, override_redirect)");
_Static_assert(offsetof(VeinX11Event, data0) == 44u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, data0)");
_Static_assert(offsetof(VeinX11Event, data1) == 48u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, data1)");
_Static_assert(offsetof(VeinX11Event, data2) == 52u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, data2)");
_Static_assert(offsetof(VeinX11Event, data3) == 56u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, data3)");
_Static_assert(offsetof(VeinX11Event, data4) == 60u, "VeinX11Event layout mismatch: offsetof(VeinX11Event, data4)");

// VeinRawLoopEvent <-> RawLoopEvent
_Static_assert(sizeof(VeinRawLoopEvent) == 40u, "VeinRawLoopEvent layout mismatch: sizeof(VeinRawLoopEvent)");
_Static_assert(_Alignof(VeinRawLoopEvent) == 8u, "VeinRawLoopEvent layout mismatch: _Alignof(VeinRawLoopEvent)");
_Static_assert(offsetof(VeinRawLoopEvent, token) == 0u, "VeinRawLoopEvent layout mismatch: offsetof(VeinRawLoopEvent, token)");
_Static_assert(offsetof(VeinRawLoopEvent, kind) == 8u, "VeinRawLoopEvent layout mismatch: offsetof(VeinRawLoopEvent, kind)");
_Static_assert(offsetof(VeinRawLoopEvent, fd) == 12u, "VeinRawLoopEvent layout mismatch: offsetof(VeinRawLoopEvent, fd)");
_Static_assert(offsetof(VeinRawLoopEvent, events_mask) == 16u, "VeinRawLoopEvent layout mismatch: offsetof(VeinRawLoopEvent, events_mask)");
_Static_assert(offsetof(VeinRawLoopEvent, _pad) == 20u, "VeinRawLoopEvent layout mismatch: offsetof(VeinRawLoopEvent, _pad)");
_Static_assert(offsetof(VeinRawLoopEvent, timer_expirations) == 24u, "VeinRawLoopEvent layout mismatch: offsetof(VeinRawLoopEvent, timer_expirations)");
_Static_assert(offsetof(VeinRawLoopEvent, signal_no) == 32u, "VeinRawLoopEvent layout mismatch: offsetof(VeinRawLoopEvent, signal_no)");
_Static_assert(offsetof(VeinRawLoopEvent, _pad2) == 36u, "VeinRawLoopEvent layout mismatch: offsetof(VeinRawLoopEvent, _pad2)");
