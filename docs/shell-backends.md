# Shell backends

## On this page

- [Why there is a choice at all](#why-there-is-a-choice-at-all)
- [wpe — the engine in this process](#wpe--the-engine-in-this-process)
- [webkitgtk — the engine in a process of its own](#webkitgtk--the-engine-in-a-process-of-its-own)
- [chromium — the engine in a browser, driven](#chromium--the-engine-in-a-browser-driven)
- [servoshell — the engine driven](#servoshell--the-engine-driven)
- [cef — the engine embedded](#cef--the-engine-embedded)
- [The accessibility tree](#the-accessibility-tree)
- [Building and installing](#building-and-installing)
- [Shell environment variables](#shell-environment-variables)
- [Running the shell by hand](#running-the-shell-by-hand)

The shell is a web page. Which engine renders it is a choice, and this is what
the choices are.

```
--shell-backend=servoshell  Servo, driven as a child process       implemented
--shell-backend=cef         Chromium embedded through CEF          implemented
--shell-backend=gtk         WebKitGTK, in a process of its own     implemented
--shell-backend=chromium    Chromium, driven as a child process    implemented, default
--shell-backend=wpe         WPE WebKit, inside the compositor      implemented
--shell-backend=none        no shell at all                        for tests/headless
```

`chromium` is what the NixOS module installs and what `nix run` on this flake
gives: it builds no engine and links none — the engine is nixpkgs' `chromium`
itself, so it tracks every security update nixpkgs ships, where `cef` embeds a
prebuilt blob that moves only with `cef-binary`. It paints at 0.261% of a core
per frame against `cef`'s 0.230 and `webkitgtk`'s 0.240, at the same rate;
`cef` stays the cheapest per painted frame and a name to ask for, its CEF
distribution pinned to `cef-binary`'s line.

`servoshell` builds no engine either, and is the lightest desktop of the five
that have been measured: 8.5% of a core under load against 9.9 to 11.5, 357 MB
against 449 to 639, four processes against nine to twelve. It is also the
slowest to paint by some way — 14 frames a second under that load against 43 to
48, or 0.607% of a core per frame the shell actually painted against 0.230 to
0.261 — so it is a name to ask for rather than the landing place. `webkitgtk`
is the one for a machine short of memory rather than CPU: `cef` is about 145 MB
heavier.

`cef` and `chromium` are the same engine twice, and that is the pattern rather
than an accident: `cef` links Blink where `chromium` drives it. Linking costs a
build and buys an engine API; driving costs a process and buys a build that
takes seconds. `servoshell` is the driven Servo; there is no embedded `servo`
backend in this workspace — it is **not** in `workspace.blood`, and the Servo
choice is `servoshell`.

There is one default, `chromium`: `flake.nix` sets `packages.default =
chromium`, so `nix build`, `nix run` and the NixOS module land on it unless a
backend is named. There is no build-time feature switch any more — every shell
app is a member of `workspace.blood`. The flake wrapper pins
`VIEWPORT_SHELL_BACKEND` on `artery`, and the compositor launches the
`artery-shell-<name>` program beside itself for the out-of-process backends;
`wpe` runs in-process and `none` spawns no shell.

The name can also come from `--shell-backend NAME` on the command line,
`VIEWPORT_SHELL_BACKEND`, or `shell_backend` in the config file, in that order
of precedence (`apps/artery/main.blood`). With none of them the struct default
is `gtk`, and `--no-shell` selects `none`; a name that does not match a slot is
not fatal and falls back to the default rather than refusing to start. This is
the setting that decides whether there is a desktop, and a compositor that
refuses to start over one line in a config file leaves nothing to log in to and
fix it with.

## Why there is a choice at all

WPE WebKit is the only engine that hands an embedder a DMA-BUF per frame
without being argued with, which is why it is what this project started on. It
is also packaged by nobody. `flake.nix` builds it from the upstream tarball
(`wpewebkit`) against nixpkgs' `webkitgtk` dependency closure — about four
hours, and no binary cache has it.

WebKitGTK is the same WebKit, one port apart, and nixpkgs ships it prebuilt.

## wpe — the engine in this process

`pkg/artery_web/` (`pkg/artery_web/web.blood`, `pkg/artery_web/c/artery_wpe_shim.c`),
`apps/artery/state/shell_lifecycle.blood`. The C shim subclasses
`WPEDisplay`/`WPEView`/`WPEToplevel` directly when compiled with
`-DARTERY_HAS_WPE`, and otherwise probes `libWPEPlatform-2.0.so.1` and
`libWPEWebKit-2.0.so.1` through `dlopen` so the workspace builds and runs its
tests in seconds without a WPE WebKit build. `wpe` is the in-process slot
(`ShellBackendKind.Wpe` and `WpeEngineHook` in
`apps/artery/state/shell_lifecycle.blood`); there is no `artery-shell-wpe`
program.

WebKit runs on a thread of its own with a `GMainContext` of its own. Frames
arrive as `WPEBufferDMABuf` and become the shell element; input is translated
into engine calls; the page is spoken to by evaluating JavaScript in it.

This is the backend with the fewest moving parts at run time and the most at
build time. The shell cannot crash independently of the compositor, because it
is not independent of the compositor.

## webkitgtk — the engine in a process of its own

`pkg/artery_shell_bridge/` (shared option parsing, IPC framing, event queue),
`apps/artery_shell_gtk/` (`apps/artery_shell_gtk/main.blood`,
`apps/artery_shell_gtk/c/artery_gtk_shim.c`). It is a `workspace.blood` member
and always compiled; needs no feature flag, because the compositor side of it
is Wayland and nothing else. The CLI slot is `gtk`; the flake package and NixOS
module spell it `webkitgtk`.

The compositor makes a socket pair, inserts one end as a Wayland client marked
as the shell, and starts `artery-shell-gtk` (with `viewport-shell-gtk` as a
compatibility symlink in the flake packages) on the other. Everything after
that is ordinary:

| | wpe | webkitgtk | chromium | cef | servoshell |
| --- | --- | --- | --- | --- | --- |
| pixels | `WPEBufferDMABuf` per frame | a client attaches a buffer | a client attaches a buffer | a client attaches a buffer | a client attaches a buffer |
| input | translated into engine calls | `wl_pointer` / `wl_keyboard` | `wl_pointer` / `wl_keyboard` | `wl_pointer` / `wl_keyboard` | `wl_pointer` / `wl_keyboard` |
| pacing | acknowledge a frame to release the next | `wl_surface::frame` | `wl_surface::frame` | `wl_surface::frame` | `wl_surface::frame` |
| bridge | `messageHandlers` in-process | `messageHandlers`, engine API | DevTools over a pipe | DevTools through the library | `fetch` at a loopback server |
| engine | built here, hours | prebuilt, linked | prebuilt, not linked | prebuilt, linked | prebuilt, not linked |
| a crash | takes the session | takes the shell | takes the shell | takes the shell | takes the shell |

The page needs no edit for either: WebKitGTK has the same user-content API WPE
does, so `window.webkit.messageHandlers.viewport` is real rather than shimmed,
and inbound events are the same `CustomEvent` built by `pkg/artery_ipc/js.blood`
(`artery_ipc`).

**Identity is the connection, not the `app_id`.** A client that named itself
`dev.viewport.shell` would otherwise be able to take the desktop's place —
drawn under every window, handed every click that misses one. The shell's
connection was made by the compositor and handed to a process it spawned, and
nothing that connected the ordinary way can claim it.

**Placement.** The shell is one page across the whole output layout, so its
toplevel is configured to the layout's size and its buffer is drawn through the
existing shell element rather than being mapped into the `Space` as a window.
That is also what keeps `shell.overlay` — the parts of the shell drawn back on
top of the windows — working unchanged.

**It must paint into a DMA-BUF.** The shell element takes a buffer, not a
surface. A shell painting into shared memory is reported once, loudly, and
nothing is drawn; that is what a machine whose GTK stack cannot reach a render
node looks like. The headless backend advertises no `linux-dmabuf` at all, so
the shell is expected to be blank there — it is still useful for testing that
the process starts, is adopted and talks.

**Recovery.** WebKit's web process can die without taking the shell process
with it: the gtk shim reloads the page. After three crashes
(`ARTERY_GTK_CRASH_LIMIT = 3` in
`apps/artery_shell_gtk/c/artery_gtk_shim.c`) it stops reloading and the shell
exits with status **87** (`RETRY_WITHOUT_DMABUF` in
`apps/artery_shell_gtk/main.blood`, `EXIT_RETRY_WITHOUT_DMABUF` in
`apps/artery/state/shell_lifecycle.blood`), asking to be started again with
`WEBKIT_DISABLE_DMABUF_RENDERER=1`. That puts the gtk shell in its degraded
mode: WebKit then transfers the page through shared memory internally, one copy
more; the window's own buffer is still a DMA-BUF, so the handoff to the
compositor is zero-copy either way. This is not hypothetical — it is what
WebKit's web process does today against the nested backend.

On the compositor side, `apps/artery/state/shell_lifecycle.blood` reads the
child's exit status: 87 sets `disable_dmabuf` and schedules an immediate
restart (`next_restart_ms = now_ms`) without spending a backoff attempt.

If the shell process itself exits — or after any other non-special status —
the compositor restarts it with exponential backoff. The exact constants live
in `apps/artery/state/shell_lifecycle.blood`:

- `RESTART_LIMIT = 5`
- `RESTART_WINDOW_MS = 60_000`
- `RESTART_BACKOFF_BASE_MS = 1_000`
- `RESTART_SLOW_MS = 30_000`

The first restart is immediate (`attempt 1`, delay 0). Attempts two, three and
four wait 1s, 2s and 4s (`RESTART_BACKOFF_BASE_MS * 2^(attempt - 2)`), and from
attempt five — `RESTART_LIMIT` — the wait is `RESTART_SLOW_MS`, 30 seconds. A
process that has been healthy for `RESTART_WINDOW_MS` (a minute since the last
crash) resets the counter, and the next crash starts over from an immediate
restart.

It is never given up on. Backing off is the point: the fault that this policy
was written for was a GPU that had run out of memory, where every client on
that GPU was dying at once and each restart asked it for another full-screen
buffer. Restarting harder makes that worse, and stopping altogether leaves the
desktop blank for the rest of the session even after the cause — a game, a
capture, a model loaded on the same card — has gone away. So the shell keeps
knocking, slowly. A page that genuinely cannot load costs a blank desktop and
one line in the log every thirty seconds.

There is one exit that is believed instead of answered. In degraded mode
(`WEBKIT_DISABLE_DMABUF_RENDERER=1`) the gtk shell reloads slowly — 1s, 2s,
4s, 8s, 16s — and counts its tries; after five slow reloads
(`ARTERY_GTK_DEGRADED_RELOAD_LIMIT = 5`) it exits with status **88**
(`DEGRADED_EXHAUSTED` in `apps/artery_shell_gtk/main.blood`,
`EXIT_DEGRADED_EXHAUSTED` in `apps/artery/state/shell_lifecycle.blood`). The
compositor takes that at its word: it marks the shell slot `exhausted`, clears
`next_restart_ms`, and `tick_supervisor` stops scheduling restarts, leaving
that page down. Starting it again would put the same page back on the same GPU
and rebuild, at whatever pace, the storm the cap exists to stop. The rest of
the session keeps running, and the page comes back only with a session restart.

## chromium — the engine in a browser, driven

`pkg/artery_shell_bridge/` (`cdp.blood` holds the engine-neutral DevTools
session state machine), `apps/artery_shell_chromium/`
(`apps/artery_shell_chromium/main.blood`, `apps/artery_shell_chromium/c/fd_setup.c`).
The compositor starts `artery-shell-chromium` (with `viewport-shell-chromium`
as a compatibility symlink), which starts a browser and drives it. Nothing
links an engine: this app builds in seconds on a machine with no browser
installed, and the engine is whatever `chromium` the package names —
`VIEWPORT_CHROMIUM_BIN` overrides it. Any Chromium-family browser answers: the
backend speaks the DevTools protocol to whatever it starts, and Google Chrome
is the same Blink with the same protocol. On NixOS,
`programs.artery.chromiumBinary = "${pkgs.google-chrome}/bin/google-chrome-stable";`
names it for the installed session; the package itself takes the same path as
`.override { chromiumBin = …; }`.

The window is a Wayland client exactly as the WebKitGTK one is, on the
connection the compositor handed over, so placement, input, pacing and the
buffer are all the same code.

**The bridge is the DevTools protocol**, over `--remote-debugging-pipe` rather
than a port: a debugging *port* is a socket anything local can connect to, and
what it can do there is drive the desktop. `Runtime.addBinding` puts
`__viewport_send` in the page, `artery_ipc.BRIDGE_SHIM` (from
`pkg/artery_ipc/js.blood`) wraps it in the
`window.webkit.messageHandlers.viewport` name the shell was written against,
and `Runtime.evaluate` delivers the same `CustomEvent` inbound. Chromium
announces several targets and answers an attach slower than it announces the
next one, so the shell attaches once and ignores the rest — without that, the
bridge is installed three times and every message arrives in triplicate.

**It runs the GPU in the browser process.** With a GPU process of its own,
Chromium segfaults on this compositor — `exit_code=139`, three times over —
and falls back to software rendering, which means shared-memory buffers, which
the shell element cannot draw. `--in-process-gpu` produces a DMA-BUF on the
first frame. `VIEWPORT_CHROMIUM_GPU_PROCESS=1` restores the separate process
for a machine where this is not true, and is worth knowing about when
comparing this backend's numbers against the other two.

`VIEWPORT_CHROMIUM_ARGS` adds arguments to the browser's command line.

**A browser that goes away is started again**, because the pipe is the only
thing between the shell and its page: the shell waits 250ms, then 500ms, a
second, two seconds (`RECONNECT_LIMIT = 4`, `RECONNECT_BACKOFF_MS = 250`,
`RECONNECT_CAP_MS = 8000` in `apps/artery_shell_chromium/main.blood`), and
starts the browser again after each, holding the compositor's events in the
pre-load queue rather than dropping them. The page target is announced again
(`Target.setDiscoverTargets`), the bridge is installed into the new document,
and its load event replays the queue. What it cannot do is take over the
compositor connection the shell process was given — that is one socketpair,
inserted as the shell's client when the process was started — so a browser
that keeps dying, or one that has not shown a page within fifteen seconds
(`RECONNECT_SETTLE_MS` / `ATTACH_SETTLE_MS = 15000`), ends the recovery: the
shell logs what happened and exits non-zero, and the compositor starts a new
process on a new connection through its ordinary restart backoff. Never with
status 88: that means "leave this page down", and a browser that can be
restarted as a new process has not earned it.

## servoshell — the engine driven

`pkg/artery_shell_bridge/`, `apps/artery_shell_servoshell/`
(`apps/artery_shell_servoshell/main.blood`,
`apps/artery_shell_servoshell/c/servoshell_proc.c`). An embedded `servo`
backend is **not** in `workspace.blood` — the workspace members are `pkg/vein`,
`artery_ipc`, `artery_dbus`, `artery_web`, `artery_shell_bridge`,
`apps/artery_shell_{chromium,gtk,cef,servoshell}`, `artery_test_helpers`,
`artery_mcp` and `artery` — so `servoshell` is the Servo choice: nixpkgs' `servo`
package installs a browser called `servoshell`, and a browser can be started as
a child process. This app links nothing, builds in seconds and is a
`workspace.blood` member. `VIEWPORT_SERVOSHELL_BIN` names the browser
(default `servoshell`); `VIEWPORT_SERVOSHELL_ARGS` adds to its command line.

**The bridge is a loopback HTTP server in the shell process**, reached by a
script `servoshell --userscripts` injects into the page. Servo's two drivable
surfaces were both rejected for this, and the reasons are worth keeping:

- Its **devtools server** speaks the Firefox remote debugging protocol, whose
  actor layout is Servo's own partial implementation and moves between
  releases. A backend written against it breaks when the installed browser
  changes.
- Its **WebDriver server** is the best-tested surface it has — it is what runs
  WPT — but a WebDriver session executes one command at a time, so a long poll
  for outbound messages is a session that cannot deliver inbound ones.

Both are TCP ports anyway, so neither buys the isolation that made
`--remote-debugging-pipe` worth insisting on for Chromium. The injected script
gets the same two directions with no protocol to drift: `fetch` to `POST /send`
outbound, a long poll of `GET /events` inbound dispatching the usual
`CustomEvent`, and `pkg/artery_ipc/js.blood`'s `BRIDGE_SHIM`
(`artery_ipc.bridge_script`) over the top.

**Servo has no CSS grid, and the shell used to need one.** This is about the
page rather than about the backend: `display: grid` is dropped outright —
`Unsupported property declaration: 'display: grid'` in the log — and the box
falls back to `block`. The overview became a single column of thumbnails
running off the bottom of the screen and the empty state a mark in the
top-left corner. Both are flexbox now (`data/shell/shell.css`), which changes
nothing for the other four engines: the thumbnails were already sized in
pixels by `renderOverview`, so a wrapping flex row puts them where the grid
tracks did. `tests/shell.test.js` fails if a grid comes back.

Three further declarations are dropped and left in the sheet, because they cost
nothing where they are not understood and are what the other engines want:
`text-overflow: ellipsis` (a long window title in a thumbnail label is clipped
rather than ellipsised), `user-select: none` and `color-scheme: dark`.

**The server is 127.0.0.1 on an ephemeral port, and every request carries a
token** read from `/dev/urandom` at startup and known only to the injected
script. The token travels only in the `X-Viewport-Token` header, never in the
query string, and the server bounds request line, headers, body, connections
and queue. This is not decoration: what that server can do is drive the
desktop, and loopback alone is not an access control on a multi-user machine.

Two consequences worth knowing before choosing this backend:

- **A shell page served over `https` cannot reach it.** The bridge is `http`
  on loopback, and a secure page's fetch to it is mixed content. `file://` and
  `http://localhost` — which is what the bundled shell and a development server
  are — are fine.
- **`shell.reload` reloads the page rather than the engine.** There is no
  engine handle here to call, so the compositor's reload arrives as an item in
  the poll and the page calls `location.reload()`, which injects the script
  again with it. Every other backend calls `reload` on its engine and the
  instruction never enters the event stream at all; this is the only one where
  it does, and the only one that therefore has to make sure the page a reload
  creates does not read the instruction that created it. The poll carries
  `fresh=1` on a new page's first request for exactly that reason — without it
  the log is replayed whole, the reload is in it, and the shell reloads for as
  long as anyone watches while every window on screen stays untouched.

## cef — the engine embedded

`pkg/artery_shell_bridge/` (`cdp.blood` shares the DevTools session state
machine with `chromium`), `apps/artery_shell_cef/`
(`apps/artery_shell_cef/main.blood`, `apps/artery_shell_cef/c/artery_cef_shim.c`).
The same Blink as `chromium`, linked in rather than driven: no browser binary,
no DevTools pipe over a socket, one process fewer. The window is CEF's Views
framework on Wayland; the compositor sees an ordinary client on the connection
it handed over, as with the other two out-of-process backends.

**The bridge goes straight into the library.**
`add_dev_tools_message_observer` and `send_dev_tools_message` on the browser
host give the same `Runtime.addBinding` / `Runtime.evaluate` pair the
`chromium` backend uses over a pipe, without its target discovery — the host
*is* the page. Lines from the socket reach CEF's UI thread through
`post_task`, because a `Browser` may not leave the thread that made it.

**Nothing here builds Chromium.** nixpkgs' `cef-binary` is the prebuilt
`libcef.so`, and `flake.nix` flattens its layout into `cefDistribution` and
wires `$out/lib/viewport-cef` into the wrapped shell's `LD_LIBRARY_PATH`. The
Blood app compiles a pure C11 shim against CEF's C API headers when they are on
the include path (for example with `CEF_PATH` pointing at that distribution).
The shim is a `workspace.blood` member like the others; without the headers it
compiles as a clean stub whose `artery_cef_available()` is 0, and the shell
prints `CEF headers not available ...; set CEF_PATH` and exits 1.

Four things had to be right, none of which says so when it is wrong:

- **The layout.** The C API expects the flattened tree the distribution
  produces: `Release/` *is* the root, with `Resources/` emptied into it beside
  `include/`. nixpkgs' unflattened layout fails on a missing `locales`, which
  is what `cefDistribution` in `flake.nix` rearranges.
- **The API version.** Every CEF structure carries one, set by the first call
  to `cef_api_hash` with the compiled `CEF_API_VERSION_LAST`, before
  `execute_process` or `initialize`. A mismatch dies early with a version
  error rather than silently misreading structs.
- **When a window may be made.** The browser view and top-level window are
  created from `on_context_initialized`, not when `initialize` returns. Early,
  it traps thirteen seconds later with no message.
- **`can_resize`.** Every delegate method that is not implemented answers 0 —
  so a delegate that says nothing says the window cannot be resized, Chromium
  tells the compositor its minimum and maximum are both 800x600, and the
  desktop is drawn 800x600 in the corner of the screen whatever the layout is.
  The shim answers 1, and creates a frameless fullscreen top-level.

`VIEWPORT_CEF_ARGS` adds switches to the browser process's command line, the
way `VIEWPORT_CHROMIUM_ARGS` does for the other Blink backend. The switch it
was added for is `--force-renderer-accessibility`; see *The accessibility
tree* below.

Offscreen rendering is the piece still worth doing here, and the reason this
backend exists rather than only `chromium`: `OnAcceleratedPaint` hands over
DMA-BUF planes, a modifier and a format, which is very nearly
`artery.web.Frame` (`pkg/artery_web/web.blood`) — so CEF is the route to
running Blink *in* the compositor the way `wpe` runs WebKit. Today it is a
Wayland client like the others.

## The accessibility tree

The desktop is a web page, which means the engine has already built a real
accessibility tree out of it and there is no bespoke work to do on the page's
side beyond getting the markup right — which
[`data/shell/shell.md`](../data/shell/shell.md) covers and
[`data/shell/keys.js`](../data/shell/keys.js) is most of. What is left is the
last hop: whether the engine drawing the shell hands that tree to AT-SPI, where
Orca and everything like it will find it. The answer differs per backend, and
this is what it is.

**A session has to have an accessibility bus at all, and a compositor started
from a TTY has nothing behind it that would have supplied one.** `org.a11y.Bus`
is `at-spi2-core`'s, D-Bus activated, and on a machine with no desktop
environment installed it is not merely stopped — it is not activatable, so
every backend's tree goes nowhere and nothing in any log says why. The NixOS
module in `flake.nix` therefore sets `services.gnome.at-spi2-core.enable` by
default; anything else wants the distribution's equivalent. It costs nothing
until a screen reader asks, because the launcher is activated rather than run.
Check with `busctl --user list --activatable | grep a11y` before believing
anything below is broken.

**`webkitgtk` is the backend to name, and it needs no code at all.** The
`WebKitWebView` is the child of a real `gtk_application_window_new` window that
is `present()`ed inside a live GTK application (`apps/artery_shell_gtk/c/artery_gtk_shim.c`,
driven by `apps/artery_shell_gtk/main.blood`), which is the one structural
condition everybody assumes is missing here — GTK4 publishes AT-SPI directly
for widgets in a realized, mapped root, and a view in no window has no
accessible to publish. Both halves speak the protocol themselves rather than
through a bridge library: `libgtk-4.so` carries the `org.a11y.atspi.*`
interfaces and the `Socket` the web content is embedded through, and
`libwebkitgtk-6.0.so` carries the same set plus `WEBKIT_A11Y_BUS_ADDRESS` for
pointing the web process at a bus it would not otherwise find. The compositor
sets the shell's environment with `setenv` before `execvp` and never clears
the rest (`apps/artery/c/artery_sys.c`, `artery_sys_spawn_shell`), so
`DBUS_SESSION_BUS_ADDRESS` reaches the shell process untouched. Nothing in
this tree was in the way; the bus was.

**`chromium` and `cef` are the same engine and the same answer.** Blink builds
its accessibility tree lazily and publishes it once it notices a screen reader
on the bus, which is the behaviour to want — a tree built for a session nobody
is reading costs memory in every renderer for nothing. Both are ordinary
Wayland clients with a real toplevel, so there is nothing structural to fix.
Where the negotiation does not happen, `--force-renderer-accessibility` is the
lever: `VIEWPORT_CHROMIUM_ARGS` has always carried it, and `VIEWPORT_CEF_ARGS`
now exists for the same reason. Neither is passed by default. The one thing
worth writing down before it is forgotten: the offscreen `OnAcceleratedPaint`
mode described above would take the toplevel away, and with it Chromium's
ability to publish anything — that route needs `CefAccessibilityHandler`, which
serialises the tree to the embedder and leaves this tree to speak AT-SPI on its
behalf. That is a component, not a switch, and it should be costed before the
offscreen work starts rather than discovered by it.

**`wpe` cannot do this, and it is the backend furthest from being able to.**
There is no toolkit anywhere in its path. The `WebKitWebView` lives on a
`WPEDisplay` this project invented (`pkg/artery_web/c/artery_wpe_shim.c`)
whose only output is a DMA-BUF handed to the compositor, driven from a bare
GLib main context (`pkg/artery_web/web.blood`,
`apps/artery/state/shell_lifecycle.blood`) — a GLib main context, which is
enough for D-Bus and is not a toolkit. So there is no `GtkWidget`, no
`GtkRoot` and no window-system window, and therefore no accessible object on
the UI-process side for the web process's tree to be embedded under. WPE's web
process will publish its own tree perfectly happily; an AT walking the bus
finds an orphan with no application to hang it from. Making this work means
writing that root by hand against `org.a11y.atspi.Socket` — a new component in
the compositor, not a flag on an existing one. It has not been done because
the same effort spent anywhere else buys more, and because `webkitgtk` is one
`--shell-backend` away and is the same engine. Should an in-process accessible
root ever be written — most plausibly alongside the CEF offscreen work above,
which needs the identical thing — this paragraph should be replaced by it.

**`servoshell` is blocked on a missing adapter rather than on anything here.**
Servo builds an AccessKit tree, but nothing in this tree converts its
`TreeUpdate`s into AT-SPI: `accesskit_unix` is not wired in, so the updates are
built and dropped. The driven `servoshell` backend has no lever at all: its
only channels to the browser are its own loopback bridge and `--devtools`, and
there is no upstream flag to pass through `VIEWPORT_SERVOSHELL_ARGS`. (An
embedded `servo` backend is not in `workspace.blood`; use `servoshell`.)

**Which means the default is one that can be read, with one flag.** `chromium`
is Blink, which publishes its accessibility tree once it notices a screen
reader; where it does not, `--force-renderer-accessibility` through
`VIEWPORT_CHROMIUM_ARGS` is the lever, and it is not passed by default. The
backend that has no lever at all is `servoshell`, and it is not the default.
A desk that would rather have the toolkit's own tree — and every desk that
needs one without a flag — wants:

```nix
programs.artery.shellBackend = "webkitgtk";
```

or `--shell-backend=gtk`. `servoshell` is still the lightest desktop measured
and the slowest to paint, and the paragraphs above are reasons to name
`webkitgtk` for a screen reader rather than reasons to avoid Servo.

## Building and installing

Each package is named for the engine that draws its shell, which is the only
thing that differs between them:

```
# Servo, in nixpkgs' servoshell; builds no engine at all
nix build .#servoshell

# the engine in-process; .#wpewebkit builds WPE WebKit from source (hours, no cache)
nix build .#wpe

# the engine out of process; prebuilt WebKitGTK, builds no WebKit at all
nix build .#webkitgtk

# no engine built or linked; runs nixpkgs' chromium
nix build .#chromium        # and this is `.#default`

# the same engine, embedded; prebuilt CEF, C shim only
nix build .#cef
```

There is no `.#servo`: embedded `servo` is not in `workspace.blood`, so there
is nothing to package. `.#servoshell` is the Servo option.

On NixOS:

```nix
programs.artery = {
  enable = true;
  shellBackend = "chromium";   # the default; also "webkitgtk", "cef",
                               # "wpe" or "servoshell"
};
```

`servo` is not in that enum, because there is no embedded backend to point it
at. The module binds `programs.artery.package` to
`self.packages.${system}.${cfg.shellBackend}` and passes
`programs.artery.chromiumBinary` (when set) to `.override { chromiumBin = …; }`;
overriding `programs.artery.package` by hand is fine as long as the package
carries the shell program the chosen backend names.

The compositor finds the shell program — `artery-shell-gtk`,
`artery-shell-chromium`, `artery-shell-cef` or `artery-shell-servoshell`,
whichever the backend names — beside itself in `bin/`, then `VIEWPORT_SHELL_BIN`
overrides that lookup. `flake.nix` wraps the selected backend's binary into the
packaged `bin/` and places a `viewport-shell-<name>` compatibility symlink
beside it (`viewport-shell-gtk`, `viewport-shell-chromium`,
`viewport-shell-cef`, `viewport-shell-servoshell`); the raw `.#artery` package
builds all four and creates the same symlinks. There is no fallback to another
engine: a backend whose program is not installed leaves the desktop without a
shell rather than quietly drawing it with something else.

## Shell environment variables

The compositor reads:

- `VIEWPORT_SHELL_BACKEND` — backend slot name; `--shell-backend NAME` wins.
- `VIEWPORT_SHELL_BIN` — explicit shell program path, overriding the sibling
  `artery-shell-<name>` lookup.

Every out-of-process shell parses its options in
`pkg/artery_shell_bridge/options.blood`. Command-line flags win over the
environment, and each `ARTERY_*` variable wins over its legacy `VIEWPORT_*`
counterpart:

- `--url URL`, else `ARTERY_SHELL_URL`, else `VIEWPORT_SHELL_URL` — the shell
  page URL; missing is a startup error.
- `--socket PATH`, else `ARTERY_IPC_SOCKET`, else `VIEWPORT_IPC_SOCKET` — the
  compositor IPC socket; missing falls back to
  `$XDG_RUNTIME_DIR/viewport-$WAYLAND_DISPLAY.sock` (with `XDG_RUNTIME_DIR`
  defaulting to `/tmp`; a missing `WAYLAND_DISPLAY` is an error).
- `--inspector`, else `ARTERY_SHELL_INSPECTOR=1`, else
  `VIEWPORT_SHELL_INSPECTOR=1` — enable the backend's inspector; the
  environment forms require the exact value `1`.

`parse_checked` also enforces the shell origin policy
(`artery_ipc.shell_url_allowed` in `pkg/artery_ipc/js.blood`): `file:` URLs
and loopback `http`/`https` URLs (`localhost`, `127.0.0.1`, `[::1]`) are
accepted; any other origin fails startup with `BridgeError.DisallowedOrigin`
and exit status 1.

Each shell program adds its own knobs:

- `gtk` (`apps/artery_shell_gtk/main.blood`): `VIEWPORT_SHELL_TRANSPARENT`
  (transparent background and CSS), `WEBKIT_DISABLE_DMABUF_RENDERER` (degraded
  reload mode, described above).
- `chromium` (`apps/artery_shell_chromium/main.blood`): `VIEWPORT_CHROMIUM_BIN`
  (browser executable, default `chromium`), `VIEWPORT_CHROMIUM_ARGS` (extra
  command-line arguments), `VIEWPORT_CHROMIUM_GPU_PROCESS=1` (use a separate
  GPU process instead of `--in-process-gpu`).
- `cef` (`apps/artery_shell_cef/main.blood`): `VIEWPORT_SHELL_TRANSPARENT`,
  `VIEWPORT_CHROMIUM_GPU_PROCESS=1`, `VIEWPORT_CEF_ARGS`.
- `servoshell` (`apps/artery_shell_servoshell/main.blood`):
  `VIEWPORT_SERVOSHELL_BIN` (browser executable, default `servoshell`),
  `VIEWPORT_SERVOSHELL_ARGS`.

Boolean switches follow the WebKit rule used by `artery.bridge.env_flag`:
unset and the exact value `0` are off, every other value is on.

## Running the shell by hand

The whole point of a shell in its own process is that it can be started by
hand, against a compositor that is already up, without restarting the session:

```
ARTERY_IPC_SOCKET=$XDG_RUNTIME_DIR/viewport-$WAYLAND_DISPLAY.sock \
  artery-shell-gtk --url http://localhost:3000 --inspector
```

It will be an ordinary window rather than the desktop — it did not get the
compositor's connection, so it is not the shell — but the bridge is the same
one, so the page runs, talks, and can be opened in the web inspector.

Flags take precedence over environment and `ARTERY_*` over the legacy
`VIEWPORT_*` names, so the same command also works with the old spellings:
`ARTERY_IPC_SOCKET` over `VIEWPORT_IPC_SOCKET`, `ARTERY_SHELL_URL` over
`VIEWPORT_SHELL_URL`, `ARTERY_SHELL_INSPECTOR` over `VIEWPORT_SHELL_INSPECTOR`
(`pkg/artery_shell_bridge/options.blood`).

Every shell program takes the same options, so `artery-shell-chromium`,
`artery-shell-servoshell` and `artery-shell-cef` are started the same way (and
the `viewport-shell-*` compatibility symlinks accept the same flags).
`--inspector` differs: for `chromium` it adds `--auto-open-devtools-for-tabs`;
for `servoshell` it passes `--devtools=127.0.0.1:6080`; for `gtk` it enables
WebKit developer extras; `cef` has no inspector switch wired through yet.
