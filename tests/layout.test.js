/* SPDX-License-Identifier: MIT
 *
 * The scrolling layout, measured instead of declared.
 *
 * tests/shell.test.js stubs the DOM, so it can say which CSS rule wins and
 * nothing whatever about what that rule does: getBoundingClientRect there
 * returns a fixed number, and every rect the shell reports under it is
 * fiction. This runs the same shell in the browser that ships it — WPE WebKit,
 * inside a real compositor — and reads back the rectangles it measured.
 *
 * Those rectangles are the entire contract. The shell draws a frame with a
 * hole in it, measures where the hole landed, and sends `view.layout`; the
 * compositor puts the client there and nowhere else. A rect that is right here
 * is a window that is right on screen, which is a thing no amount of cascade
 * checking can establish — `--gap: 8px` winning the cascade says nothing about
 * whether eight pixels end up between two columns.
 *
 *   node --test tests/layout.test.js
 *   node tests/layout.test.js result/bin/viewport data/shell
 *
 * Run with `node --test` and no arguments it skips cleanly on a machine that
 * cannot host the nested session (no compositor binary, no host Wayland socket
 * or no foot client). Pass a compositor binary as argv[2] to require a run.
 *
 * What a real run needs, and why it is not in the `shell` CI job:
 *
 *   - a compositor binary to nest inside;
 *   - a host Wayland session and DRM device for the nested backend and WPE;
 *   - foot, which supplies the windows. Nothing in the compositor can conjure
 *     one: `view.added` is an event rather than a request, so the control
 *     socket cannot fake a window and a real client has to map a real surface.
 *
 * Nothing here is a fixed number. Nested, the output is the host compositor's
 * window: it arrives at whatever size the host chose and can be resized while
 * the test is running, so every expectation is derived from what the compositor
 * reports at the moment of measuring — and `--gap` and `--bar` are read out of
 * shell.css through css.js. Column widths come from the scrolling strip's own
 * formula for a column's share of the content area.
 *
 * Exits non-zero on failure. About five seconds once running, most of it
 * waiting for geometry to stop moving.
 */
'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { test } = require('node:test');
const css = require('./css.js');

const binary = process.argv[2];
const shellDir = path.resolve(process.argv[3] ?? 'data/shell');

if (binary && !fs.existsSync(binary)) {
  console.error(
    `no compositor binary at ${binary}\n`
    + 'usage: node tests/layout.test.js PATH-TO-COMPOSITOR [SHELL-DIR]');
  process.exit(2);
}

function onPath(name) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch { /* not in this entry */ }
  }
  return false;
}

/* Reasons the real compositor session cannot run on this host. Checked here
 * rather than left to the compositor, because each comes back from further
 * down as something that names the wrong thing. */
let unavailable = null;
if (!binary) {
  unavailable = 'no compositor binary passed as argv[2]';
} else if (!(process.env.WAYLAND_DISPLAY
    && fs.existsSync(path.join(process.env.XDG_RUNTIME_DIR ?? '/run/user/1000',
      process.env.WAYLAND_DISPLAY)))) {
  unavailable = `WAYLAND_DISPLAY=${process.env.WAYLAND_DISPLAY ?? '(unset)'}`
    + ' names no socket: nesting needs a running host Wayland session';
} else if (!fs.existsSync('/dev/dri')) {
  unavailable = 'no /dev/dri: WPE is handed a primary node and asserts on null';
} else if (!onPath('foot')) {
  unavailable = 'foot is not on PATH: the test needs real client surfaces';
}

let failures = 0;
function check(label, condition) {
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${label}`);
  if (!condition) failures += 1;
}

/* Poll `probe` until it returns a truthy value or the deadline passes. The
 * first check yields on setImmediate and later checks back off to at most 50ms;
 * a child exit is itself a poll condition, so a crashed process fails at once
 * rather than at the next fixed tick. */
async function poll(probe, deadline, child) {
  let backoff = 1;
  for (;;) {
    const result = await probe();
    if (result) return result;
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      return null;
    }
    if (Date.now() >= deadline) return (await probe()) || null;
    if (backoff === 1) {
      await new Promise((resolve) => setImmediate(resolve));
    } else {
      await new Promise((resolve) => setTimeout(resolve, backoff));
    }
    backoff = Math.min(backoff * 2, 50);
  }
}

/* Resolve when `child` exits, or false after `limit` ms if it refuses to. */
function exitWithin(child, limit) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let timer;
    const onExit = () => { clearTimeout(timer); resolve(true); };
    timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, limit);
    child.once('exit', onExit);
  });
}

/* Long enough for a slow machine to start WebKit and lay a page out, short
 * enough that a shell which is never going to answer fails the run rather than
 * hanging it. */
const DEADLINE = 30_000;
/* The shell resamples geometry every frame while anything is still moving —
 * see pumpGeometry — so the first rect a window gets is not its last. This is
 * how long the numbers have to stop changing before they count as final. */
const SETTLE = 500;

/* --- the compositor ---------------------------------------------------- */

const children = [];

function reap() {
  for (const child of children.splice(0)) {
    /* By pid, through the handle we were given. Nothing here ever matches on a
     * process name: this machine may well be running the compositor as the
     * session these tests are nested inside. */
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  }
}

/* Set once the compositor object exists, so the exit path below can remove
 * what it started with. */
let compositor = null;

/* Children first, then what the compositor left behind. Wired to `exit` rather
 * than to the success path alone: the run whose leftovers matter to a reader
 * is the one that failed, and that is the one that used to leave a socket
 * nobody listens on and a config home behind. The log is deliberately kept —
 * it is what says why — and its path is printed either way. */
function discard() {
  reap();
  if (compositor) {
    try { compositor.discard(); } catch { /* already gone */ }
  }
}
process.on('exit', discard);
for (const signal of ['SIGINT', 'SIGTERM']) {
  /* `process.exit` runs the `exit` handler above, so this is one clean-up
   * path and not two that can drift apart. */
  process.on(signal, () => process.exit(1));
}

class Compositor {
  constructor() {
    /* A private directory from mkdtemp, not a name derived from the pid. A
     * predictable /tmp path is one another local user can create first — as a
     * symlink, in the log's case — and this test would then write through it.
     * mkdtemp makes one with mode 0700 and a name nobody can guess.
     *
     * The socket stays at a short name inside it because the path has to fit
     * in sockaddr_un.sun_path, and the compositor refuses one that does not. */
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewport-layout-'));
    this.socket = path.join(this.dir, 's.sock');
    this.logPath = path.join(this.dir, 'log');
    this.configHome = path.join(this.dir, 'config');
    if (this.socket.length >= 100) {
      fs.rmSync(this.dir, { recursive: true, force: true });
      throw new Error(
        `the socket path is too long for sockaddr_un: ${this.socket}`);
    }
  }

  /* `rules` goes into a config file because that is the only way in: the
   * control socket speaks the shell's half of the protocol, and `config` is
   * the compositor's half — there is no request that says "float this". */
  start(rules = []) {
    fs.mkdirSync(`${this.configHome}/viewport`, { recursive: true });
    fs.writeFileSync(`${this.configHome}/viewport/config.json`,
      JSON.stringify({ layout: 'scrolling', rules }));

    const log = fs.openSync(this.logPath, 'w');
    const child = spawn(binary, ['--socket', this.socket], {
      env: {
        ...process.env,
        /* The tree's own copy, not whatever is installed. */
        VIEWPORT_SHELL_URL: `file://${shellDir}/index.html`,
        /* `from shell:` is logged at debug on this target, which is where the
         * measured rects come from. Everything else stays at info, or a frame
         * of trace per vblank buries them. Turning debug on also turns the web
         * view's console on, so a page that throws says so here. */
        VIEWPORT_LOG: 'info,viewport::ipc=debug',
        XDG_CONFIG_HOME: this.configHome,
      },
      /* Both streams into one file. The compositor traces to stderr and
       * WebKit writes the page's console to stdout, and a shell that threw on
       * load says so only on the second — which is the difference between "the
       * layout is wrong" and "the layout never ran". */
      stdio: ['ignore', log, log],
    });
    /* The child has its own duplicate of the descriptor; this one would
     * otherwise stay open for the whole run. */
    fs.closeSync(log);
    children.push(child);
    this.child = child;
    return this;
  }

  /* The compositor's socket and config home, gone. Left behind, the next run
   * connects to a socket nobody is listening on and restores a layout this
   * one wrote. */
  discard() {
    fs.rmSync(this.socket, { force: true });
    fs.rmSync(this.configHome, { recursive: true, force: true });
  }

  log() {
    try { return fs.readFileSync(this.logPath, 'utf8'); } catch { return ''; }
  }

  async waitForLog(needle, what) {
    const deadline = Date.now() + DEADLINE;
    const seen = await poll(() => this.log().includes(needle) || null,
      deadline, this.child);
    if (seen) return;
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      throw new Error(`the compositor exited before ${what}:\n${this.log()}`);
    }
    throw new Error(`never saw ${what}:\n${this.log().slice(-4000)}`);
  }

  /* The shell is up when the compositor has acted on something it sent.
   *
   * Separated from waitForLog because the interesting case is not a timeout
   * but a diagnosis: a page that loaded and painted and still says nothing has
   * either thrown on load — in which case the console is in this same log,
   * which is why stdout is captured — or it has posted into a mailbox that
   * nothing on this backend drains. The second one is silent from every side,
   * and cost an afternoon to find once. */
  async waitForShell() {
    try {
      await this.waitForLog('shell is talking to us', 'the shell say anything');
    } catch (error) {
      const log = this.log();
      const loaded = log.includes('starting the shell at');
      const painted = log.includes('first shell frame imported');
      if (loaded && painted) {
        throw new Error(
          'the shell loaded and painted and the compositor received nothing '
          + 'from it. Nothing on this backend drains what the page posts: the '
          + 'calloop source that calls drain_shell is inserted in udev.rs and '
          + 'nowhere else, so on winit the messages never arrive. Run this on '
          + 'the DRM backend, or wire the ping into winit.rs.');
      }
      if (loaded) {
        throw new Error(
          `the shell loaded and never painted:\n${log.slice(-2000)}`);
      }
      throw error;
    }
  }

  /* The Wayland display it created, from its own log — the same line and the
   * same reasoning as crates/viewport/tests/control_socket.rs, because a
   * client pointed at a display that does not exist yet fails for a reason
   * that has nothing to do with what is under test. */
  async waylandDisplay() {
    await this.waitForLog('WAYLAND_DISPLAY=', 'the wayland display');
    const name = this.log().split(/\s+/)
      .find((word) => word.startsWith('WAYLAND_DISPLAY='))
      .slice('WAYLAND_DISPLAY='.length);
    return name.replace(/[^\w-]+$/, '');
  }

  /* Every `view.layout` the shell has sent, latest per window.
   *
   * The control socket cannot supply these. It carries the compositor's half
   * of the protocol outward — `view.added`, `output.layout` — and `view.layout`
   * runs the other way, from the page into `handle_request`, where it is acted
   * on rather than echoed. The log is where it surfaces, so the log is what
   * this reads. */
  rects() {
    const out = new Map();
    for (const line of this.log().split('\n')) {
      const at = line.indexOf('from shell: ');
      if (at === -1) continue;
      let message;
      try {
        message = JSON.parse(line.slice(at + 'from shell: '.length));
      } catch { continue; }
      if (message.type === 'view.layout') out.set(message.id, message);
    }
    return out;
  }

  /* Wait until every one of `ids` has a rect and none of them has moved for
   * SETTLE. Anything else races the animation and reads a window in flight. */
  async settled(ids, what) {
    const deadline = Date.now() + DEADLINE;
    let last = null;
    let since = Date.now();
    const rects = await poll(() => {
      const current = this.rects();
      const shot = JSON.stringify(ids.map((id) => current.get(id) ?? null));
      if (shot !== last) {
        last = shot;
        since = Date.now();
        return null;
      }
      if (ids.every((id) => current.has(id)) &&
          Date.now() - since >= SETTLE) {
        return current;
      }
      return null;
    }, deadline, this.child);
    if (rects) return rects;
    throw new Error(`the layout never settled for ${what}: ${last}`);
  }
}

/* --- the control socket ------------------------------------------------ */

class Control {
  constructor(socketPath) {
    this.seen = [];
    this.buffer = '';
    this.outputs = null;
    this.outputsShot = null;
    this.outputsChanged = 0;
    this.stream = net.createConnection({ path: socketPath });
    this.stream.setEncoding('utf8');
    this.stream.on('data', (chunk) => this.feed(chunk));
    this.stream.on('error', () => { /* the compositor going away is the test's
      problem to report, not an unhandled error event */ });
  }

  static async connect(compositor) {
    const deadline = Date.now() + DEADLINE;
    const control = await poll(async () => {
      if (!fs.existsSync(compositor.socket)) return null;
      const candidate = new Control(compositor.socket);
      const connected = await new Promise((resolve) => {
        candidate.stream.once('connect', () => resolve(true));
        candidate.stream.once('error', () => resolve(false));
      });
      if (connected && !candidate.stream.destroyed) return candidate;
      candidate.stream.destroy();
      return null;
    }, deadline, compositor.child);
    if (control) return control;
    throw new Error(`the compositor never created ${compositor.socket}`);
  }

  feed(chunk) {
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line === '') continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      /* Kept as it arrives rather than queried when wanted. The compositor
       * broadcasts this whenever the layout changes, and nested the layout is
       * the host's window — which the host may resize at any moment, including
       * between measuring a window and working out what its rect should have
       * been. Holding the newest and noting when it last actually changed is
       * what lets a measurement say whether it was taken against a stale
       * screen. */
      if (message.type === 'output.layout') {
        const shot = JSON.stringify(message.outputs);
        if (shot !== this.outputsShot) {
          this.outputsShot = shot;
          this.outputsChanged += 1;
        }
        this.outputs = message.outputs;
      }
      this.seen.push(message);
    }
  }

  /* The output layout as of now, freshly asked for rather than remembered. */
  async output() {
    this.send({ type: 'output.query' });
    const layout = await this.waitFor((m) => m.type === 'output.layout',
      'the output layout');
    return layout.outputs;
  }

  send(message) {
    this.stream.write(`${JSON.stringify(message)}\n`);
  }

  /* Over everything received so far as well as everything still to come: the
   * answer to a query can arrive before the caller gets round to asking for
   * it, and a wait that only looked forward would hang on its own reply. */
  async waitFor(predicate, what) {
    const deadline = Date.now() + DEADLINE;
    let from = 0;
    const found = await poll(() => {
      for (; from < this.seen.length; from++) {
        if (predicate(this.seen[from])) return this.seen[from];
      }
      return null;
    }, deadline);
    if (found) return found;
    throw new Error(`never saw ${what}`);
  }
}

/* --- what the stylesheet says the answers should be --------------------- */

/* The declared values, read through the same cascade the other test uses, so
 * the numbers asserted below are the stylesheet's rather than this file's. A
 * theme that moves --gap moves what is expected here, which is the point: the
 * check is that the browser produced what the stylesheet asked for. */
const root = {
  tagName: 'html', className: '', parentElement: null, style: {}, dataset: {},
};
const sheet = css.parse(fs.readFileSync(`${shellDir}/shell.css`, 'utf8'),
  { root });
const px = (value) => parseInt(value, 10);
const GAP = px(sheet.custom(root, '--gap'));
const BAR = px(sheet.custom(root, '--bar'));
/* The frame is the element the browser lays out; the hole inside it is what
 * gets measured and reported. They differ by the border, on every side, and
 * that difference is the whole design rather than a detail — so it is read out
 * of the stylesheet with the rest and converted between explicitly below. */
const BORDER = px(sheet.value(
  { tagName: 'section', className: 'window', parentElement: null, style: {},
    dataset: {} },
  'border-top-width'));

const same = (rect, expected) => rect !== undefined &&
  rect.x === expected.x && rect.y === expected.y &&
  rect.width === expected.width && rect.height === expected.height;

const show = (rect) => rect === undefined
  ? 'nothing'
  : `${rect.width}x${rect.height}+${rect.x}+${rect.y}`;

/* The frame that must have been laid out for this hole to land where it did.
 *
 * Everything the tiling tree computes — the flex widths, the divider between
 * two windows, the padding round the edge — is about `.window` elements, and
 * what comes back over IPC is the `.viewport` inside one. Comparing the two
 * directly is how the first draft of this file managed to be wrong by two
 * pixels in nine places at once. */
const frameOf = (hole) => hole === undefined ? undefined : {
  x: hole.x - BORDER,
  y: hole.y - BORDER,
  width: hole.width + BORDER * 2,
  height: hole.height + BORDER * 2,
};

/* Where the shell will have put columns on this output, worked out the way
 * the stylesheet and scrolling.js work them out.
 *
 *   .desktop  covers the output, positioned in layout coordinates
 *   .windows  inset by the bar and by whatever layer-shell clients reserved,
 *             which reaches the page as --rsv-*, then padded by the edge gap
 *             (inner gap plus --gap-outer, 0 by default)
 *
 * `pane` is that inset box and `area` is the space inside its padding, and the
 * difference matters: a floating window is absolutely positioned, so its
 * containing block is `.windows`' padding box — its rect is measured from
 * `pane`, while strip columns start inside `area`. */
function geometryOf(output) {
  const reserved = {
    top: output.usable_y - output.y,
    left: output.usable_x - output.x,
    right: (output.x + output.width) - (output.usable_x + output.usable_width),
    bottom: (output.y + output.height)
      - (output.usable_y + output.usable_height),
  };
  const pane = {
    x: output.x + reserved.left,
    y: output.y + BAR + reserved.top,
    width: output.width - reserved.left - reserved.right,
    height: output.height - BAR - reserved.top - reserved.bottom,
  };
  return {
    output,
    reserved,
    pane,
    area: {
      x: pane.x + GAP,
      y: pane.y + GAP,
      width: pane.width - GAP * 2,
      height: pane.height - GAP * 2,
    },
  };
}

/* --- drive it ---------------------------------------------------------- */

async function runLayout() {
  failures = 0;
  compositor = new Compositor().start([
    /* One window that is not tiled, at a rect nothing can round: the hole it
     * gets back is what says whether the frame was measured border-box or
     * content-box. */
    { app_id: 'floaty', floating: true,
      x: 120, y: 140, width: 500, height: 360 },
  ]);

  await compositor.waitForShell();
  const display = await compositor.waylandDisplay();
  const control = await Control.connect(compositor);

  const outputs = await control.output();
  check('the compositor came up with one output', outputs.length === 1);

  /* Rects and the screen they were measured against, together.
   *
   * Nested, the output is the host compositor's window: it arrives at whatever
   * size the host chose — a tiled session gives it a column — and the host can
   * resize it at any point, including between a window settling and this
   * working out where that window should have been. A rect compared against a
   * screen that has since changed size is a failure that says nothing, so the
   * output is re-read after the rects have settled and the whole measurement is
   * taken again if it moved underneath us. */
  const measure = async (ids, what) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const before = control.outputsChanged;
      const rects = await compositor.settled(ids, what);
      const [output] = await control.output();
      if (control.outputsChanged === before) {
        return { rects, ...geometryOf(output) };
      }
      /* Settling again from here rather than trusting the second read: the
       * shell relays out on a resize, so the rects that were stable a moment
       * ago are now in flight. */
    }
    throw new Error(
      `the host kept resizing the window while measuring ${what}; nothing `
      + 'measured against it can be compared to anything');
  };

  const windows = [];
  const openWindow = async (appId, extra = []) => {
    const child = spawn('foot',
      ['--app-id', appId, ...extra, '-e', 'sleep', '300'],
      { env: { ...process.env, WAYLAND_DISPLAY: display }, stdio: 'ignore' });
    children.push(child);
    const added = await control.waitFor(
      (m) => m.type === 'view.added' && m.app_id === appId,
      `a window from ${appId}`);
    windows.push({ appId, id: added.id, child });
    return added.id;
  };

  /* One window: a default half-width scrolling column at the start of the
     strip, with the whole height of the content area and scroll offset 0. */
  const first = await openWindow('one');
  let { rects, area, pane } = await measure([first], 'the first window');
  const colPx = (share) =>
    Math.max(1, Math.round((area.width + GAP) * share - GAP));
  const halfW = colPx(1 / 2);
  const firstFrame = frameOf(rects.get(first));
  check(`one window is a default-width scrolling column (${show(firstFrame)}`
    + ` in ${show(area)})`,
  firstFrame.x === area.x && firstFrame.y === area.y
    && firstFrame.width === halfW && firstFrame.height === area.height);
  /* And what came back is the hole rather than the frame, which is the
     distinction every other assertion here depends on. */
  check('and what it reported is the hole inside that frame',
    rects.get(first).width === halfW - BORDER * 2 &&
    rects.get(first).x === firstFrame.x + BORDER);

  /* Two: the space between two columns is a real .divider element, so two
     columns separated by exactly GAP are laid out by the browser. Compare
     positions relative to one another: the strip's scroll offset shifts both
     equally and is not part of the gap. */
  const second = await openWindow('two');
  ({ rects, area } = await measure([first, second], 'two windows'));
  const a = frameOf(rects.get(first));
  const b = frameOf(rects.get(second));

  check(`two windows are side by side (${show(a)} ${show(b)})`,
    a.y === b.y && a.height === area.height && b.height === area.height
    && a.x < b.x);
  check('with the stylesheet\'s gap divider between them',
    b.x - (a.x + a.width) === GAP);
  check('and both keep their default column width',
    a.width === colPx(1 / 2) && b.width === colPx(1 / 2));

  /* Three: every column keeps its own width — opening a third column lengthens
     the strip and scrolls it rather than shrinking the ones already open. */
  const third = await openWindow('three');
  ({ rects, area } = await measure([first, second, third], 'three windows'));
  const row = [first, second, third].map((id) => frameOf(rects.get(id)));
  check('three columns keep their own width and gaps',
    row.every((r) => r.width === colPx(1 / 2) && r.height === area.height
      && r.y === area.y) &&
    row[1].x - (row[0].x + row[0].width) === GAP &&
    row[2].x - (row[1].x + row[1].width) === GAP);

  /* Closing one gives the surviving columns a settled strip without the
     departed window. */
  const closing = windows.find((w) => w.appId === 'three');
  closing.child.kill('SIGTERM');
  await control.waitFor((m) => m.type === 'view.removed' && m.id === closing.id,
    'the window to close');
  ({ rects, area } = await measure([first, second], 'the window closing'));
  const left = frameOf(rects.get(first));
  const survivor = frameOf(rects.get(second));
  check('closing a column leaves the other two adjacent with their gap',
    survivor.x - (left.x + left.width) === GAP
      && survivor.width === colPx(1 / 2));

  /* Floating: the rect in the rule describes the hole, not the frame around
   * it. `.window.floating` is content-box for exactly this reason, and a
   * border-box regression makes the window four pixels short in each
   * direction — the size a client that cannot resize simply ignores. */
  const floaty = await openWindow('floaty');
  ({ rects, area, pane } = await measure([floaty], 'the floating window'));
  const dialog = rects.get(floaty);
  check(`a floating window is the size the rule asked for (${show(dialog)})`,
    dialog.width === 500 && dialog.height === 360);
  /* From the tiling area's own corner rather than from the page, which is what
   * keeps a dialog on the second monitor from being offset by the width of the
   * first — and from `.windows` rather than from the space inside its padding,
   * because an absolutely positioned child is placed against its containing
   * block's padding box. */
  check(`at the offset it asked for, inside ${show(pane)}`,
    frameOf(dialog).x === pane.x + 120 && frameOf(dialog).y === pane.y + 140);
  /* And the frame around it is reported separately, because it is the one
   * border that lands inside another window's surface. */
  check('and its frame is reported, two pixels larger all round',
    dialog.frame !== undefined &&
    dialog.frame.width === dialog.width + 4 &&
    dialog.frame.height === dialog.height + 4);

  /* Fullscreen: the output entire, bar and gap included. A client asking for
   * it itself is the path a video player takes, and it arrives at the shell as
   * a command rather than as anything the socket could send. */
  const big = await openWindow('big', ['--fullscreen']);
  let screen;
  ({ rects, output: screen } = await measure([big], 'the fullscreen window'));
  const full = rects.get(big);
  check(`fullscreen covers the whole output (${show(full)})`,
    same(full, {
      x: screen.x, y: screen.y, width: screen.width, height: screen.height,
    }));
  /* Compared without the frame conversion every other check here needs, and
   * that is the point of it: `.window.fullscreen` sets `border: 0`, so this is
   * the one window whose hole reaches the edge of the output instead of
   * sitting two pixels inside a frame. */
  check('with no frame inset left around it',
    full.x === screen.x && full.width === screen.width);
  check('and its clip covers the whole output without an edge-gap border',
    full.clip === undefined || same(full.clip, {
      x: screen.x, y: screen.y, width: screen.width, height: screen.height,
    }));
  check('and no lifted border frame is reported for fullscreen',
    full.frame === undefined);

  if (failures > 0) throw new Error(`${failures} layout check(s) failed`);
  reap();
  /* The compositor holds the log until it exits, and the socket file with it.
     Wait for the child's exit event rather than a fixed sleep; if it ignores
     SIGTERM, escalate once and discard anyway. */
  if (!(await exitWithin(compositor.child, 5000))) {
    try { compositor.child.kill('SIGKILL'); } catch { /* already gone */ }
  }
  compositor.discard();
  console.log(`\nthe compositor's log is at ${compositor.logPath}`);
}

test('scrolling layout geometry in a nested compositor',
  { skip: unavailable ?? false }, async () => {
    try {
      await runLayout();
    } finally {
      reap();
      if (compositor) {
        compositor.discard();
        compositor = null;
      }
    }
  });
