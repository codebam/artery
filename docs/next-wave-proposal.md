# Artery / Vein: make display changes safe to try

**Ship 1–3 first.** A share should never switch desktops without consent.
A display preview should show the mode the driver accepted, and walking away
from a bad preview should restore the entire desk. Those failures outrank
settings that can be corrected after the fact: a leaked frame cannot be taken
back, and a blank screen can hide the very control needed to undo the change.

[Artery 9c48fc15](https://github.com/codebam/artery/tree/9c48fc15c752e5aee0691e630be7ce2d74888450)
already has named-monitor sharing, first-frame checks for hotplug, and mirror
scanout. The gaps below are where those features meet. Artery builds its own
[copy of Vein](../workspace.blood); [standalone Vein a50dbdc7](https://github.com/codebam/vein/tree/a50dbdc726f53786a0515c1253a210c1bc3a7c50)
is a separate target. These are source observations and proposed tests, not
claims of failures reproduced on hardware.

## Ranked slices

### 1. Pause a share when its monitor becomes a mirror sink — Artery

A person sharing B has not selected A. [Live source resolution](../apps/artery/runtime_dbus.blood#L9185)
checks the name and enabled flag, but [scanout](../apps/artery/runtime.blood#L7274)
can now show A on a still-enabled B. Treat loss of B's independent desktop like
unplugging it, rather than silently following A.

**Accept when:**

- With distinct test patterns on A and B, share B, then mirror B from A. From the first mirrored frame, neither the GPU path nor the framebuffer fallback submits A's pixels or a crop of B's old coordinates.
- Detach B and paint a fresh pattern. The stream resumes with B's new pixels, not a cached mirror frame. A separate stream explicitly sharing A continues throughout. Extend the [monitor-source tests](../apps/artery/tests/screencast_monitor_source_tests.blood).

### 2. Make an IPC display preview change the actual output — Artery + bundled Vein

[The IPC handler](../apps/artery/apply/output.blood#L509) starts a timer and
edits output records. [Runtime scale sync](../apps/artery/runtime.blood#L14089)
is not the [connector mode check](../apps/artery/runtime_drm_ext.blood#L1952)
used for Wayland requests. A changed JSON reply alone cannot prove a modeset.

**Accept when:**

- On a two-mode simulated connector, send an advertised mode, position and rotation via `artery msg -t output.configure`. The submitted mode index, Wayland head snapshot and `output.query` agree, including refresh in mHz. The other head is unchanged.
- Send the [documented impossible mode](ipc.md#L556) `999×999@0` with a valid position change. The caller exits nonzero, its error precedes the IPC barrier, and neither the position nor a revert timer changes. Repeat with a forced hard submission failure.

### 3. Undo a whole mirror group, not just the named head — Artery

[Disabling the source](../apps/artery/apply/output.blood#L556) promotes a sink
and reparents its siblings, but [the preview snapshot](../apps/artery/state/outputs.blood#L1046)
is keyed to one output. A rollback must also undo those indirect changes.

**Accept when:**

- Start with B and C mirroring A. Disable A, observe B promoted and C following B, then revert. Repeat by letting the timer expire. Both paths restore A as the sole active desktop, B and C following A, and the original scanout targets without further input.
- Two edits before expiry revert to the pre-preview state. Confirming keeps the promoted layout past expiry. Unplugging A during preview never resurrects it or leaves a dangling source. Extend [mirror scanout](../apps/artery/tests/mirror_scanout_tests.blood) and [timed revert](../tests/output-revert.test.sh).

### 4. Report monitor power only after the driver accepts it — Artery + bundled Vein

[Vein sends the mode event](../pkg/vein/handlers/output_mgmt.blood#L2049)
when it queues the request. [Artery sets the power flag](../apps/artery/runtime.blood#L8092)
even when the DRM power call returns an error. A failed off request can leave a lit
monitor that the compositor has stopped repainting.

**Accept when:**

- Start once with the monitor on and once with it off. Force the driver to reject each requested transition. Each [Wayland power control](../protocols/wlr-output-power-management-unstable-v1.xml#L85) gets one `failed` and no false `mode` change. An IPC request reports failure to its caller. The prior power state and active framebuffer survive.
- Retry with a fresh control and a successful driver response. Only the addressed monitor changes; it repaints on wake. A locked session shows only lock content on its first frame.

### 5. Reject incomplete monitor configurations — standalone Vein

[The protocol](https://github.com/codebam/vein/blob/a50dbdc726f53786a0515c1253a210c1bc3a7c50/protocols/wlr-output-management-unstable-v1.xml#L428)
requires a decision for every head. [Standalone dispatch](https://github.com/codebam/vein/blob/a50dbdc726f53786a0515c1253a210c1bc3a7c50/pkg/vein/handlers/output_mgmt.blood#L612)
checks the serial but not omissions. [Artery's copy](../pkg/vein/handlers/output_mgmt.blood#L1736)
already checks them. Close this difference without replacing either tree.

**Accept when:**

- With two advertised heads, omit B in separate `test` and `apply` requests. Both produce the protocol error `unconfigured_head`, never success, with unchanged layout and serial. A second manager's head objects are not counted.
- Explicitly enable A and disable B. Testing leaves state untouched; applying advances the serial once. A stale serial still yields `cancelled`. Assert the events in [Vein's output tests](https://github.com/codebam/vein/blob/a50dbdc726f53786a0515c1253a210c1bc3a7c50/pkg/vein/vein_proto_output_mgmt_tests.blood).

### 6. Keep Wayland clients from splitting a mirror pair — Artery

[IPC freezes attached geometry](../apps/artery/apply/output.blood#L441), but
[Wayland batch validation](../apps/artery/runtime_drm_ext.blood#L1990) checks
individual heads, duplicates and the enabled count, not the resulting mirror graph.

**Accept when:**

- In the [two-head wire harness](../tests/output-management.test.sh), change only the sink's scale or transform. Both `test` and `apply` return one `failed`, no new serial or layout, and no partial source change.
- A valid position-only request succeeds and preserves the mirror. Disabling the source follows the same promotion rule as IPC, leaving exactly one logical desktop and no dangling link.

### 7. Save only confirmed display choices — Artery

[The save contract](ipc.md#L632) describes per-monitor overrides. Neither the
[settings writer](../apps/artery/apply/config.blood#L783) nor the [overlay type](../apps/artery/config/settings.blood#L6)
carries an `outputs` block. Save explicit choices, not whatever happened to be plugged in.

**Accept when:**

- Configure and confirm B's mode, position, transform and scale, run `config.save`, then restart with the same private config. B restores those choices on boot and replug; untouched A still inherits a changed wildcard profile.
- Save during a second, unconfirmed preview, then let it expire and restart. The previous confirmed values survive. Neither a rejected request nor a transient power-off becomes a startup setting.

### 8. Remove phantom input zones on mirror attach — Artery

[A mirror has an empty logical rectangle](../apps/artery/state/outputs.blood#L552).
[InputCapture](../apps/artery/runtime_dbus.blood#L1333) substitutes physical
width and height for zero dimensions, recreating an area the pointer cannot visit.

**Accept when:**

- Exercise independent → mirrored → detached outputs with fractional scale and a negative origin. The portal returns two, one, then two logical zones with exact bounds; repeating an unchanged layout does not advance `zone_set`.
- Attach while capture is active. Held input is released once, `Deactivated` precedes `ZonesChanged`, and a barrier submitted with the old zone set is refused. Verify timeout-driven detach without sending a query to trigger resync.

### 9. Preserve adaptive refresh when a client only moves a display — bundled Vein + Artery

[Vein seeds adaptive sync from a boolean](../pkg/vein/handlers/output_mgmt.blood#L491)
and [queues the pending values](../pkg/vein/handlers/output_mgmt.blood#L1775).
[Artery maps a supplied boolean to always or off](../apps/artery/runtime_drm_ext.blood#L2166).
Omission must remain distinct from an explicit override.

**Accept when:**

- Start with `game-or-video` on A and `fullscreen` on B. Move A through a Wayland request without setting adaptive sync on either head. Both policies survive readback. An ordinary fullscreen window triggers VRR only on B; a fullscreen game triggers it on either display. Exiting fullscreen turns it off.
- An explicit supported on/off request overrides only its target. A refused request leaves both policies and the recorded driver calls unchanged.

### 10. Keep night light on the requested monitor — Artery

[The handler stores a per-head temperature](../apps/artery/apply/output.blood#L280)
but [the hardware loop computes one set of gains](../apps/artery/runtime.blood#L8244)
before iterating over displays. Check the color tables sent to the driver, not just the setting.

**Accept when:**

- Set A to 4000 K via `output.gamma` while B stays at 6500 K. Sample the submitted lookup tables: A warms, B remains neutral. Change B via `night_light` before the next hardware tick; neither request overwrites the other.
- Omit the name to update both. A subsequent named reset affects only that head, survives sleep/wake, and preserves any client color table and idle dimming. An unknown name changes neither table.

## Landing order and proof

Rank reflects consequence, not a ten-step dependency chain. Start **1, 2 and 5**
in parallel. Land **2 → 3 → 7** so persistence cannot make a bad preview permanent.
Follow **1** with **8** in the portal code. Serialize **4, 6 and 9** where they
share output dispatch and rebase **10** after **4** in the hardware loop.

Use a private session and synthetic displays. For each slice, capture the failing
case first, then the passing case and its control. Use focused Blood filters
(e.g. `nix develop --command env BLOOD_NO_VERDICT_CACHE=1 blood test -k 'screencast monitor source'`)
and the linked wire tests. Record simulated submissions separately from physical
display results. Before calling the wave hardware-verified, repeat preview,
rollback, mirror sharing and locked wake on a real two-monitor desk. No new
settings panel, cross-GPU mirroring or wholesale Vein sync in this wave.
