/* SPDX-License-Identifier: MIT
 *
 * Mock-bridge integration suite: wallpaper and OLED lifecycle.
 *
 * Loads the real shell scripts in index.html order against a DOM stub with a
 * per-output media element and drives the wallpaper config, hotplug class sync,
 * video codec failure fallback, wallpaper extension registration/isolation and
 * the panel-drive measurement/guard paths from wallpaper.js and panel.js.
 *
 *   node tests/js_int_wallpaper_lifecycle.test.js [shell-dir]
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

function makeVideo() {
  const v = new El('video');
  v.className = 'wallpaper-media';
  v.hidden = true;
  v._playing = false;
  v._loads = 0;
  v.play = function () { this._playing = true; return { catch() {} }; };
  v.pause = function () { this._playing = false; };
  v.load = function () { this._loads++; };
  return v;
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
  main.append(makeVideo());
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
const wallpaperMediaEl = makeVideo();
wallpaperMediaEl.id = 'wallpaper-media';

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
  addEventListener: (type, fn) => { (documentListeners[type] ?? []).push(fn); },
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
  + ' views, workspaces, outputs,'
  + ' registerWallpaper, wallpaperRegistry, applyOutputWallpaperExtension,'
  + ' activeWallpaperExtensions, guardWallpaperExtension,'
  + ' applyWallpaperOledGuard, handleWallpaperSample,'
  + ' measureImageData, oledBudgetViolations, panelSparklinePoints,'
  + ' getSampleWallpaperForTest: () => sampleWallpaper,'
  + ' setSampleWallpaperForTest: (fn) => { sampleWallpaper = fn; } };';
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
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function main() {
  const OUTPUT1 = {
    name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
    usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
    scale: 1, transform: 'normal', modes: [], enabled: true,
  };
  const OUTPUT2 = {
    name: 'DP-2', x: 1920, y: 0, width: 1280, height: 720,
    usable_x: 1920, usable_y: 30, usable_width: 1280, usable_height: 690,
    scale: 1, transform: 'normal', modes: [], enabled: true,
  };
  const root = document.documentElement;
  const baseConfig = (extra = {}) => ({
    type: 'config', layout: 'scrolling', rules: [], ...extra,
  });

  emit(baseConfig());
  emit({ type: 'output.layout', outputs: [OUTPUT1] });

  /* --- per-output class sync on hotplug ---------------------------------- */
  emit(baseConfig({
    wallpaper: 'file:///pic/wall%20paper.png', wallpaper_mode: 'fit',
  }));
  const dp1 = sh.outputs.get('DP-1');
  check('a picture wallpaper marks the root and each output desktop',
    root.classList.contains('wallpaper') && dp1.el.classList.contains('wallpaper')
    && dp1.el.classList.contains('wallpaper-fit')
    && dp1.wallpaperEl instanceof El);

  emit({ type: 'output.layout', outputs: [OUTPUT1, OUTPUT2] });
  const dp2 = sh.outputs.get('DP-2');
  check('a newly hotplugged output inherits the picture and fitting class',
    !!dp2 && dp2.el.classList.contains('wallpaper')
    && dp2.el.classList.contains('wallpaper-fit')
    && !dp2.el.classList.contains('wallpaper-video'));

  emit(baseConfig({
    wallpaper: 'file:///pic/loop.mp4', wallpaper_mode: 'stretch',
  }));
  check('a video config syncs wallpaper-video and fitting to every output',
    root.classList.contains('wallpaper-video')
    && root.classList.contains('wallpaper-stretch')
    && dp1.el.classList.contains('wallpaper-video')
    && dp2.el.classList.contains('wallpaper-video')
    && dp1.el.classList.contains('wallpaper-stretch')
    && dp2.el.classList.contains('wallpaper-stretch'));
  check('and loads the film into each output media element',
    dp1.wallpaperEl.getAttribute('src') === 'file:///pic/loop.mp4'
    && dp1.wallpaperEl._playing
    && dp2.wallpaperEl.getAttribute('src') === 'file:///pic/loop.mp4'
    && dp2.wallpaperEl._playing);

  emit({ type: 'output.layout', outputs: [OUTPUT1] });
  check('unplugging one output leaves the survivor synced',
    !sh.outputs.has('DP-2')
    && dp1.el.classList.contains('wallpaper-video')
    && dp1.el.classList.contains('wallpaper-stretch'));
  emit({ type: 'output.layout', outputs: [OUTPUT1, OUTPUT2] });
  const dp2again = sh.outputs.get('DP-2');
  check('replugging it rebuilds an output desktop in the current state',
    !!dp2again && dp2again.el.classList.contains('wallpaper-video')
    && dp2again.el.classList.contains('wallpaper-stretch')
    && dp2again.wallpaperEl.getAttribute('src') === 'file:///pic/loop.mp4'
    && dp2again.wallpaperEl._playing);

  /* --- video codec error fallback, no retry on replay -------------------- */
  const badMedia = dp1.wallpaperEl;
  const loadsBeforeError = badMedia._loads;
  badMedia.dispatch('error', {});
  check('an undecodable film unloads and falls back to the desktop colour',
    badMedia.getAttribute('src') === null
    && !badMedia.hidden && !badMedia._playing
    && badMedia._loads > loadsBeforeError
    && !root.classList.contains('wallpaper-video')
    && !dp1.el.classList.contains('wallpaper-video')
    && !dp2again.el.classList.contains('wallpaper-video'));

  const loadsAfterError = badMedia._loads;
  emit(baseConfig({
    wallpaper: 'file:///pic/loop.mp4', wallpaper_mode: 'fit',
  }));
  check('replaying the config does not retry the failed film',
    badMedia.getAttribute('src') === null
    && badMedia._loads === loadsAfterError
    && !badMedia.hidden && !badMedia._playing);

  emit(baseConfig({
    wallpaper: 'file:///pic/other.webm', wallpaper_mode: 'fit',
  }));
  check('a different film still plays after a codec failure',
    badMedia.getAttribute('src') === 'file:///pic/other.webm'
    && !badMedia.hidden && badMedia._playing
    && root.classList.contains('wallpaper-video'));

  emit(baseConfig({
    wallpaper: 'file:///pic/wall.png', wallpaper_mode: 'fit',
  }));
  let threw = false;
  try { badMedia.dispatch('error', {}); } catch (_) { threw = true; }
  check('a late error for an unloaded film is ignored without throwing',
    !threw && badMedia.getAttribute('src') === null);
  emit(baseConfig({
    wallpaper: 'file:///pic/replacement.webm', wallpaper_mode: 'fit',
  }));
  check('and a fresh film set afterwards plays normally',
    badMedia.getAttribute('src') === 'file:///pic/replacement.webm'
    && !badMedia.hidden && badMedia._playing);

  /* --- wallpaper_extensions registration, isolation and options --------- */
  const reg = sh.registerWallpaper;
  const registry = sh.wallpaperRegistry;
  const applyOut = sh.applyOutputWallpaperExtension;
  const active = sh.activeWallpaperExtensions;
  const throws = (fn) => { try { fn(); return false; } catch (_) { return true; } };
  const realError = console.error;
  let logged = [];
  let realSample = null;
  const calmSample = { apl: 0.01, drive50: 0, max: 0.5, over25: 0.05 };
  console.error = (...args) => { logged.push(args.map(String).join(' ')); };
  realSample = sh.getSampleWallpaperForTest();
  sh.setSampleWallpaperForTest(() => Promise.resolve(calmSample));
  try {
    const probeSeen = { applies: 0, clears: 0, options: null };
    const probe = {
      apply(ctx) {
        probeSeen.applies++;
        probeSeen.options = ctx.options;
        ctx.root.classList.add('wallpaper-probe');
      },
      clear(ctx) {
        probeSeen.clears++;
        ctx.root.classList.remove('wallpaper-probe');
      },
    };
    reg('probe-int', probe);
    check('a valid wallpaper descriptor registers with a frozen record',
      registry.has('probe-int') && registry.get('probe-int').apply === probe.apply
      && Object.isFrozen(registry.get('probe-int')));
    check('invalid names, missing apply and bad option schema are rejected',
      throws(() => reg('bad name', probe))
      && throws(() => reg('noapply-int', { clear() {} }))
      && throws(() => reg('badopts-int', {
        apply() {},
        options: [{ key: 'n', type: 'number', min: 10, max: 5 }],
      })));
    check('a duplicate wallpaper name is rejected',
      throws(() => reg('probe-int', probe)));

    applyOut(dp1, 'probe-int', { tag: 'a' });
    check('selecting a wallpaper applies it on that output desktop only',
      probeSeen.applies === 1 && dp1.el.classList.contains('wallpaper-probe')
      && !root.classList.contains('wallpaper-probe')
      && active.get('DP-1') === 'probe-int'
      && probeSeen.options?.tag === 'a');

    applyOut(dp1, 'missing-int', {});
    check('an unregistered wallpaper is logged and does not throw',
      logged.some((m) => m.includes('missing-int') && m.includes('not registered'))
      && !active.has('DP-1'));

    reg('boom-int', { apply() { throw new Error('boom-title'); } });
    logged = [];
    let boomThrew = false;
    try { applyOut(dp1, 'boom-int', {}); } catch (_) { boomThrew = true; }
    check('a throwing wallpaper apply is contained and leaves nothing active',
      !boomThrew && logged.some((m) => m.includes('boom-title'))
      && !active.has('DP-1')
      && !dp1.el.classList.contains('wallpaper-probe'));

    reg('badclear-int', {
      apply(ctx) { ctx.root.classList.add('badclear'); },
      clear(ctx) { ctx.root.classList.remove('badclear'); throw new Error('clear-boom'); },
    });
    applyOut(dp1, 'badclear-int', {});
    logged = [];
    let clearThrew = false;
    try { applyOut(dp1, 'probe-int', { tag: 'b' }); } catch (_) { clearThrew = true; }
    check('a throwing clear on the outgoing wallpaper is isolated',
      !clearThrew && logged.some((m) => m.includes('clear-boom'))
      && !dp1.el.classList.contains('badclear')
      && dp1.el.classList.contains('wallpaper-probe')
      && active.get('DP-1') === 'probe-int');

    /* Per-output default options are independent objects: mutating one
       output's context cannot leak into the next output's apply. */
    const defaultSeen = [];
    reg('opts-int', {
      apply(ctx) {
        defaultSeen.push({ options: ctx.options, leaked: 'mutated' in ctx.options });
        ctx.options.mutated = true;
        ctx.root.classList.add('opts-int');
      },
      clear(ctx) { ctx.root.classList.remove('opts-int'); },
      options: [{ key: 'tag', type: 'text', default: 'a' }],
    });
    applyOut(dp1, 'opts-int');
    const dp2live = sh.outputs.get('DP-2');
    applyOut(dp2live, 'opts-int');
    check('each output gets its own default options object on apply',
      defaultSeen.length === 2
      && defaultSeen[0].leaked === false && defaultSeen[1].leaked === false
      && active.get('DP-1') === 'opts-int'
      && active.get('DP-2') === 'opts-int');

    /* Config selection with a per-output override suppresses picture/film
       classes only on the output running the extension. */
    emit(baseConfig({
      wallpaper: 'file:///pic/extpic.png', wallpaper_mode: 'fit',
      wallpaper_extension: 'probe-int',
      output_wallpapers: [{ name: 'DP-2', extension: '' }],
    }));
    check('an extension suppresses picture classes on its own output only',
      dp1.el.classList.contains('wallpaper-probe')
      && !dp1.el.classList.contains('wallpaper')
      && !dp2live.el.classList.contains('wallpaper-probe')
      && dp2live.el.classList.contains('wallpaper')
      && active.get('DP-1') === 'probe-int'
      && !active.has('DP-2'));
    emit(baseConfig());
    applyOut(dp1, null);
    applyOut(dp2live, null);
    void probeSeen.clears;

    /* --- wallpaper_extensions manifest loader: URL gate + registration -- */
    const badManifestLogs = [];
    logged = badManifestLogs;
    emit(baseConfig({
      wallpaper_extensions: [{ name: 'manbad', url: 'https://evil.example/x.js' }],
      wallpaper_extension: 'manbad',
    }));
    await tick();
    check('a remote wallpaper_extensions script URL is refused before injection',
      !headEl.children.some((c) => c.dataset?.wallpaperName === 'manbad')
      && badManifestLogs.some((m) => m.includes('not local'))
      && !active.has('DP-1'));

    const manifestLogs = [];
    logged = manifestLogs;
    emit(baseConfig({
      wallpaper_extensions: [{ name: 'manok', url: 'file:///tmp/manok.js' }],
      wallpaper_extension: 'manok',
      wallpaper_options: { tag: 'm' },
    }));
    const manScript = headEl.children
      .find((c) => c.dataset?.wallpaperName === 'manok');
    check('a local wallpaper_extensions entry injects its script element',
      !!manScript && manScript.src === 'file:///tmp/manok.js');
    let manApplied = null;
    if (manScript) {
      reg('manok', {
        apply(ctx) { manApplied = ctx.options; ctx.root.classList.add('manok'); },
        clear(ctx) { ctx.root.classList.remove('manok'); },
      });
      if (typeof manScript.onload === 'function') manScript.onload();
      await tick();
      await tick();
    }
    check('the registered manifest wallpaper is applied with its options',
      active.get('DP-1') === 'manok'
      && dp1.el.classList.contains('manok')
      && manApplied?.tag === 'm');
    emit(baseConfig({ wallpaper_extension: '' }));
    applyOut(dp1, null);
    applyOut(dp2live, null);

    /* --- panel.js OLED measurement and drive guard ----------------------- */
    const measure = sh.measureImageData;
    const violations = sh.oledBudgetViolations;
    const setGuard = sh.applyWallpaperOledGuard;
    const decide = sh.handleWallpaperSample;
    const pixels = (n, r, g, b) => {
      const d = new Uint8ClampedArray(n * 4);
      for (let i = 0; i < n; i++) {
        d[i * 4] = r; d[i * 4 + 1] = g; d[i * 4 + 2] = b; d[i * 4 + 3] = 255;
      }
      return d;
    };
    const black = measure(pixels(100, 0, 0, 0), 10, 10);
    check('panel.js measures a black frame as zero linear drive',
      black.apl === 0 && black.drive50 === 0 && black.max === 0
      && violations(black).length === 0);
    const white = measure(pixels(100, 255, 255, 255), 10, 10);
    check('a white frame blows all four OLED budgets',
      white.apl === 1 && white.drive50 === 1 && white.max === 1
      && violations(white).length === 4);
    const mid = measure(pixels(100, 128, 128, 128), 10, 10);
    check('panel drive is linear light rather than sRGB',
      mid.apl > 0.2 && mid.apl < 0.25);

    let guardApplies = 0;
    reg('guard-int', {
      apply(ctx) { guardApplies++; ctx.root.classList.add('guard-int'); },
      clear(ctx) { ctx.root.classList.remove('guard-int'); },
    });
    const bright = { apl: 0.5, drive50: 0.5, max: 1, over25: 0.9 };
    const calm = calmSample;

    setGuard('warn');
    applyOut(dp1, 'guard-int', {});
    logged = [];
    decide(dp1, 'guard-int', bright);
    check('warn mode logs an over-budget frame and keeps the extension up',
      logged.some((m) => m.includes('OLED drive budget'))
      && active.get('DP-1') === 'guard-int'
      && dp1.el.classList.contains('guard-int'));

    logged = [];
    decide(dp1, 'guard-int', calm);
    check('a within-budget frame is left alone even under the guard',
      logged.length === 0 && active.get('DP-1') === 'guard-int');

    setGuard('refuse');
    logged = [];
    decide(dp1, 'guard-int', bright);
    check('refuse mode logs the refusal and takes the extension down',
      logged.some((m) => m.includes('taking it down'))
      && !active.has('DP-1')
      && !dp1.el.classList.contains('guard-int'));

    /* A refused config selection stays refused until its options or guard
       mode change, rather than remounting on every re-broadcast. */
    setGuard('warn');
    applyOut(dp1, null);
    logged = [];
    const guardConfig = (extra = {}) => baseConfig({
      wallpaper_extension: 'guard-int',
      output_wallpapers: [{ name: 'DP-2', extension: '' }],
      ...extra,
    });
    emit(guardConfig({
      wallpaper_options: { tag: 'x' },
      wallpaper_oled_guard: 'refuse',
    }));
    const appliesAtRefuse = guardApplies;
    decide(dp1, 'guard-int', bright);
    check('refuse mode takes a config-selected extension down once',
      guardApplies === appliesAtRefuse && !active.has('DP-1'));
    emit(guardConfig({
      wallpaper_options: { tag: 'x' },
      wallpaper_oled_guard: 'refuse',
    }));
    check('re-emitting the same config does not remount it',
      guardApplies === appliesAtRefuse && !active.has('DP-1'));
    emit(guardConfig({
      wallpaper_options: { tag: 'y' },
      wallpaper_oled_guard: 'refuse',
    }));
    check('changing options mounts it again even after refusal',
      guardApplies === appliesAtRefuse + 1 && active.get('DP-1') === 'guard-int');
    decide(dp1, 'guard-int', bright);
    emit(guardConfig({
      wallpaper_options: { tag: 'y' },
      wallpaper_oled_guard: 'warn',
    }));
    check('switching the guard away from refuse mounts it again',
      guardApplies === appliesAtRefuse + 2 && active.get('DP-1') === 'guard-int');

    /* A sampling promise that rejects: warn logs and keeps the extension;
       refuse contains the rejection without leaving incoherent state. */
    sh.setSampleWallpaperForTest(() => Promise.reject(new Error('raster-failed')));
    try {
      setGuard('warn');
      applyOut(dp1, null);
      logged = [];
      applyOut(dp1, 'guard-int', { tag: 'z' });
      await tick();
      check('a rejected panel sample under warn is contained and logged',
        logged.some((m) => m.includes('could not measure panel drive')
          && m.includes('raster-failed'))
        && active.get('DP-1') === 'guard-int');

      setGuard('refuse');
      logged = [];
      await sh.guardWallpaperExtension(dp1, 'guard-int');
      await tick();
      const activeAfterReject = active.has('DP-1');
      const refusedAfterReject = dp1.wallpaperExtension?.refused === true;
      check('a rejected measure under refuse is contained and leaves coherent state',
        logged.some((m) => m.includes('could not measure panel drive'))
        && (activeAfterReject ? !refusedAfterReject : refusedAfterReject));
    } finally {
      setGuard('warn');
      applyOut(dp1, null);
      emit(baseConfig());
    }
  } finally {
    if (realSample) sh.setSampleWallpaperForTest(realSample);
    console.error = realError;
  }

  console.log(`\n${failures === 0 ? 'PASS' : `FAIL (${failures})`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
