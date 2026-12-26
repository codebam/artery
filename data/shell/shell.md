# The reference shell

Workspaces, an endless strip of scrolling columns, and a status bar — the
desktop UI, as a web page the compositor composites underneath every client
window.

```
we receive   view.added / view.props / view.removed / view.focused
             output.layout / status.update / shell.command / error
we send      view.layout / view.visible / view.focus / view.close
             view.query / output.query / shell.focus
```

The full message set is in [docs/ipc.md](../../docs/ipc.md).

## Three things worth understanding before changing anything

**Layout is CSS, not arithmetic.** The scrolling layout renders each
workspace's strip of columns to nested flexboxes and the browser computes every
rectangle. Moving, focusing and resizing only restructure the columns and the
tree; no code here calculates a window position.

**Geometry is measured, never assumed.** A hole's screen rect changes for
reasons no message announces — transitions, font loading, a reflow three
ancestors up — so a ResizeObserver watches each hole and reports what it
actually measures.

**Multi-monitor.** The WebKit view is one canvas spanning the whole output
layout; two 2560x1440 screens are a single 5120x1440 page. Each output gets an
absolutely-positioned desktop and everything happens inside it.

## The files, in load order

These are **ordered classic scripts, not modules.** They share one global
scope: a `let` declared in `state.js` is the same binding everywhere, and any
file may assign to it. That is deliberate. The shell is built around a dozen
pieces of state that most of the code reads and writes — `focusedId`,
`layoutMode`, `activeOutput` — and ES modules forbid assigning to an imported
binding, so real modules would mean routing every one of those through a shared
mutable object. The split below was made without changing a single line of
behaviour; that conversion would not be.

The consequence to remember: **order matters, and it is defined in
`index.html`.** `tests/shell.test.js` reads the `<script>` tags out of that file
rather than keeping its own list, so the two cannot drift apart.

| File | What is in it |
| --- | --- |
| `state.js` | The bridge to the compositor, and every piece of shell state. Loaded first because the rest is declarations and these are the values they act on. |
| `motion.js` | The animations that cannot be written as CSS — an element leaving, a stagger, an opacity that is an IPC message. Driven by the platform Web Animations API (`el.animate`), with durations and curves read from `shell.css`. Nothing else in the shell starts a tween. |
| `keys.js` | The keyboard, for every surface that can be opened: arrow navigation, Enter, Delete, Escape, and the pair that takes the keyboard from the focused window and hands it back. Loaded here with `motion.js` because it is shared behaviour the surfaces further down reach for rather than anything they own. |
| `scrolling.js` | The scrolling layout: niri's endless strip of columns, strip focus/move/consume/expel/resize actions, and the column-tree helpers the strip renders from. The sole built-in layout mode. |
| `rules.js` | Window matching rules (`ruleFor`, `specialName`) and regex ReDoS guards. |
| `session.js` | Saving and restoring the layout, slot claiming, and workspace transitions. |
| `resize.js` | Dragging the gap between two columns, and resizing floating windows by pixel deltas. |
| `geometry.js` | Measuring what the browser laid out and reporting it to the compositor. The hinge of the whole design. |
| `outputs.js` | Outputs, workspaces, and moving between them. |
| `windows.js` | The window lifecycle: added, focused, closed, floated, fullscreened. |
| `bar.js` | The status bar: its workspace/taskbar chrome, modules and the system tray with its menus, plus battery state and low-battery toasts. |
| `calendar.js` | How the clock is written: the locale, month names, weekday names and day the week starts on all come out of `Intl.DateTimeFormat`, cached per option shape, with an English fallback for engines whose ICU is trimmed. |
| `clipboard.js` | The clipboard history picker. Arrows to choose, Enter to paste, Delete to forget a row. |
| `launcher.js` | The launcher, opened from `Mod4+d`. The list is the compositor's — the page cannot read `XDG_DATA_DIRS` — so this draws the rows it is sent and sends the filter back on every keystroke; launching names an `id`, and the compositor starts what it scanned with an activation token. The filter field is real typed text: it asks for the keyboard with `shell.focus` and gives it back — through `keys.js`, which every surface below now shares. |
| `notifications.js` | Notification toast popups and the notification centre, opened from `Mod4+Shift+m`: live timed popups plus the compositor-backed history list. Arrows to choose, Enter for a row's default action, Delete to forget it. |
| `screencast.js` | The screen-share chooser, the remote-control one, and the shortcut one. Drawn here, steered from the compositor: the shell receives no input of its own, so the highlight arrives in the message. A `screencast.pick` carrying `devices` is the RemoteDesktop portal rather than ScreenCast, and the dialog asks that question instead. A `shortcuts.pick` is the third question — which keys an application may hear while something else has focus — and has no highlight at all, because the answer is yes or no to the whole list. |
| `lock.js` | The lock screen: a clock on every monitor and a password box on the one being looked at. The compositor decides everything — whether the session is locked, whether a password was right, when it is over — and this draws what it is told to and says when it has drawn it. Saying so matters: while the session is locked the compositor draws this page's buffer and nothing else, and it draws none of it until `session.lock.drawn` has arrived and a frame has landed after it, so anything short of a real lock screen is a black screen rather than the desktop. |
| `panel.js` | OLED panel-drive sampling (mean linear drive, peak, over-half, wash) shared by `wallpaper_oled_guard` and the `panel` bar module. |
| `wallpaper.js` | Desktop wallpaper: video media lifecycle, per-output class sync, wallpaper extensions, OLED drive-budget guard, and wallpaper config application. |
| `commands.js` | Commands from the compositor and the inbound message loop. Loaded last: its bottom asks for the state the shell starts from, so everything handling the answer must already exist. |

`shell.css` styles all of it, and `index.html` is the document.

## The keyboard

Every surface the shell can put on screen can be finished without a pointer.
That takes two things, and only the second is obvious.

**The shell has to be given the keyboard.** The out-of-process shell is a
Wayland client, and on a desktop with a window open that window has the
keyboard — so a surface that has not sent `shell.focus` receives no key events
at all, however many `keydown` handlers it has. `keyNavOpen` sends it and
remembers which view had it; `keyNavClose` gives it back. Every surface that
can be opened calls both. The screen-share chooser is the one exception and
deliberately: it is steered from the compositor, receives no input of its own,
and taking focus for it would move focus on a desktop nobody touched.

**The rows are rebuilt under the selection.** Each of these lists is redrawn
whole whenever a snapshot arrives — a copy lands in the clipboard, a launcher
query answers — so the selected element is destroyed repeatedly while
somebody is steering. The selection is therefore an index kept in `keys.js`
against a named surface, painted back on by `keyNavRefresh` after each
rebuild, and not a property of any element.

A surface marks its rows with `keyNavRowEl` and binds the keys with
`bindKeyNav`. Enter activates a row by clicking it, so the pointer and the
keyboard travel one handler and a row whose click grows a condition cannot
acquire a keyboard path that skips it. The ring is `.kbd-here`, declared last
in `shell.css` so that no row's own background can be painted over it.

## Accessibility

The desktop is a web page, so the engine builds a real accessibility tree out
of this markup for nothing — and whether anything at the other end can read it
is a question about the backend, answered per backend in
[docs/shell-backends.md](../../docs/shell-backends.md). What is this
directory's job either way is that the tree be *correct*: roles on the
surfaces (`dialog`, `listbox`, `menu`), an accessible name on anything drawn
out of a glyph, `aria-selected` following the keyboard, and `aria-live` on the
two things that change without being asked — the clock and the notification
strip. Several rows here are icon fonts in the private use area, where the
visible text read aloud is a nonsense syllable, so those carry an explicit
`aria-label` built from words.

Editing any of them takes effect without restarting the compositor:
`Mod4+Shift+c` reloads the page, and starting the compositor with
`--watch-shell` reloads it whenever a file here is saved. A reload resets shell
state — windows come back through the `view.query` replay, workspace
assignments do not. See [docs/configuration.md](../../docs/configuration.md).

`vendor/` is where third-party browser dependencies would be checked in rather
than fetched: this is a `file://` page with no bundler and no network, and the
packaging installs the directory with `cp -r`. The shell currently vendors
none — its motion is written against the platform Web Animations API in
`motion.js` — and `scripts/vendor-shell-deps.sh --check` keeps `vendor/` empty
until a dependency genuinely has to be vendored.

## Motion

Most of what moves here is the stylesheet, and it should stay that way: a
window sliding between two layouts is `transition: flex-grow`, and the browser
does it on the compositor's behalf for nothing. `motion.js` holds the
remainder — an element being *removed*, which no rule can style; a stagger,
which in CSS is a delay per child written against a count the markup owns; and
a window's own opacity, which is not a style at all but a message, because the
contents of a window are a surface the compositor draws. It drives those with
the platform Web Animations API (`el.animate`), reading durations and curves
from `shell.css`; there is no vendored tween engine.

Two rules apply to anything animated, either way:

**Nothing measured may be transformed.** Window frames, `.viewport` holes,
the strip and anything handed to `setOverlay` are read back with
`getBoundingClientRect` and sent to the compositor. A transform on one of those,
or on any ancestor of one, is not an effect — it is a stream of new geometry
for every client on the screen, for as long as it runs. Where something
measured needs an entrance, it fades.

**Nothing repeats forever.** Every frame the shell paints is a composited frame
for the whole desktop, so an idle loop is a permanent cost paid by a machine
that is doing nothing.
