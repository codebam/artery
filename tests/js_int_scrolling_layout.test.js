/* SPDX-License-Identifier: MIT
 *
 * Mock-bridge integration suite: scrolling layout.
 *
 * Loads the real shell scripts (data/shell) in index.html order against a DOM
 * stub and drives them with the messages the compositor would send. No
 * WebKitGTK, no rendering engine: rectangles are whatever the stub is told to
 * return, which is enough to exercise the scrolling strip's tree edits, column
 * width clamps, edge clipping, subpixel snapping and output-resize reflow.
 *
 *   node tests/js_int_scrolling_layout.test.js [shell-dir]
 */
const fs = require('fs');
const path = require('path');

let failures = 0;
function check(what, ok) {
  console.log(`${ok ? 'ok   ' : 'not ok'} ${what}`);
  if (!ok) failures++;
}

/* ------------------------------------------------------------------------ *
 * Minimal DOM stub
 * ------------------------------------------------------------------------ */

let idSeq = 0;
let focusedEl = null;

function isInDocument(el) {
  for (let node = el; node; node = node.parentElement) {
    if (node._connected) return true;
  }
  return false;
}

class El {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.parentElement = null;
    const props = {};
    this.style = new Proxy(props, {
      set: (t, k, v) => { t[k] = v; return true; },
      get: (t, k) => {
        if (k === 'setProperty') return (n, v) => { t[n] = v; };
        if (k === 'getPropertyValue') return (n) => t[n] ?? '';
        if (k === 'removeProperty') return (n) => { delete t[n]; };
        return t[k] ?? '';
      },
    });
    this.dataset = {};
    this._classes = new Set();
    this.hidden = false;
    this.textContent = '';
    this.value = '';
    this._id = ++idSeq;
    this.listeners = {};
    this.attrs = {};
    this._focused = false;
    this._connected = false;
  }
  get parentNode() { return this.parentElement; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return this.attrs[name] ?? null; }
  removeAttribute(name) { delete this.attrs[name]; }
  focus() {
    if (!isInDocument(this)) return;
    if (focusedEl && focusedEl !== this) focusedEl._focused = false;
    focusedEl = this;
    this._focused = true;
  }
  blur() { this._focused = false; if (focusedEl === this) focusedEl = null; }
  click() { this.dispatch('click', {}); }
  scrollIntoView(...args) { this._scrollIntoView = args; }
  dispatch(type, event = {}) {
    for (const fn of this.listeners[type] ?? []) {
      fn({ target: this, preventDefault() {}, stopPropagation() {}, ...event });
    }
  }
  get className() { return [...this._classes].join(' '); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get classList() {
    const self = this;
    return {
      add: (...c) => c.forEach((x) => self._classes.add(x)),
      remove: (...c) => c.forEach((x) => self._classes.delete(x)),
      toggle: (c, on) => {
        const want = on === undefined ? !self._classes.has(c) : !!on;
        if (want) self._classes.add(c);
        else self._classes.delete(c);
      },
      contains: (c) => self._classes.has(c),
    };
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n === undefined || n === null) continue;
      if (n.parentElement) n.parentElement.remove_child(n);
      n.parentElement = this;
      this.children.push(n);
    }
  }
  get nextSibling() {
    const siblings = this.parentElement?.children ?? [];
    const at = siblings.indexOf(this);
    return at === -1 ? null : (siblings[at + 1] ?? null);
  }
  insertBefore(node, reference) {
    if (node.parentElement) node.parentElement.remove_child(node);
    node.parentElement = this;
    const at = reference ? this.children.indexOf(reference) : -1;
    if (at === -1) this.children.push(node);
    else this.children.splice(at, 0, node);
  }
  remove_child(n) {
    this.children = this.children.filter((c) => c !== n);
    if (n.parentElement === this) n.parentElement = null;
    if (focusedEl && (focusedEl === n || !isInDocument(focusedEl))) {
      focusedEl._focused = false;
      focusedEl = null;
    }
  }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    if (focusedEl && !isInDocument(focusedEl)) {
      focusedEl._focused = false;
      focusedEl = null;
    }
    this.append(...nodes);
  }
  remove() { if (this.parentElement) this.parentElement.remove_child(this); }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }
  querySelector(sel) {
    const want = sel.replace(/^\./, '');
    const hit = (el) => el._classes.has(want) || el.tagName === want;
    const walk = (el) => {
      for (const c of el.children) {
        if (hit(c)) return c;
        const found = walk(c);
        if (found) return found;
      }
      return null;
    };
    return walk(this);
  }
  querySelectorAll(sel) {
    const want = sel.replace(/^\./, '');
    const out = [];
    const walk = (el) => {
      for (const c of el.children) {
        if (c._classes.has(want) || c.tagName === want) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  getBoundingClientRect() {
    const r = this.__rect ?? { left: 0, top: 0, width: 1920, height: 1050 };
    return { ...r, x: r.left, y: r.top };
  }
  cloneNode() { return buildDesktop(); }
}

function buildDesktop() {
  const root = new El('div');
  const main = new El('main');
  main.className = 'desktop';
  for (const c of ['windows', 'empty', 'notifications', 'status-osd']) {
    const el = new El('div');
    el.className = `${c} module`;
    if (c === 'empty') {
      const keys = new El('pre');
      keys.className = 'keys';
      el.append(keys);
    } else if (c === 'status-osd') {
      el.hidden = true;
      for (const childClass of ['status-osd-icon', 'status-osd-meter',
        'status-osd-value']) {
        const child = new El('span');
        child.className = childClass;
        if (childClass === 'status-osd-meter') {
          const level = new El('span');
          level.className = 'status-osd-level';
          child.append(level);
        }
        el.append(child);
      }
    }
    main.append(el);
  }
  const bar = new El('div');
  bar.className = 'bar';
  const barLeft = new El('div');
  barLeft.className = 'bar-left';
  for (const c of ['workspaces', 'taskbar']) {
    const child = new El('div');
    child.className = `${c} module`;
    barLeft.append(child);
  }
  const extBarLeft = new El('div');
  extBarLeft.className = 'ext-slot ext-slot-bar-left';
  extBarLeft.dataset.extSlot = 'bar-left';
  barLeft.append(extBarLeft);
  bar.append(barLeft);

  const barCenter = new El('div');
  barCenter.className = 'bar-center';
  const extBarCenter = new El('div');
  extBarCenter.className = 'ext-slot ext-slot-bar-center';
  extBarCenter.dataset.extSlot = 'bar-center';
  barCenter.append(extBarCenter);
  bar.append(barCenter);

  const barEnd = new El('div');
  barEnd.className = 'bar-end';
  const barRight = new El('div');
  barRight.className = 'bar-right';
  for (const c of ['mode', 'tray', 'dnd', 'clock', 'cpu', 'memory', 'load',
    'disk', 'net']) {
    const child = new El(c === 'dnd' ? 'button' : 'div');
    child.className = `${c} module`;
    barRight.append(child);
  }
  const extBarRight = new El('div');
  extBarRight.className = 'ext-slot ext-slot-bar-right';
  extBarRight.dataset.extSlot = 'bar-right';
  barEnd.append(barRight, extBarRight);
  bar.append(barEnd);

  const extDesktop = new El('div');
  extDesktop.className = 'ext-slot ext-slot-desktop';
  extDesktop.dataset.extSlot = 'desktop';
  main.append(bar, extDesktop);
  root.append(main);
  return root;
}

function buildWindow() {
  const root = new El('div');
  const section = new El('section');
  section.className = 'window';
  const viewport = new El('div');
  viewport.className = 'viewport';
  section.append(viewport);
  root.append(section);
  return root;
}

const sent = [];
const outputsEl = new El('div');
const screencastEl = new El('div');
const anrEl = new El('div');
const notificationsEl = new El('div');
const trayMenuEl = new El('div');
const clipboardEl = new El('div');
const launcherEl = new El('div');
const notificationCentreEl = new El('div');
const powerEl = new El('div');
const networkEl = new El('div');
const bluetoothEl = new El('div');
const settingsEl = new El('div');
const oskEl = new El('div');
const calendarEl = new El('div');
const lockEl = new El('div');
const extensionsOverlayEl = new El('div');
extensionsOverlayEl.id = 'extensions-overlay';
extensionsOverlayEl.className = 'ext-slot ext-slot-overlay';
extensionsOverlayEl.hidden = true;
const headEl = new El('head');
const wallpaperMediaEl = new El('video');
wallpaperMediaEl.id = 'wallpaper-media';
wallpaperMediaEl.hidden = true;
wallpaperMediaEl.play = () => ({ catch() {} });
wallpaperMediaEl.pause = () => {};
wallpaperMediaEl.load = () => {};

const desktopTemplate = { content: { cloneNode: () => buildDesktop() } };
const windowTemplate = { content: { cloneNode: () => buildWindow() } };
const documentElement = new El('html');
Object.defineProperty(documentElement, 'offsetWidth', {
  get() { return 0; },
});

for (const root of [
  documentElement, headEl, outputsEl, screencastEl, anrEl, notificationsEl,
  trayMenuEl, clipboardEl, launcherEl, notificationCentreEl, powerEl,
  networkEl, bluetoothEl, settingsEl, oskEl, calendarEl, lockEl,
  extensionsOverlayEl, wallpaperMediaEl,
]) {
  root._connected = true;
}

const documentListeners = {};
global.document = {
  documentElement,
  head: headEl,
  get activeElement() {
    return focusedEl && isInDocument(focusedEl) ? focusedEl : null;
  },
  getElementById: (id) => ({
    outputs: outputsEl,
    notifications: notificationsEl,
    screencast: screencastEl,
    anr: anrEl,
    'tray-menu': trayMenuEl,
    clipboard: clipboardEl,
    launcher: launcherEl,
    'notification-centre': notificationCentreEl,
    'power-picker': powerEl,
    'network-picker': networkEl,
    'bluetooth-picker': bluetoothEl,
    settings: settingsEl,
    osk: oskEl,
    calendar: calendarEl,
    lock: lockEl,
    'extensions-overlay': extensionsOverlayEl,
    'wallpaper-media': wallpaperMediaEl,
    'desktop-template': desktopTemplate,
    'window-template': windowTemplate,
  }[id]),
  createElement: (tag) => new El(tag),
  addEventListener: (type, fn) => { (documentListeners[type] ??= []).push(fn); },
  removeEventListener: (type, fn) => {
    documentListeners[type] = (documentListeners[type] ?? [])
      .filter((f) => f !== fn);
  },
};

const windowListeners = {};
global.CustomEvent = class {
  constructor(type, init = {}) {
    this.type = type;
    this.detail = init?.detail;
  }
};
global.window = {
  webkit: { messageHandlers: { viewport: { postMessage: (m) => {
    sent.push(JSON.parse(m));
  } } } },
  addEventListener: (type, fn) => { (windowListeners[type] ??= []).push(fn); },
  removeEventListener: (type, fn) => {
    windowListeners[type] = (windowListeners[type] ?? []).filter((f) => f !== fn);
  },
  dispatchEvent: (event) => {
    for (const fn of windowListeners[event.type] ?? []) fn(event);
    return true;
  },
};
global.ResizeObserver = class { observe() {} unobserve() {} };
let fakeClock = 0;
global.requestAnimationFrame = (fn) => { fakeClock += 16; fn(fakeClock); return 1; };
global.performance = { now: () => fakeClock };
const reducedMotionQuery = {
  media: '(prefers-reduced-motion: reduce)',
  matches: false,
  listeners: [],
  addEventListener(type, fn) { if (type === 'change') this.listeners.push(fn); },
  removeEventListener(type, fn) {
    if (type === 'change') this.listeners = this.listeners.filter((f) => f !== fn);
  },
  addListener(fn) { this.listeners.push(fn); },
  removeListener(fn) { this.listeners = this.listeners.filter((f) => f !== fn); },
};
global.matchMedia = (query) => ({
  media: query,
  get matches() { return reducedMotionQuery.matches; },
  addEventListener: (type, fn) => reducedMotionQuery.addEventListener(type, fn),
  removeEventListener: (type, fn) => reducedMotionQuery.removeEventListener(type, fn),
  addListener: (fn) => reducedMotionQuery.addListener(fn),
  removeListener: (fn) => reducedMotionQuery.removeListener(fn),
});

const TWEEN_KEYS = new Set(['duration', 'ease', 'stagger', 'onUpdate',
  'onComplete', 'onStart', 'clearProps', 'overwrite', 'immediateRender']);
function applyTweenValues(target, values) {
  for (const [key, value] of Object.entries(values)) {
    if (TWEEN_KEYS.has(key)) continue;
    if (target.style) target.style[key] = value;
    else target[key] = value;
  }
}
function runTween(targets, from, to) {
  const list = Array.isArray(targets) ? targets : [targets];
  const frames = Math.max(1, Math.round(((to.duration ?? 0.2) * 1000) / 16));
  for (const target of list) {
    if (from) applyTweenValues(target, from);
    const numeric = !target.style
      ? Object.keys(to).filter((k) => !TWEEN_KEYS.has(k)
        && typeof to[k] === 'number' && typeof target[k] === 'number')
      : [];
    const start = Object.fromEntries(numeric.map((k) => [k, target[k]]));
    for (let frame = 1; frame <= frames; frame++) {
      const t = frame / frames;
      for (const key of numeric) target[key] = start[key] + (to[key] - start[key]) * t;
      to.onUpdate?.();
    }
    applyTweenValues(target, to);
    if (to.clearProps && target.style) {
      for (const key of String(to.clearProps).split(',')) {
        target.style.removeProperty(key.trim());
      }
    }
  }
  to.onComplete?.();
}
function runFromTween(targets, vars) {
  const list = Array.isArray(targets) ? targets : [targets];
  for (const target of list) {
    const destination = { duration: vars.duration, ease: vars.ease,
      onUpdate: vars.onUpdate, onComplete: vars.onComplete,
      clearProps: vars.clearProps };
    for (const key of Object.keys(vars)) {
      if (TWEEN_KEYS.has(key)) continue;
      destination[key] = target.style ? target.style[key] : target[key];
    }
    runTween(target, vars, destination);
  }
}
global.gsap = {
  config: () => {},
  defaults: () => {},
  to: (targets, vars) => runTween(targets, null, vars),
  from: (targets, vars) => runFromTween(targets, vars),
  fromTo: (targets, from, to) => runTween(targets, from, to),
  set: (targets, vars) => runTween(targets, null, { ...vars, duration: 0 }),
  timeline: (config = {}) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      config.onComplete?.();
    };
    const self = {
      to: (targets, vars) => { runTween(targets, null, vars); finish(); return self; },
      from: (targets, vars) => { runFromTween(targets, vars); finish(); return self; },
      fromTo: (targets, from, to) => { runTween(targets, from, to); finish(); return self; },
    };
    return self;
  },
};

const EXPORTS = ';globalThis.__shell = {'
  + ' views, workspaces, outputs, scrollOffsets, focusedIdForTest: () => focusedId,'
  + ' workspaceOf: workspaceOf, reportGeometry, edgeGapPx, snapI32, edgeSnapRect,'
  + ' activeOutputForTest: () => activeOutput };';
const shellDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(__dirname, '..', 'data', 'shell');
const html = fs.readFileSync(path.join(shellDir, 'index.html'), 'utf8');
const order = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)]
  .map((m) => m[1]).filter((f) => !f.startsWith('vendor/'));
if (order.length === 0) {
  console.error(`no <script src> tags found in ${shellDir}/index.html`);
  process.exit(1);
}
(0, eval)(order.map((f) => fs.readFileSync(path.join(shellDir, f), 'utf8'))
  .join('\n') + '\n' + EXPORTS);

const sh = globalThis.__shell;
function emit(message) {
  for (const fn of windowListeners.viewport ?? []) fn({ detail: message });
}

/* ------------------------------------------------------------------------ *
 * Drive the shell
 * ------------------------------------------------------------------------ */

const OUTPUT = {
  name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
  usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
  scale: 1, transform: 'normal', modes: [], enabled: true,
};
emit({ type: 'config', layout: 'scrolling', rules: [] });
emit({ type: 'output.layout', outputs: [OUTPUT] });

const A = 4601, B = 4602, C = 4603;
emit({ type: 'shell.command', command: 'workspace.switch', args: ['44'] });
for (const id of [A, B, C]) {
  emit({ type: 'view.added', id, title: `col ${id}`, app_id: 'scroll-int',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
}

const root44 = () => sh.workspaces.get(44);
const leaf = (id, width) => ({ type: 'leaf', id, weight: 1, width });
const stack = (width, children) => ({
  type: 'split', dir: 'vertical', layout: 'split', active: 0, weight: 1,
  width, children,
});
const plant = (children) => sh.workspaces.set(44, {
  type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
  children,
});
const colIds = (i) => {
  const c = root44().children[i];
  return c.type === 'leaf' ? `${c.id}` : c.children.map((k) => k.id).join(',');
};
const colW = (i) => root44().children[i].width;
const focus = (id) => emit({ type: 'view.focused', id });
const cmd = (command, args = []) =>
  emit({ type: 'shell.command', command, args });
const out = sh.outputs.get('DP-1');
const strip = () => out.windowsEl.querySelector('.strip');
const columnEls = () => (strip()?.children ?? [])
  .filter((c) => c.classList.contains('column'));
const columnWidths = () => columnEls()
  .map((c) => parseInt(c.style.width, 10));
const lastLayout = (mark, id) => sent.slice(mark).reverse()
  .find((m) => m.type === 'view.layout' && m.id === id);

/* --- consume/expel round-trip, and 1-child column collapse --------------- */
plant([leaf(A, 1 / 2), leaf(B, 1 / 3), leaf(C, 2 / 3)]);
focus(A);
cmd('layout.consume');
check('consume stacks the next column under the focused window',
  root44().children.length === 2 && colIds(0) === `${A},${B}`
  && root44().children[0].type === 'split');
check('and the new stack keeps the focused column width',
  colW(0) === 1 / 2);

focus(B);
const expelMark = sent.length;
cmd('layout.expel');
check('expel inverts consume back to three columns in order',
  root44().children.length === 3
  && root44().children.every((c) => c.type === 'leaf')
  && colIds(0) === String(A) && colIds(1) === String(B)
  && colIds(2) === String(C));
check('with the left column width restored on both sides',
  colW(0) === 1 / 2 && colW(1) === 1 / 2 && colW(2) === 2 / 3);
check('and focus stays on the expelled window',
  sh.focusedIdForTest() === B
  && !sent.slice(expelMark).some((m) => m.type === 'view.focus' && m.id !== B));

/* A 1-child stack collapses on expel: the surviving window inherits its
 * column's width instead of being left in a one-child split. */
plant([leaf(A, 1 / 2), stack(1 / 4, [leaf(B, 1 / 2), leaf(C, 1 / 2)])]);
focus(C);
cmd('layout.expel');
check('expelling out of a two-window stack leaves the survivor as a leaf',
  root44().children.length === 3
  && root44().children[1].type === 'leaf'
  && root44().children[1].id === B);
check('and the collapsed leaf keeps the stack column width',
  root44().children[1].width === 1 / 4
  && root44().children[2].id === C
  && root44().children[2].width === 1 / 4);

/* Expelling the only window of a one-window split replaces it in place
 * rather than leaving an empty column behind. */
plant([leaf(A, 1 / 2), stack(1 / 3, [leaf(B, 1 / 2)])]);
focus(B);
cmd('layout.expel');
check('expelling the last window of a column leaves no empty split',
  root44().children.length === 2
  && root44().children.every((c) => c.type === 'leaf')
  && colIds(0) === String(A) && colIds(1) === String(B));

/* --- min/max column width clamps ---------------------------------------- */
plant([leaf(A, 1 / 2), leaf(B, 1 / 2)]);
focus(A);
for (let i = 0; i < 20; i++) {
  cmd('layout.resize.delta', [String(A), '192', '0']);
}
check('widening clamps at a full-width column', colW(0) === 1);
check('and the neighbouring column gives up nothing', colW(1) === 1 / 2);

for (let i = 0; i < 40; i++) {
  cmd('layout.resize.delta', [String(A), '-192', '0']);
}
check('shrinking clamps at the minimum column width', colW(0) === 0.1);

/* --- off-edge strip clipping -------------------------------------------- */
plant([leaf(A, 1 / 2), leaf(B, 2 / 3)]);
focus(A);
const areaEl = out.windowsEl.getBoundingClientRect();
const pad = sh.edgeGapPx(44);
const widths = columnWidths();
check('the strip columns are sized from the content width',
  widths.length === 2 && widths[0] === Math.round((areaEl.width - pad * 2 + 8) * 0.5 - 8)
  && widths[1] === Math.round((areaEl.width - pad * 2 + 8) * (2 / 3) - 8));

const viewB = sh.views.get(B);
const viewC = sh.views.get(C);
const leftB = areaEl.left + pad + widths[0] + 8;
viewB.viewport.__rect = {
  left: leftB, top: areaEl.top + pad, width: widths[1], height: 400,
};
viewB.box = null;
let mark = sent.length;
sh.reportGeometry(B);
const clippedRight = lastLayout(mark, B);
check('a column past the right edge clips to the output edge',
  clippedRight?.clip?.x === leftB
  && clippedRight.clip.x + clippedRight.clip.width === areaEl.left + areaEl.width);

focus(B);
const scroll = sh.scrollOffsets.get(44) ?? 0;
check('focusing the overflowing column scrolls the strip', scroll > 0);
const viewA = sh.views.get(A);
const leftA = areaEl.left + pad - scroll;
viewA.viewport.__rect = {
  left: leftA, top: areaEl.top + pad, width: widths[0], height: 400,
};
viewA.box = null;
mark = sent.length;
sh.reportGeometry(A);
const clippedLeft = lastLayout(mark, A);
check('a column scrolled off the left edge clips to the output edge',
  clippedLeft?.clip?.x === areaEl.left
  && clippedLeft.clip.width === leftA + widths[0] - areaEl.left);

/* With an outer gap a column parked wholly inside the padding past the
 * content edge reports an empty clip rather than painting into the gap. */
emit({ type: 'config', layout: 'scrolling', rules: [],
  gaps: { inner: 8, outer: 16 } });
plant([leaf(A, 1), leaf(B, 1 / 2)]);
focus(A);
const widthsOuter = columnWidths();
const padOuter = sh.edgeGapPx(44);
const contentRight = areaEl.left + areaEl.width - padOuter;
viewB.viewport.__rect = {
  left: contentRight + 8, top: areaEl.top + padOuter,
  width: widthsOuter[1] ?? 400, height: 400,
};
viewB.box = null;
mark = sent.length;
sh.reportGeometry(B);
const parked = lastLayout(mark, B);
check('a column parked in the outer gap reports a zero-width clip',
  parked?.clip?.width === 0);
viewA.viewport.__rect = undefined;
viewB.viewport.__rect = undefined;
emit({ type: 'config', layout: 'scrolling', rules: [],
  gaps: { inner: 8, outer: 0 } });

/* --- -0 / subpixel snapping in view.layout emissions -------------------- */
plant([leaf(A, 1 / 2), leaf(B, 1 / 2)]);
focus(A);

function layoutFor(rect) {
  viewA.viewport.__rect = rect;
  viewA.box = null;
  const from = sent.length;
  sh.reportGeometry(A);
  return lastLayout(from, A);
}

const zeroed = layoutFor({ left: -0.2, top: -0.4, width: 100, height: 100 });
check('a negative-zero edge snaps to +0, never -0',
  zeroed && zeroed.x === 0 && zeroed.y === 0
  && !Object.is(zeroed.x, -0) && !Object.is(zeroed.y, -0)
  && zeroed.width === 100 && zeroed.height === 100);

const translated = layoutFor({ left: 17.34, top: 30.6, width: 1260, height: 400 });
check('a subpixel translation keeps an integer extent intact',
  translated && translated.x === 17 && translated.y === 31
  && translated.width === 1260 && translated.height === 400);

const fractional = layoutFor({ left: 10.3, top: 20.2, width: 100.4, height: 50.6 });
check('a static fractional extent snaps inward on every edge',
  fractional && fractional.x === 11 && fractional.y === 21
  && fractional.width === 99 && fractional.height === 49);

const snappedMessages = sent.filter((m) => m.type === 'view.layout');
check('every emitted view.layout carries whole-pixel geometry',
  snappedMessages.length > 0 && snappedMessages.every((m) =>
    Number.isInteger(m.x) && Number.isInteger(m.y)
    && Number.isInteger(m.width) && Number.isInteger(m.height)
    && !Object.is(m.x, -0) && !Object.is(m.y, -0)
    && !Object.is(m.width, -0) && !Object.is(m.height, -0)));
viewA.viewport.__rect = undefined;

/* --- output resize reflow ----------------------------------------------- */
plant([leaf(A, 1 / 2), leaf(B, 1 / 2), leaf(C, 2 / 3)]);
focus(C);
const oldWidths = columnWidths();
check('three columns render before the output resize',
  oldWidths.length === 3 && oldWidths[0] === oldWidths[1]);

/* The browser would reflow the windows into the new output; the stub has to
 * be told what those rectangles are, and the output.layout trigger does the
 * rest of the reflow. */
const NEW_W = 1280, NEW_H = 690;
const newAreaW = NEW_W - 16;
const newHalf = Math.round((newAreaW + 8) * 0.5 - 8);
const newTwoThirds = Math.round((newAreaW + 8) * (2 / 3) - 8);
out.windowsEl.__rect = { left: 0, top: 0, width: NEW_W, height: NEW_H };
viewA.viewport.__rect = { left: 8, top: 8, width: newHalf, height: 400 };
viewB.viewport.__rect = {
  left: 8 + newHalf + 8, top: 8, width: newHalf, height: 400,
};
viewC.viewport.__rect = {
  left: 8 + newHalf + 8 + newHalf + 8, top: 8,
  width: newTwoThirds, height: 400,
};
for (const id of [A, B, C]) {
  sh.views.get(id).box = null;
}
const resizeMark = sent.length;
emit({ type: 'output.layout', outputs: [{
  ...OUTPUT, width: NEW_W, height: NEW_H,
  usable_width: NEW_W, usable_height: NEW_H,
}] });
const afterResize = columnWidths();
check('output resize reflows every column width from the new area',
  afterResize.length === 3 && afterResize[0] === newHalf
  && afterResize[1] === newHalf && afterResize[2] === newTwoThirds);
const maxScroll = newHalf + 8 + newHalf + 8 + newTwoThirds - newAreaW;
check('and clamps the scroll offset to the shorter strip',
  sh.scrollOffsets.get(44) === maxScroll);
const resizedLayout = lastLayout(resizeMark, A);
check('and emits view.layout with the resized window rectangle',
  resizedLayout && resizedLayout.x === 8 && resizedLayout.y === 8
  && resizedLayout.width === newHalf);

console.log(`\n${failures === 0 ? 'PASS' : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
