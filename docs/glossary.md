# Glossary

Terms a newcomer meets across Artery's compositor and IPC docs, collected in
one place. Definitions are drawn from
[`docs/ipc.md`](ipc.md), [`docs/shell-backends.md`](shell-backends.md),
[`docs/configuration.md`](configuration.md) and the [README](../README.md).

- **Blood** — the systems language Artery and Vein are written in (toolchain
  `0.0.21`): no Rust and no Cargo; packages are declared by `package.blood`
  files and assembled by a single `workspace.blood` manifest, with thin C11 ABI
  shims where system libraries are needed.
- **Vein** — the native Blood Wayland compositor library in `pkg/vein/`:
  Wayland protocol state (`wl/`, `handlers/`), the desktop `Space` scene graph
  (`desktop/`), DRM/GBM/Vulkan/GLES backends, DMA-BUF, seat/input and XWayland,
  behind `vein_*` C shims.
- **artery_ipc** — the pure-Blood package `pkg/artery_ipc/` that defines the
  JSONL protocol between compositor and shell: message schema, request
  parsing, event serialization and the injected JavaScript bridge shim
  (MIT-licensed).
- **artery_shell_bridge** — the shared out-of-process shell infrastructure in
  `pkg/artery_shell_bridge/`: CLI/env option parsing, UNIX socket framing, a
  bounded pre-load event queue, CDP load/frame/document guards and startup
  helpers, used by the Chromium, WebKitGTK, CEF and Servoshell shell backends.
- **Space** — `vein.desktop.Space` (`pkg/vein/desktop/space.blood:10-16`), the
  scene graph that holds the outputs, client windows, layer maps and popups;
  the shell element renders below every space element.
- **output** — a monitor, announced to the shell with a name, make, model, serial,
  geometry and modes; `output.configure` sets its mode, scale and rotation or
  turns it off. The headless backend can plug and unplug virtual outputs.
- **view** — a client window, identified by an id: the shell learns of it in
  `view.added` and places it with `view.layout` (x, y, width, height, clip, frame).
- **shell** — the web page that is the desktop — wallpaper, dock, window frames,
  titlebars — composited zero-copy below the client windows in the `Space`.
- **layout** — where windows go, which is JavaScript's job: the shell draws a
  frame with a hole and sends the measured rect over IPC; no compositor policy.
- **workspace** — the shell's alone: it decides what a workspace is and which one
  shows. Workspaces 1–9 exist initially; `workspace.list`/`workspace.request`
  relay `ext-workspace-v1`.
- **WPEPlatform** — the WPE WebKit built with `-DENABLE_WPE_PLATFORM=ON`: no
  `libwpe`/`libwpe-fdo`; `WPEDisplay` advertises the DRM device, and
  `WPEView::render_buffer` delivers each frame as a `WPEBufferDMABuf`.
- **IPC** — the JSON protocol between shell and compositor (defined in
  `pkg/artery_ipc`): the page's script handler or an external UNIX socket of
  newline-delimited JSON, one dispatch table, byte-compatible with the C
  protocol.
- **vblank** — the display's frame cadence: the compositor acknowledges a frame
  from the output's frame handler, pinning the shell's paint rate to real vblank
  rather than a free-running timer.
- **headless backend** — no GPU, no display: a virtual output and a timer for
  vblank, rendering via surfaceless EGL with no DMA-BUF and no `linux-dmabuf`
  (so the shell is blank); it makes IPC and window lifecycle testable in CI.
- **XWayland** — the path for X11 clients; the `xwayland-keyboard-grab` global is
  advertised only to Xwayland, so it does not appear in `wayland-info`.
- **DMA-BUF (DMABUF)** — the zero-copy buffer the shell engine renders into, so
  no pixel goes to the CPU; its fds, offsets, strides and modifier map onto
  Vein's `Dmabuf` (`pkg/vein/dmabuf/dmabuf.blood:35`) and its `Plane` entries,
  and the shell element takes a buffer, not a surface.
- **external session lock** — a locker client driving the Wayland
  `ext_session_lock_v1` protocol; `SessionLockState.is_external_locked()`
  (`s.locked && !s.builtin_locked`) reports that the session is locked by that
  external client, which draws its own lock surfaces.
- **built-in session lock** — Artery's own idle/lockscreen flow where the web
  shell draws the lock screen; `ArteryRuntime.is_builtin_locked()` reports
  `lock_power.locked && lock_power.lock_owned_by_shell` while no external lock
  is active. The two are distinct and are never conflated with raw
  `session_lock.locked`.
