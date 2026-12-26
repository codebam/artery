/* SPDX-License-Identifier: MIT
 *
 * Tray, tray menu and MPRIS widget hardening in data/shell/bar.js, without a
 * browser or compositor.
 *
 * Loads the real bar.js source into a fresh vm context per test environment
 * with a minimal DOM stub and recording `send` stub, then exercises the real
 * functions: safeImageUrl, applyTray, syncTray, showTrayMenu,
 * positionTrayMenuAt, buildTrayMenuRows, wireTrayItem, wireWidget and
 * syncMprisWidget (plus the play-pause click guard in wireWidget).
 *
 *   node --test tests/js_bar_tray_mpris.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BAR_PATH = path.join(__dirname, '..', 'data', 'shell', 'bar.js');
const BAR_SOURCE = fs.readFileSync(BAR_PATH, 'utf8');

const PRELUDE = `
let trayItems = [];
let trayMenuOpen = null;
let mprisPlayer = null;
`;

const EXPORTS = `
;globalThis.__bar = {
  safeImageUrl, applyTray, syncTray, showTrayMenu, closeTrayMenu,
  positionTrayMenuAt, buildTrayMenuRows, wireTrayItem, wireWidget,
  syncMprisWidget, MAX_TRAY_MENU_DEPTH, MAX_TRAY_MENU_NODES,
  state: {
    get trayMenuOpen() { return trayMenuOpen; },
    set trayMenuOpen(v) { trayMenuOpen = v; },
    get trayItems() { return trayItems; },
    set trayItems(v) { trayItems = v; },
    get mprisPlayer() { return mprisPlayer; },
    set mprisPlayer(v) { mprisPlayer = v; },
  },
};
`;

/* Structured-clone JSON for comparing vm-realm plain message objects against
 * host-realm literals (their Object.prototype identities differ). */
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeStyle() {
  return {
    setProperty(name, value) { this[name] = String(value); },
    getPropertyValue(name) { return this[name] ?? ''; },
    removeProperty(name) { delete this[name]; },
  };
}

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.id = '';
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = makeStyle();
    this.attributes = new Map();
    this.listeners = {};
    this.hidden = false;
    this.title = '';
    this.src = '';
    this.textContent = '';
    this.tabIndex = 0;
    this._classes = new Set();
    this._rect = { left: 0, top: 0, width: 24, height: 24 };
  }

  get parentElement() { return this.parentNode; }

  get className() { return [...this._classes].join(' '); }
  set className(value) {
    this._classes = new Set(String(value).split(/\s+/).filter(Boolean));
  }

  get classList() {
    const self = this;
    return {
      add: (...names) => names.forEach((n) => self._classes.add(n)),
      remove: (...names) => names.forEach((n) => self._classes.delete(n)),
      contains: (name) => self._classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !self._classes.has(name) : !!force;
        if (on) self._classes.add(name);
        else self._classes.delete(name);
        return on;
      },
    };
  }

  setAttribute(name, value) {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === 'src') this.src = str;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) { return this.attributes.has(name); }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'src') this.src = '';
  }

  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.children.push(node);
    }
  }

  appendChild(node) { this.append(node); return node; }

  removeChild(node) {
    const idx = this.children.indexOf(node);
    if (idx !== -1) this.children.splice(idx, 1);
    if (node.parentNode === this) node.parentNode = null;
    return node;
  }

  replaceChildren(...nodes) {
    for (const child of this.children) {
      if (child.parentNode === this) child.parentNode = null;
    }
    this.children = [];
    this.append(...nodes);
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }

  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
  }

  fire(type, props = {}) {
    const event = {
      type,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      ...props,
    };
    for (const fn of [...(this.listeners[type] || [])]) fn(event);
    return event;
  }

  click() { return this.fire('click'); }

  getBoundingClientRect() {
    const { left, top, width, height } = this._rect;
    return { left, top, width, height, right: left + width, bottom: top + height };
  }

  querySelector(selector) {
    if (selector.startsWith('.')) {
      const cls = selector.slice(1);
      for (const child of this.children) {
        if (child.classList.contains(cls)) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
    }
    return null;
  }
}

function findAllByClass(root, cls, out = []) {
  for (const child of root.children) {
    if (child.classList.contains(cls)) out.push(child);
    findAllByClass(child, cls, out);
  }
  return out;
}

function collectRoles(root, out = []) {
  for (const child of root.children) {
    out.push({ el: child, role: child.getAttribute('role') });
    collectRoles(child, out);
  }
  return out;
}

/* Mirrors state.js snapI32 and commands.js shQuote so position and shell
 * command assertions exercise bar.js against the real helper contracts. */
function snapI32(value) {
  if (!Number.isFinite(value)) return null;
  const clamped = Math.max(-2147483648, Math.min(2147483647, Math.round(value)));
  return clamped === 0 ? 0 : clamped;
}

function shQuote(word) {
  return `'${String(word).replace(/\u0000/g, '').replace(/'/g, "'\\''")}'`;
}

function makeEnv({ withOutput = true } = {}) {
  const sent = [];
  const overlays = new Map();
  const trayMenuEl = new El('div');
  trayMenuEl.id = 'tray-menu';
  trayMenuEl.setAttribute('role', 'menu');
  trayMenuEl.setAttribute('aria-label', 'Tray menu');
  trayMenuEl.hidden = true;

  const outputs = new Map();
  if (withOutput) {
    const trayContainer = new El('div');
    trayContainer.className = 'tray';
    const barEl = new El('div');
    barEl.append(trayContainer);
    const output = {
      el: new El('div'),
      barEl,
      modules: { tray: trayContainer },
    };
    output.el._rect = { left: 0, top: 0, width: 1920, height: 1080 };
    outputs.set('DP-1', output);
  }

  const sandbox = {
    console,
    URL,
    outputs,
    focusedId: null,
    views: new Map(),
    trayMenuEl,
    send: (msg) => { sent.push(msg); },
    setOverlay: (name, el) => { overlays.set(name, el); },
    snapI32,
    shQuote,
    keyNavRowEl: (el, label, role = 'option') => {
      el.tabIndex = -1;
      if (role) el.setAttribute('role', role);
      if (label) el.setAttribute('aria-label', label);
      return el;
    },
    keyNavOpen: () => {},
    keyNavClose: () => {},
    keyNavRefresh: () => {},
    keyNavRows: () => [],
    keyNavSelect: () => {},
    keyNavIndex: () => 0,
    keyNavRow: () => null,
    bindKeyNav: () => {},
    document: {
      createElement: (tag) => new El(tag),
      getElementById: (id) => (id === 'tray-menu' ? trayMenuEl : null),
    },
  };

  const context = vm.createContext(sandbox);
  vm.runInContext(`${PRELUDE}\n${BAR_SOURCE}\n${EXPORTS}\n`, context, {
    filename: 'data/shell/bar.js',
  });
  const api = sandbox.__bar;
  return { ...api, api, state: api.state, trayMenuEl, outputs, sent, overlays };
}

/* ------------------------------------------------------------------------ */
/* safeImageUrl                                                             */
/* ------------------------------------------------------------------------ */

test('safeImageUrl accepts only base64 raster data URLs and clean https URLs', () => {
  const { safeImageUrl } = makeEnv();
  for (const mime of ['png', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'x-icon']) {
    const url = `data:image/${mime};base64,iVBORw0KGgo=`;
    assert.equal(safeImageUrl(url), url, mime);
  }
  assert.equal(safeImageUrl('DATA:IMAGE/PNG;BASE64,AAAA'), 'DATA:IMAGE/PNG;BASE64,AAAA');
  assert.equal(safeImageUrl('  https://example.com/icon.png  '), 'https://example.com/icon.png');
  assert.equal(safeImageUrl('HTTPS://example.com/a.png?q=1#f'), 'HTTPS://example.com/a.png?q=1#f');

  const rejected = [
    'data:image/svg+xml;base64,PHN2Zy8+',
    'data:text/html;base64,PGI+',
    'data:text/plain;base64,QQ==',
    'data:image/png,rawnotbase64',
    'data:image/png;base64,',
    'data:image/png;base64,AA BB',
    'http://example.com/icon.png',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'blob:https://example.com/uuid',
    'ftp://example.com/icon.png',
    'https://user@example.com/icon.png',
    'https://user:pass@example.com/icon.png',
    'https://:pass@example.com/icon.png',
    'https://',
    'not a url',
    '',
    '   ',
    'https://example.com/' + 'a'.repeat(8 * 1024 * 1024),
    null,
    undefined,
    123,
    {},
    ['https://example.com/a.png'],
  ];
  for (const value of rejected) {
    assert.equal(safeImageUrl(value), null, String(value).slice(0, 60));
  }
});

/* ------------------------------------------------------------------------ */
/* applyTray & syncTray                                                     */
/* ------------------------------------------------------------------------ */

test('applyTray closes the menu only when its own item vanishes', () => {
  const env = makeEnv();
  const { applyTray, showTrayMenu, trayMenuEl, state, sent } = env;
  applyTray([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
  showTrayMenu({ id: 'a', x: 10, y: 40, items: [{ id: 1, label: 'Open', enabled: true }] });
  assert.equal(state.trayMenuOpen, 'a');
  assert.equal(trayMenuEl.hidden, false);

  // Unrelated items blinking or leaving do not close the menu.
  applyTray([{ id: 'a', title: 'A updated' }]);
  assert.equal(state.trayMenuOpen, 'a');
  assert.equal(trayMenuEl.hidden, false);
  assert.deepEqual(plain(sent.filter((m) => m.type === 'tray.menu.closed')), []);

  // The menu's own item leaving closes it and notifies the compositor.
  applyTray([{ id: 'b', title: 'B' }]);
  assert.equal(state.trayMenuOpen, null);
  assert.equal(trayMenuEl.hidden, true);
  assert.equal(trayMenuEl.children.length, 0);
  assert.deepEqual(plain(sent.filter((m) => m.type === 'tray.menu.closed')),
    [{ type: 'tray.menu.closed', id: 'a' }]);

  // A non-array snapshot with a menu open also counts as the item vanishing.
  applyTray([{ id: 'b', title: 'B' }]);
  state.trayMenuOpen = 'b';
  trayMenuEl.hidden = false;
  applyTray(null);
  assert.equal(state.trayMenuOpen, null);
  assert.equal(trayMenuEl.hidden, true);
});

test('applyTray with non-array items and no open menu clears the tray safely', () => {
  const { applyTray, outputs, state } = makeEnv();
  applyTray([{ id: 'x', title: 'X' }]);
  const container = outputs.get('DP-1').modules.tray;
  assert.equal(container.children.length, 1);
  applyTray('not a list');
  assert.equal(state.trayItems.length, 0);
  assert.equal(container.children.length, 0);
});

test('syncTray allowlists status classes and skips null/array/non-object items', () => {
  const { syncTray, state, outputs } = makeEnv();
  const output = outputs.get('DP-1');
  const container = output.modules.tray;
  state.trayItems = [
    null,
    ['array item'],
    'string item',
    42,
    { id: 'p', title: 'Passive', status: 'passive' },
    { id: 'n', title: 'Needs', status: 'needs-attention' },
    { id: 'a', title: 'Active', status: 'active' },
    { id: 'bad', title: 'Injected', status: 'evil onclick=alert(1)' },
    { id: 'empty', title: 'Empty', status: '' },
    { id: 'undef', title: 123, icon: 'file:///etc/passwd' },
  ];
  syncTray(output);

  assert.equal(container.children.length, 6);
  const classes = container.children.map((el) => el.className);
  assert.deepEqual(classes, [
    'tray-item passive',
    'tray-item needs-attention',
    'tray-item active',
    'tray-item active',
    'tray-item active',
    'tray-item active',
  ]);

  const numericTitle = container.children[5];
  assert.equal(numericTitle.title, '123');
  assert.equal(numericTitle.dataset.fallback, '1');
  assert.equal(numericTitle._img, undefined);
  assert.equal(numericTitle.children.length, 0);

  // A good https icon gets an <img>, and removing it later removes the node.
  state.trayItems = [{ id: 'web', title: 'Web', icon: 'https://example.com/i.png' }];
  syncTray(output);
  assert.equal(container.children.length, 1);
  const img = container.children[0]._img;
  assert.equal(img.src, 'https://example.com/i.png');
  assert.equal(img.parentNode, container.children[0]);

  state.trayItems = [{ id: 'web', title: 'Web', icon: 'javascript:alert(1)' }];
  syncTray(output);
  assert.equal(container.children[0]._img, undefined);
  assert.equal(img.parentNode, null);
  assert.equal(container.children[0].dataset.fallback, 'W');
});

/* ------------------------------------------------------------------------ */
/* showTrayMenu & positionTrayMenuAt                                        */
/* ------------------------------------------------------------------------ */

test('showTrayMenu requires a non-empty string message.id and finite coordinates', () => {
  const noOutputs = makeEnv({ withOutput: false });
  noOutputs.api.showTrayMenu({ id: 'ok', x: 10, y: 20, items: [] });
  assert.equal(noOutputs.trayMenuEl.hidden, true);

  const env = makeEnv();
  for (const id of [undefined, null, '', 123, {}, ['x']]) {
    env.api.showTrayMenu({ id, x: 10, y: 20, items: [] });
    assert.equal(env.trayMenuEl.hidden, true, `id=${String(id)}`);
    assert.equal(env.state.trayMenuOpen, null);
  }
  for (const coords of [{ x: NaN, y: 10 }, { x: 10, y: Infinity }, { x: '10', y: 10 }]) {
    env.api.showTrayMenu({ id: 'ok', ...coords, items: [] });
    assert.equal(env.trayMenuEl.hidden, true);
  }
  assert.equal(env.sent.length, 0);
});

test('showTrayMenu builds a menu role without dialog>menu or nested menu roles', () => {
  const env = makeEnv();
  env.api.showTrayMenu({
    id: 'tray-app',
    x: 40,
    y: 30,
    items: [
      { id: 1, label: 'First', enabled: true },
      { id: 2, label: 'Parent', enabled: true, children: [{ id: 3, label: 'Child', enabled: true }] },
    ],
  });
  const menu = env.trayMenuEl;
  assert.equal(menu.hidden, false);
  assert.equal(env.state.trayMenuOpen, 'tray-app');
  assert.equal(menu.getAttribute('role'), 'menu');
  assert.equal(menu.getAttribute('aria-label'), 'Tray menu');

  const entries = collectRoles(menu);
  assert.ok(entries.every(({ role }) => role !== 'dialog'), 'no role=dialog in subtree');

  // Every menuitem/menuitemcheckbox sits under #tray-menu with no intervening
  // dialog or second menu role.
  const items = entries.filter((e) => e.role && e.role.startsWith('menuitem'));
  assert.ok(items.length >= 3, 'menuitem roles present');
  for (const { el } of items) {
    let node = el.parentNode;
    let sawOuterMenu = false;
    while (node) {
      const role = node.getAttribute('role');
      assert.notEqual(role, 'dialog');
      if (role === 'menu') {
        assert.equal(sawOuterMenu, false, 'nested role=menu found');
        if (node === menu) sawOuterMenu = true;
      }
      node = node.parentNode;
    }
    assert.equal(sawOuterMenu, true);
  }
});

test('positionTrayMenuAt clamps left and top inside monitor bounds', () => {
  const { positionTrayMenuAt, trayMenuEl } = makeEnv();
  const bounds = { left: 0, top: 0, right: 1920, bottom: 1080 };

  positionTrayMenuAt(5000, 5000, bounds);
  assert.equal(trayMenuEl.style.left, '1680px');
  assert.equal(trayMenuEl.style.top, '960px');
  assert.equal(trayMenuEl.style.width, '240px');
  assert.equal(trayMenuEl.style.maxHeight, '120px');

  positionTrayMenuAt(-300, -50, bounds);
  assert.equal(trayMenuEl.style.left, '0px');
  assert.equal(trayMenuEl.style.top, '0px');
  assert.equal(trayMenuEl.style.maxHeight, '1072px');

  positionTrayMenuAt(100.4, 500.4, bounds);
  assert.equal(trayMenuEl.style.left, '100px');
  assert.equal(trayMenuEl.style.top, '500px');
  assert.equal(trayMenuEl.style.maxHeight, '572px');

  const secondMonitor = { left: 1920, top: 200, right: 3840, bottom: 1300 };
  positionTrayMenuAt(0, 0, secondMonitor);
  assert.equal(trayMenuEl.style.left, '1920px');
  assert.equal(trayMenuEl.style.top, '200px');
  positionTrayMenuAt(9999, 9999, secondMonitor);
  assert.equal(trayMenuEl.style.left, '3600px');
  assert.equal(trayMenuEl.style.top, '1180px');
});

/* ------------------------------------------------------------------------ */
/* buildTrayMenuRows                                                        */
/* ------------------------------------------------------------------------ */

test('buildTrayMenuRows caps depth and clamps paddingLeft', () => {
  const { buildTrayMenuRows, trayMenuEl, MAX_TRAY_MENU_DEPTH } = makeEnv();
  const list = trayMenuEl;
  let chain = { id: 100, label: 'leaf' };
  for (let i = 99; i >= 0; i--) chain = { id: i, label: `L${i}`, children: [chain] };

  buildTrayMenuRows(list, [chain], 0);
  const rows = findAllByClass(list, 'tray-menu-row');
  assert.equal(rows.length, MAX_TRAY_MENU_DEPTH + 1);
  const last = rows[rows.length - 1];
  assert.equal(last.style.paddingLeft, '120px');
  assert.equal(last.classList.contains('parent'), false);
  assert.equal(last.getAttribute('aria-haspopup'), null);
  for (const row of rows) {
    if (row.style.paddingLeft !== undefined) {
      assert.ok(parseInt(row.style.paddingLeft, 10) <= 120);
    }
  }

  const deepDirect = new El('div');
  buildTrayMenuRows(deepDirect, [{ id: 1, label: 'direct' }], 999);
  assert.equal(deepDirect.children[0].style.paddingLeft, '120px');

  const negDirect = new El('div');
  buildTrayMenuRows(negDirect, [{ id: 1, label: 'neg' }], -5);
  assert.equal(negDirect.children[0].style.paddingLeft, undefined);
});

test('buildTrayMenuRows enforces the node budget across rows and separators', () => {
  const { buildTrayMenuRows, MAX_TRAY_MENU_NODES } = makeEnv();
  const list = new El('div');
  const items = Array.from({ length: MAX_TRAY_MENU_NODES + 200 }, (_, i) => ({
    id: i, label: `row ${i}`,
  }));
  buildTrayMenuRows(list, items, 0);
  assert.equal(list.children.length, MAX_TRAY_MENU_NODES);

  const sepList = new El('div');
  buildTrayMenuRows(sepList, Array.from({ length: 800 }, () => ({ kind: 'separator' })), 0);
  assert.equal(sepList.children.length, MAX_TRAY_MENU_NODES);
});

test('buildTrayMenuRows ignores string/non-array children and non-array lists', () => {
  const { buildTrayMenuRows } = makeEnv();
  const list = new El('div');
  buildTrayMenuRows(list, [
    { id: 1, label: 'string kids', children: 'abc', enabled: true },
    { id: 2, label: 'object kids', children: { 0: { label: 'x' }, length: 1 }, enabled: true },
    { id: 3, label: 'null kids', children: null, enabled: true },
    null,
    'row string',
    ['row array'],
  ], 0);

  assert.equal(list.children.length, 3);
  for (const row of list.children) {
    assert.equal(row.classList.contains('parent'), false);
    assert.equal(row.getAttribute('aria-haspopup'), null);
  }

  const nonArray = new El('div');
  buildTrayMenuRows(nonArray, 'not an array', 0);
  buildTrayMenuRows(nonArray, null, 0);
  assert.equal(nonArray.children.length, 0);
});

test('buildTrayMenuRows coerces labels to strings', () => {
  const { buildTrayMenuRows } = makeEnv();
  const list = new El('div');
  buildTrayMenuRows(list, [
    { id: 1, label: 42, enabled: true },
    { id: 2, label: null, enabled: true },
    { id: 3, enabled: true },
    { id: 4, label: true, enabled: true },
    { id: 5, label: 7, checked: true, toggle: 'radio', enabled: true },
  ], 0);
  const labels = findAllByClass(list, 'tray-menu-label').map((s) => s.textContent);
  assert.deepEqual(labels, ['42', '', '', 'true', '◉ 7']);
});

/* ------------------------------------------------------------------------ */
/* wireTrayItem & wireWidget wheel and click guards                         */
/* ------------------------------------------------------------------------ */

test('wireTrayItem ignores zero/NaN/infinite wheel deltas and sends signed steps otherwise', () => {
  const { wireTrayItem, sent } = makeEnv();
  const el = new El('button');
  el._tray = { id: 'vol-applet' };
  el._rect = { left: 10.4, top: 20.2, width: 24, height: 22 };
  wireTrayItem(el);

  for (const evt of [
    { deltaX: 0, deltaY: 0 },
    { deltaX: 0, deltaY: NaN },
    { deltaX: NaN, deltaY: 0 },
    { deltaX: 0, deltaY: Infinity },
    { deltaX: -Infinity, deltaY: 0 },
  ]) {
    const e = el.fire('wheel', evt);
    assert.equal(e.defaultPrevented, false);
  }
  assert.equal(sent.length, 0);

  el.fire('wheel', { deltaX: 0, deltaY: -120 });
  el.fire('wheel', { deltaX: 0, deltaY: 120 });
  el.fire('wheel', { deltaX: -40, deltaY: 5 });
  assert.deepEqual(plain(sent), [
    { type: 'tray.scroll', id: 'vol-applet', delta: 1, orientation: 'vertical' },
    { type: 'tray.scroll', id: 'vol-applet', delta: -1, orientation: 'vertical' },
    { type: 'tray.scroll', id: 'vol-applet', delta: 1, orientation: 'horizontal' },
  ]);

  // Primary click activates at the icon's bottom-left edge.
  sent.length = 0;
  el.fire('click');
  assert.deepEqual(plain(sent), [
    { type: 'tray.activate', id: 'vol-applet', button: 'primary', x: 10, y: 42 },
  ]);
});

test('wireWidget ignores zero/NaN wheel deltas on volume, mic and mpris widgets', () => {
  const { wireWidget, sent } = makeEnv();
  const el = new El('span');
  wireWidget(el);

  for (const widget of [{ type: 'volume' }, { type: 'mic' }, { type: 'mpris' }]) {
    el._widget = widget;
    for (const deltaY of [0, NaN, Infinity]) {
      const e = el.fire('wheel', { deltaY });
      assert.equal(e.defaultPrevented, false, `${widget.type} deltaY=${deltaY}`);
    }
  }
  assert.equal(sent.length, 0);

  el._widget = { type: 'volume' };
  el.fire('wheel', { deltaY: -1 });
  el._widget = { type: 'mic' };
  el.fire('wheel', { deltaY: 1 });
  el._widget = { type: 'mpris' };
  el.fire('wheel', { deltaY: -5 });
  el.fire('wheel', { deltaY: 5 });
  assert.deepEqual(plain(sent), [
    { type: 'status.volume', target: 'sink', delta: 5 },
    { type: 'status.volume', target: 'source', delta: -5 },
    { type: 'mpris.control', action: 'previous' },
    { type: 'mpris.control', action: 'next' },
  ]);
});

test('wireWidget uses xdg-open -- for disk and validated https maps URLs for weather', () => {
  const { wireWidget, sent } = makeEnv();
  const el = new El('span');
  wireWidget(el);

  el._widget = { type: 'disk', path: '-rf /tmp/oddball' };
  el.fire('click');
  assert.deepEqual(plain(sent), [
    { type: 'shell.exec', command: `xdg-open -- ${shQuote('-rf /tmp/oddball')}` },
  ]);

  el._widget = { type: 'disk' };
  el.fire('click');
  assert.equal(sent[1].command, `xdg-open -- ${shQuote('/')}`);

  sent.length = 0;
  const loc = 'Paris; touch /tmp/pwned';
  el._widget = { type: 'weather', location: `  ${loc}  ` };
  el.fire('click');
  const expectedHref = new URL(
    `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(loc)}`).href;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'shell.exec');
  assert.equal(sent[0].command, `xdg-open -- ${shQuote(expectedHref)}`);

  // Empty/whitespace location opens nothing.
  sent.length = 0;
  el._widget = { type: 'weather', location: '   ' };
  el.fire('click');
  el._widget = { type: 'weather', location: null };
  el.fire('click');
  assert.equal(sent.length, 0);
});

/* ------------------------------------------------------------------------ */
/* syncMprisWidget & MPRIS play-pause guards                                */
/* ------------------------------------------------------------------------ */

test('syncMprisWidget clears cover src on absent or rejected art and labels buttons', () => {
  const env = makeEnv();
  const el = new El('span');
  env.state.mprisPlayer = {
    status: 'playing',
    art: 'https://example.com/cover.png',
    title: 'Track',
    artist: 'Artist',
    album: 'Album',
    can_pause: true,
    can_play: true,
    can_go_previous: true,
    can_go_next: true,
  };
  env.syncMprisWidget(el);
  const cover = el._mpris.cover;
  assert.equal(cover.src, 'https://example.com/cover.png');
  assert.equal(cover.hidden, false);

  const { previous, play, next } = el._mpris;
  assert.equal(previous.getAttribute('aria-label'), 'Previous track');
  assert.equal(previous.title, 'Previous track');
  assert.equal(play.getAttribute('aria-label'), 'Pause');
  assert.equal(play.title, 'Pause');
  assert.equal(next.getAttribute('aria-label'), 'Next track');
  assert.equal(next.title, 'Next track');

  env.state.mprisPlayer = { ...env.state.mprisPlayer, status: 'paused' };
  env.syncMprisWidget(el);
  assert.equal(play.getAttribute('aria-label'), 'Play');
  assert.equal(play.title, 'Play');

  for (const badArt of [
    undefined,
    null,
    '',
    'file:///tmp/secret.png',
    'http://example.com/plain.png',
    'javascript:alert(1)',
    'https://user:pass@example.com/steal.png',
    'data:image/svg+xml;base64,PHN2Zy8+',
  ]) {
    env.state.mprisPlayer = { ...env.state.mprisPlayer, art: badArt };
    env.syncMprisWidget(el);
    assert.equal(cover.getAttribute('src'), null, `src attr cleared for ${String(badArt)}`);
    assert.equal(cover.src, '', `src property cleared for ${String(badArt)}`);
    assert.equal(cover.hidden, true);
  }

  // Cover comes back when valid art returns.
  env.state.mprisPlayer = { ...env.state.mprisPlayer, art: 'data:image/png;base64,AAAA' };
  env.syncMprisWidget(el);
  assert.equal(cover.src, 'data:image/png;base64,AAAA');
  assert.equal(cover.hidden, false);

  // Null player collapses the widget and drops cached children.
  env.state.mprisPlayer = null;
  env.syncMprisWidget(el);
  assert.equal(el.children.length, 0);
  assert.equal(el._mpris, undefined);
});

test('syncMprisWidget falls back cleanly when both title and id are missing', () => {
  const env = makeEnv();
  const el = new El('span');
  for (const player of [
    { status: 'paused', title: '', id: undefined },
    { status: 'paused', title: null, id: null },
    {},
  ]) {
    env.state.mprisPlayer = player;
    env.syncMprisWidget(el);
    assert.equal(el._mpris.label.textContent, '');
    assert.notEqual(el._mpris.label.textContent, 'undefined');
    assert.equal(el.title, '');
  }

  env.state.mprisPlayer = { status: 'paused', title: '', id: 'firefox', artist: '' };
  env.syncMprisWidget(el);
  assert.equal(el._mpris.label.textContent, 'firefox');

  env.state.mprisPlayer = { status: 'paused', title: '', id: '', artist: 'Streamer' };
  env.syncMprisWidget(el);
  assert.equal(el._mpris.label.textContent, ' — Streamer');
});

test('MPRIS widget click play-pause guards null and incapable players', () => {
  const env = makeEnv();
  const el = new El('span');
  el._widget = { type: 'mpris' };
  env.wireWidget(el);

  const tryClick = (player) => {
    env.sent.length = 0;
    env.state.mprisPlayer = player;
    el.fire('click');
    return plain(env.sent);
  };

  assert.deepEqual(tryClick(null), []);
  assert.deepEqual(tryClick({ status: 'playing', can_pause: false }), []);
  assert.deepEqual(tryClick({ status: 'paused', can_play: false }), []);
  assert.deepEqual(tryClick({ status: 'playing', can_pause: true }),
    [{ type: 'mpris.control', action: 'play-pause' }]);
  assert.deepEqual(tryClick({ status: 'paused', can_play: true }),
    [{ type: 'mpris.control', action: 'play-pause' }]);

  // syncMprisWidget also hides the play button when the toggle is incapable,
  // and its own button click does not bubble into a duplicate command.
  env.state.mprisPlayer = { status: 'playing', can_pause: false };
  env.syncMprisWidget(el);
  assert.equal(el._mpris.play.hidden, true);
  env.state.mprisPlayer = { status: 'paused', can_play: false };
  env.syncMprisWidget(el);
  assert.equal(el._mpris.play.hidden, true);

  env.state.mprisPlayer = { status: 'paused', can_play: true };
  env.syncMprisWidget(el);
  assert.equal(el._mpris.play.hidden, false);
  env.sent.length = 0;
  el._mpris.play.fire('click');
  assert.deepEqual(plain(env.sent), [{ type: 'mpris.control', action: 'play-pause' }]);
});
