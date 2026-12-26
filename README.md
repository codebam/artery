# Artery

**Artery** is a zero-Rust Linux Wayland compositor written in [Blood](https://github.com/anomalyco/blood) on top of [**Vein**](https://github.com/codebam/vein), a native Blood Wayland compositor library.

Its entire desktop shell — wallpaper (including live HTML/JS/WebGL extensions), status bar, app launcher, lockscreen, notifications, and window layout engine — is rendered out-of-process by a web engine and composited natively alongside Wayland and XWayland applications.

---

## Highlights

- **Zero-Rust Blood + Vein architecture**: Compositor policy, Wayland protocol state, IPC, layout, portals, and shell bridges are written in Blood (`pkg/` and `apps/`), backed by thin C ABI shims for `libwayland-server`, DRM/GBM, Vulkan 1.3, GLES3/EGL, `libinput`, `libseat`, `xkbcommon`, `libxcb`, D-Bus, and PipeWire.
- **Primary Vulkan 1.3 DRM/KMS scanout**: Zero-copy linear GBM BO scanout (`VK_EXT_external_memory_dma_buf` + `VK_EXT_image_drm_format_modifier`), native `B8G8R8A8_UNORM` rendering, hardware cursor planes (`drmModeSetCursor2`), VRR, HDR10/BT.2020 metadata, 3D LUT / gamma control, and seamless fallback (`Vulkan 1.3 -> EGL/GBM/GLES3 -> dumb-buffer`).
- **Full Wayland + XWayland desktop**:
  - Core & modern protocols: `wl_compositor` v6, `wl_subcompositor`, `wl_shm`, `wl_seat` v10, `xdg_wm_base` v7, `zwlr_layer_shell_v1` v5, `zwp_linux_dmabuf_v1` v6 (with feedback tranches), `wp_linux_drm_syncobj_v1`, `wp_fractional_scale_v1`, `wp_viewporter`, `wp_single_pixel_buffer_v1`, `wp_presentation`, `wp_color_manager_v1`, `ext_session_lock_v1`, `zwlr_screencopy_v1`, `ext_image_copy_capture_v1`, `zwlr_output_management_v1`, `zwlr_output_power_v1`, `zwlr_gamma_control_v1`, `wp_drm_lease_v1`.
  - Gaming & input: `zwp_pointer_constraints_v1` (lock & confinement), `zwp_relative_pointer_v1`, `wp_pointer_warp_v1`, `zwp_pointer_gestures_v1`, touch, tablet v2, drag-and-drop, IME (`text-input-v3` / `input-method-v2`), and full `XWayland` + `X11Wm` (multi-monitor `xdg-output`, popups/override-redirect menus, fullscreen, and bidirectional clipboard/selection bridging).
- **Built-in XDG Desktop Portal & PipeWire ScreenCast**:
  - `org.freedesktop.impl.portal.ScreenCast` with interactive monitor & window chooser, cross-process PipeWire `SPA_DATA_MemFd` frames, private-window redaction, and persistent `VK_MEMORY_PROPERTY_HOST_CACHED_BIT` zero-swizzle single-target readback for lag-free screen sharing.
  - `Screenshot`, `Settings`, `Inhibit`, `GlobalShortcuts`, and fail-closed `RemoteDesktop`.
- **Web-engine shell backends**: `chromium` (default), `webkitgtk`, `cef`, `wpe`, and `servoshell` — supporting tiling, scrolling, canvas, solar, and matrix layouts, live wallpaper extensions, and custom status widgets.

---

## Quick Start

### Try Nested (Inside an Existing Wayland/X11 Session)

```sh
nix run github:codebam/artery -- --nested
```

### Run on Bare Metal (From a TTY)

```sh
nix run github:codebam/artery
```

### Boot a Stateless QEMU VM (Real DRM/KMS)

```sh
nix run github:codebam/artery#vm
```

Press `Ctrl+Alt+G` in QEMU to release the keyboard/pointer grab.

---

## NixOS Installation

Add `artery` to your `flake.nix` inputs:

```nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    artery = {
      url = "github:codebam/artery";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };
}
```

Import the NixOS module and enable `programs.artery`:

```nix
{ pkgs, inputs, ... }:
{
  imports = [ inputs.artery.nixosModules.default ];

  programs.artery = {
    enable = true;

    # Optional: manage ~/.config/artery/config.json yourself (e.g. via Home Manager; falls back to ~/.config/viewport/config.json)
    userConfig = true;

    # Optional: pick shell backend ("chromium" | "webkitgtk" | "cef" | "wpe" | "servoshell")
    shellBackend = "chromium";

    # Optional: override the Chromium/Chrome binary used by the chromium shell backend
    chromiumBinary = "${pkgs.google-chrome}/bin/google-chrome-stable";
  };
}
```

Enabling `programs.artery` automatically configures:
- The `artery` package (plus `viewport` and `viewport-mcp` compatibility symlinks, and backend-specific `viewport-shell-gtk`, `viewport-shell-cef`, `viewport-shell-chromium`, `viewport-shell-servoshell` symlinks where applicable) and Wayland display-manager session (`artery.desktop`)
- `services.seatd`, `security.polkit`, `hardware.graphics`, and PAM lockscreen services
- `xdg-desktop-portal` routing (`programs.artery.portals.enable`) so WebRTC/PipeWire screen sharing, screenshots, and settings portals work out of the box
- `viewport-session.target` systemd user target

### Available Flake Packages

| Output | Description |
| --- | --- |
| `.#default` / `.#chromium` | Artery wrapped with the Chromium/Chrome CDP shell backend |
| `.#webkitgtk` | Artery wrapped with the GTK4 / WebKitGTK 6.0 shell backend |
| `.#cef` | Artery wrapped with the Chromium Embedded Framework shell backend |
| `.#wpe` | Artery wrapped with the WPE WebKit shell backend |
| `.#servoshell` | Artery wrapped with the Servo shell backend |
| `.#artery` | Raw unwrapped Blood binaries (`artery`, `artery-shell-*`, `artery-test-helpers`) |
| `.#vm` | Stateless QEMU test VM booting Artery on `virtio-vga-gl` |
| `.#vdi` | Bootable VirtualBox VDI image |

---

## Configuration & CLI

Artery reads `~/.config/artery/config.json` (or `$XDG_CONFIG_HOME/artery/config.json`) by default, falling back to `~/.config/viewport/config.json` when the Artery file does not yet exist (compatible with Viewport configs and Home Manager modules), or an explicit file passed via `--config PATH`. See [data/config.example.json](data/config.example.json) and [docs/configuration.md](docs/configuration.md) for all options.

### Common CLI Flags

| Flag | Description |
| --- | --- |
| `--drm` | Run directly on DRM/KMS from a TTY (auto-selected on TTY) |
| `--nested` | Run nested inside an existing Wayland/X11 session |
| `--headless` | Headless mode for automated tests (`--width`, `--height`) |
| `--config PATH` | Load a specific JSON configuration file |
| `--renderer vulkan\|gles` | Force Vulkan or GLES3 renderer |
| `--shell-backend NAME` | Select shell backend (`chromium`, `gtk`, `cef`, `wpe`, `servoshell`, `none`) |
| `--layout NAME` | Starting layout (`tiling`, `scrolling`, `canvas`, `solar`, `matrix`, or extension) |
| `--wallpaper PATH` | Wallpaper image/video path (`--wallpaper-mode fill\|fit\|stretch\|center\|tile`) |
| `--url URL` | Load a custom web URL as the shell (`--url-span` to span all monitors) |
| `--debug` / `--trace` | Increase compositor logging verbosity |

### IPC CLI

Send live commands to a running compositor over its control socket:

```sh
artery msg -t shell.command --command layout.model --args scrolling
artery msg -t output.query
```

See [docs/ipc.md](docs/ipc.md) for the full JSONL IPC schema.

### Default Keybindings

| Chord | Action |
| --- | --- |
| `Mod4` (hold) | Reveal auto-hide status bar |
| `Mod4+Return` | Launch terminal |
| `Mod4+d` | Open application launcher |
| `Mod4+Shift+q` | Close focused window |
| `Mod4+f` | Toggle fullscreen |
| `Mod4+Shift+Space` | Toggle floating |
| `Mod4+Left` / `Mod4+Right` | Focus window left / right |
| `Mod4+r` | Cycle scrolling column width (scrolling layout only) |
| `Mod4+1..9` / `Mod4+Shift+1..9` | Switch workspace / move window to workspace |
| `Mod4+Shift+e` | Exit compositor |
| `Ctrl+Alt+F1..F12` | Switch virtual terminal (DRM/KMS) |

---

## Repository Layout

```text
.
├── workspace.blood              # Blood workspace manifest (toolchain 0.0.21)
├── flake.nix                    # Pure sandboxed Nix build, devShells, NixOS modules, VM/VDI
├── pkg/
│   ├── vein/                    # Vein Wayland compositor library (Wayland, DRM/KMS, Vulkan, GLES, XWayland, input)
│   ├── artery_ipc/              # Compositor <-> shell JSONL IPC protocol & schema
│   ├── artery_dbus/             # Shared libdbus-1 C shim, typed Blood wrapper & session-bus policy
│   ├── artery_web/              # Web shell asset server & extension loader
│   └── artery_shell_bridge/     # Shared shell process supervision & IPC bridge
├── apps/
│   ├── artery/                  # Main compositor binary (runtime, state, portals, PipeWire, XWayland, lock/clip)
│   ├── artery_mcp/              # Standalone MCP stdio JSON-RPC server (artery-mcp)
│   ├── artery_shell_chromium/   # Chromium / Chrome CDP shell backend
│   ├── artery_shell_gtk/        # GTK4 / WebKitGTK 6.0 shell backend
│   ├── artery_shell_cef/        # CEF shell backend
│   ├── artery_shell_servoshell/ # Servo shell backend
│   └── artery_test_helpers/     # Portal / tray / MPRIS / inhibit test helpers
├── data/                        # Bundled web shell, portal definitions, systemd target, example config
├── protocols/                   # Wayland protocol XML specifications
├── docs/                        # Configuration, IPC, protocol, and extension docs
├── nix/                         # QEMU VM & VDI NixOS definitions
└── tests/                       # Unit, protocol, shell, and integration tests
```

See [ROADMAP.md](ROADMAP.md) for detailed feature parity and milestone tracking.

---

## Development & Testing

Enter the Nix development shell (includes Blood toolchain wrapper, Clang/LLD, Wayland/DRM/Vulkan/PipeWire/D-Bus/XCB headers, and test utilities):

```sh
nix develop
```

Run type-checking, unit tests, and the full pure-sandbox Nix build:

```sh
blood check --all-errors
blood test
nix build --no-link
```

To run the reference web shell tests:

```sh
npm test
```

---

## Related Projects

- [**Vein**](https://github.com/codebam/vein) — Standalone Blood Wayland compositor library
- [**Viewport**](https://github.com/codebam/viewport) — Original Rust/Smithay compositor from which Artery evolved

## License

Licensed under **GPL-3.0-or-later** (see [LICENSE.GPL-3.0](LICENSE.GPL-3.0)) with MIT-licensed shell/protocol components (see [LICENSE](LICENSE)).
