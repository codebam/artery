/* SPDX-License-Identifier: MIT
 *
 * Mock-bridge integration suite: picker lifecycle and mutex.
 *
 * Loads the real shell scripts in index.html order against a DOM stub and
 * exercises the clipboard, launcher, notification-centre, tray-menu and
 * screencast/shortcut chooser surfaces: opening/toggling, sibling clearing
 * when a competing picker opens, keyboard focus transfer, Tab trapping, Escape
 * dismissal (including the clipboard's two-step filter clear) and
 * previous-window view.focus restoration only while that window survives.
 *
 *   node tests/js_int_picker_mutex.test.js [shell-dir]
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
const notificationsEl = new El('div');
const trayMenuEl = new El('div');
const clipboardEl = new El('div');
const launcherEl = new El('div');
const notificationCentreEl = new El('div');
const powerEl = new El('div');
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
  documentElement, headEl, outputsEl, screencastEl, notificationsEl,
  trayMenuEl, clipboardEl, launcherEl, notificationCentreEl, powerEl,
  calendarEl, lockEl, extensionsOverlayEl, wallpaperMediaEl,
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
    'tray-menu': trayMenuEl,
    clipboard: clipboardEl,
    launcher: launcherEl,
    'notification-centre': notificationCentreEl,
    'power-picker': powerEl,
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
  + ' views, workspaces, outputs, overlays, keyNavTopForTest: () => keyNavTop(),'
  + ' focusedIdForTest: () => focusedId };';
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
function docFire(type, event = {}) {
  for (const fn of documentListeners[type] ?? []) {
    fn({ preventDefault() {}, stopPropagation() {}, ...event });
  }
}
function key(el, k, extra = {}) {
  for (const fn of el.listeners?.keydown ?? []) {
    fn({ key: k, preventDefault() {}, stopPropagation() {}, ...extra });
  }
}
function stops(root) {
  const out = [];
  const walk = (el) => {
    for (const c of el.children ?? []) {
      if (c.hidden) continue;
      if (c._classes.has('kbd-row') && !c._classes.has('disabled')) out.push(c);
      walk(c);
    }
  };
  if (root) walk(root);
  return out;
}
const here = (list) => list.findIndex((el) => el._classes.has('kbd-here'));
const overlayNames = () => [...sh.overlays.keys()];

/* ------------------------------------------------------------------------ *
 * Drive the shell
 * ------------------------------------------------------------------------ */

emit({ type: 'config', layout: 'scrolling', rules: [] });
emit({ type: 'output.layout', outputs: [{
  name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
  usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
  scale: 1, transform: 'normal', modes: [], enabled: true,
}] });
emit({ type: 'view.added', id: 90, title: 'Work', app_id: 'work',
  output: 'DP-1', min_width: 0, min_height: 0, floating: false,
  width: 800, height: 600 });
emit({ type: 'view.focused', id: 90 });

const clipboardHistory = [
  { id: 3, text: 'newest' },
  { id: 2, text: 'git status' },
  { id: 1, text: 'oldest' },
];
emit({ type: 'clipboard.history', entries: clipboardHistory });
emit({ type: 'launcher.list', apps: [
  { id: 0, name: 'Firefox' }, { id: 1, name: 'Terminal' },
], generation: 1 });
emit({ type: 'notification.history', entries: [
  { id: 30, app_name: 'chat', summary: 'newest', body: 'hello',
    urgency: 1, timeout: -1, actions: [], at: 100 },
] });

/* --- clipboard: open, focus, Tab trap, two-step Escape ------------------- */
const clipDialog = () => clipboardEl.children[0];
const clipField = () => clipDialog()?.querySelector('.clipboard-input');
const clipRows = () => (clipDialog()?.querySelector('.clipboard-list')?.children ?? [])
  .filter((el) => el._classes.has('clipboard-row'));

let mark = sent.length;
emit({ type: 'shell.command', command: 'clipboard', args: [] });
check('the clipboard command opens the picker', clipboardEl.hidden === false);
check('asking the compositor for the keyboard and the history',
  sent.slice(mark).some((m) => m.type === 'shell.focus')
  && sent.slice(mark).some((m) => m.type === 'clipboard.query'));
check('and renders one row per entry with the caret in the filter field',
  clipRows().length === 3 && clipField()?._focused === true
  && document.activeElement === clipField());
check('the picker reports its overlay rectangle',
  overlayNames().includes('clipboard'));

key(clipDialog(), 'Tab');
check('Tab is trapped in the clipboard filter field', clipField()._focused === true
  && here(clipRows()) === 0);
key(clipDialog(), 'Tab', { shiftKey: true });
check('and Shift+Tab leaves the caret there without moving the row highlight',
  clipField()._focused === true && here(clipRows()) === 0);

const fieldEl = clipField();
fieldEl.value = 'git';
(fieldEl.listeners.input ?? []).forEach((fn) => fn());
check('typing a filter narrows the clipboard list', clipRows().length === 1);

mark = sent.length;
key(clipDialog(), 'Escape');
check('the first Escape clears the clipboard filter instead of closing',
  clipboardEl.hidden === false && clipField().value === ''
  && clipRows().length === 3);
check('and pastes or forgets nothing on the way',
  !sent.slice(mark).some((m) => m.type === 'clipboard.paste'
    || m.type === 'clipboard.forget'));

mark = sent.length;
key(clipDialog(), 'Escape');
check('the second Escape closes the clipboard picker',
  clipboardEl.hidden === true && clipboardEl.children.length === 0
  && !overlayNames().includes('clipboard'));
check('and restores view.focus to the surviving previous window',
  sent.slice(mark).some((m) => m.type === 'view.focus' && m.id === 90));

/* --- launcher mutex: sibling clearing and state reset -------------------- */
emit({ type: 'shell.command', command: 'clipboard', args: [] });
const clipFilterEl = clipField();
clipFilterEl.value = 'old';
(clipFilterEl.listeners.input ?? []).forEach((fn) => fn());
emit({ type: 'shell.command', command: 'notifications', args: [] });
check('the notification centre opens over the same desktop',
  notificationCentreEl.hidden === false);

mark = sent.length;
emit({ type: 'shell.command', command: 'launcher', args: [] });
check('opening the launcher opens it and asks for keyboard and list',
  launcherEl.hidden === false && sent.slice(mark).some((m) => m.type === 'shell.focus')
  && sent.slice(mark).some((m) => m.type === 'launcher.query'));
check('and takes down the clipboard picker with its DOM and overlay cleared',
  clipboardEl.hidden === true && clipboardEl.children.length === 0
  && !overlayNames().includes('clipboard'));
check('and takes down the notification centre the same way',
  notificationCentreEl.hidden === true
  && notificationCentreEl.children.length === 0
  && !overlayNames().includes('notifications-centre'));
check('leaving only the launcher overlay reported',
  overlayNames().includes('launcher')
  && sh.keyNavTopForTest() === 'launcher');
check('and the closed clipboard picker handed focus back to the window',
  sent.slice(mark).some((m) => m.type === 'view.focus' && m.id === 90));

const launchInput = () => launcherEl.children[0].children[0];
const launchRows = () => (launcherEl.children[0].children[1].children ?? [])
  .filter((el) => el._classes.has('launcher-row'));
check('the launcher filter field holds the caret',
  launchInput()._focused === true && launchRows().length === 2);

key(launchInput(), 'Tab');
check('Tab is trapped in the launcher field', launchInput()._focused === true
  && here(launchRows()) === 0);
key(launchInput(), 'Tab', { shiftKey: true });
check('and Shift+Tab keeps the highlight where it was',
  launchInput()._focused === true && here(launchRows()) === 0);

mark = sent.length;
key(launchInput(), 'Escape');
check('Escape closes the launcher without launching anything',
  launcherEl.hidden === true
  && !sent.slice(mark).some((m) => m.type === 'launcher.launch'));
check('and hands the keyboard back to the previous window',
  sent.slice(mark).some((m) => m.type === 'view.focus' && m.id === 90));

emit({ type: 'shell.command', command: 'clipboard', args: [] });
check('reopening the clipboard starts from the cleared filter',
  clipboardEl.hidden === false && clipField().value === ''
  && clipRows().length === 3);
emit({ type: 'shell.command', command: 'clipboard', args: [] });
check('toggling the clipboard command closes it again',
  clipboardEl.hidden === true && !overlayNames().includes('clipboard'));

/* --- notification centre: Tab stepping, Escape dismissal ----------------- */
emit({ type: 'shell.command', command: 'notifications', args: [] });
const centreDialog = () => notificationCentreEl.children[0];
const centreStops = () => stops(centreDialog());
check('the notification centre opens on its first row',
  notificationCentreEl.hidden === false && centreStops().length === 2
  && here(centreStops()) === 0);
key(centreDialog(), 'Tab');
check('Tab moves the highlight to the next stop (the footer button)',
  here(centreStops()) === 1);
key(centreDialog(), 'Tab', { shiftKey: true });
check('and Shift+Tab moves it back', here(centreStops()) === 0);

mark = sent.length;
key(centreDialog(), 'Escape');
check('Escape closes the notification centre and clears its DOM',
  notificationCentreEl.hidden === true
  && notificationCentreEl.children.length === 0);
check('restoring focus to the previous window once more',
  sent.slice(mark).some((m) => m.type === 'view.focus' && m.id === 90));

/* --- document-level Escape: repeat suppression and one-surface rule ------ */
emit({ type: 'shell.command', command: 'notifications', args: [] });
check('the notification centre opens for the Escape stack',
  notificationCentreEl.hidden === false);
emit({ type: 'tray.menu', id: 'tray.0', x: 100, y: 100, items: [
  { id: 0, label: 'Open', kind: 'standard', enabled: true, toggle: null, checked: false },
] });
check('a tray menu opens over the notification centre',
  trayMenuEl.hidden === false && notificationCentreEl.hidden === false);
docFire('keydown', { key: 'Escape', repeat: true });
check('an auto-repeat Escape closes nothing',
  trayMenuEl.hidden === false && notificationCentreEl.hidden === false);
docFire('keydown', { key: 'Escape' });
check('a real Escape closes only the topmost surface',
  trayMenuEl.hidden === true && notificationCentreEl.hidden === false);
docFire('keydown', { key: 'Escape' });
check('and the next Escape closes the surface underneath',
  notificationCentreEl.hidden === true);

/* --- previous window closed while a picker is open ----------------------- */
const L2 = 91;
emit({ type: 'view.added', id: L2, title: 'Other', app_id: 'other',
  output: 'DP-1', min_width: 0, min_height: 0, floating: false,
  width: 800, height: 600 });
emit({ type: 'view.focused', id: L2 });
emit({ type: 'shell.command', command: 'launcher', args: [] });
check('the launcher remembers the focused window that was live',
  launcherEl.hidden === false);
emit({ type: 'view.removed', id: L2 });
mark = sent.length;
key(launchInput(), 'Escape');
check('closing the picker does not focus a previous window that is gone',
  launcherEl.hidden === true
  && !sent.slice(mark).some((m) => m.type === 'view.focus' && m.id === L2));
emit({ type: 'view.focused', id: 90 });
emit({ type: 'view.removed', id: L2 });

/* --- screencast chooser: redraw/selection/roving tab stop ---------------- */
emit({ type: 'screencast.pick', id: 7, selected: 0, sources: [
  { kind: 'output', label: 'DP-1' },
  { kind: 'window', label: 'Terminal' },
] });
const scDialog = () => screencastEl.children[0];
const scRows = () => (scDialog()?.querySelector('.screencast-list')?.children ?? [])
  .filter((el) => el._classes.has('screencast-source'));
check('screencast.pick opens the chooser with one dialog',
  screencastEl.hidden === false && screencastEl.children.length === 1
  && scRows().length === 2);
check('rows expose the roving tab stop and selected state',
  scDialog().tabIndex === -1
  && scRows()[0].tabIndex === 0 && scRows()[1].tabIndex === -1
  && scRows()[0].getAttribute('aria-selected') === 'true'
  && scRows()[1].getAttribute('aria-selected') === 'false'
  && document.activeElement === scRows()[0]);

emit({ type: 'screencast.pick', id: 7, selected: 1, sources: [
  { kind: 'output', label: 'DP-1' },
  { kind: 'window', label: 'Terminal' },
] });
check('a redraw moves the selection, focus and roving tab stop to the new row',
  scRows().length === 2
  && scRows()[1].getAttribute('aria-selected') === 'true'
  && scRows()[1].tabIndex === 0
  && document.activeElement === scRows()[1]);

emit({ type: 'screencast.pick', id: 8, selected: 0, sources: [
  { kind: 'output', label: 'DP-1' },
] });
emit({ type: 'screencast.pick.done', id: 7 });
check('a late done for an earlier request leaves the new chooser standing',
  screencastEl.hidden === false && scRows().length === 1);
emit({ type: 'screencast.pick.done', id: 8 });
check('the matching done closes and empties the chooser',
  screencastEl.hidden === true && screencastEl.children.length === 0);

/* --- screencast.js shortcuts picker: rendered list and done -------------- */
emit({ type: 'view.focused', id: 90 });
mark = sent.length;
emit({ type: 'shortcuts.pick', id: 9, app: 'Editor', shortcuts: [
  { trigger: 'Ctrl+Shift+P', description: 'Command palette' },
  { trigger: 'Ctrl+K', description: '' },
] });
const shortcutsDialog = () => screencastEl.children[0];
const shortcutRows = () => (shortcutsDialog()?.querySelector('.screencast-list')?.children ?? [])
  .filter((el) => el._classes.has('screencast-source'));
check('shortcuts.pick opens the chooser with one row per requested chord',
  screencastEl.hidden === false && shortcutRows().length === 2);
check('and renders each chord with its reason, or a fallback when absent',
  shortcutRows()[0].children[0].textContent === 'Ctrl+Shift+P'
  && shortcutRows()[0].children[1].textContent === 'Command palette'
  && shortcutRows()[1].children[0].textContent === 'Ctrl+K'
  && shortcutRows()[1].children[1].textContent === 'no reason given');
check('with the dialog focused for the compositor-owned Enter and Escape',
  document.activeElement === shortcutsDialog());
emit({ type: 'shortcuts.pick.done', id: 9 });
check('shortcuts.pick.done closes and empties the chooser',
  screencastEl.hidden === true && screencastEl.children.length === 0);

console.log(`\n${failures === 0 ? 'PASS' : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
