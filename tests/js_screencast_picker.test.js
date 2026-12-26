/* SPDX-License-Identifier: MIT
 *
 * Screen-share / remote-control / shortcut chooser unit tests, without a browser.
 *
 * Loads the real data/shell/keys.js (for dockToOutput) and data/shell/screencast.js
 * into fresh vm contexts with a minimal DOM stub and a recording overlay and
 * entrance-animation harness. Only the screencast and shortcuts choosers are
 * exercised (the ANR dialog at the bottom of screencast.js is out of scope).
 *
 *   node tests/js_screencast_picker.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SHELL_DIR = path.join(__dirname, '..', 'data', 'shell');
const KEYS_SOURCE = fs.readFileSync(path.join(SHELL_DIR, 'keys.js'), 'utf8');
const SCREENCAST_SOURCE = fs.readFileSync(path.join(SHELL_DIR, 'screencast.js'), 'utf8');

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
  constructor(tag, doc) {
    this.tagName = String(tag);
    this.ownerDocument = doc;
    this.id = '';
    this.tabIndex = ['button', 'input', 'select', 'textarea'].includes(this.tagName) ? 0 : -1;
    this.hidden = false;
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.style = makeStyle();
    this.dataset = {};
    this.attrs = {};
    this.listeners = {};
    this._classes = new Set();
    this._text = '';
    this._focused = false;
    this._connected = false;
    this._scrollCalls = [];
  }

  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }

  set textContent(value) {
    this._text = String(value ?? '');
    this.replaceChildren();
  }

  get className() { return [...this._classes].join(' '); }
  set className(v) {
    this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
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

  get isConnected() {
    for (let node = this; node; node = node.parentElement) {
      if (node._connected) return true;
    }
    return false;
  }

  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name === 'id') this.id = String(value);
  }

  getAttribute(name) {
    if (name === 'id' && this.id) return this.id;
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }

  removeAttribute(name) { delete this.attrs[name]; }

  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentElement) node.parentElement.remove(node);
      node.parentElement = this;
      node.parentNode = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes) {
    for (const child of this.children) {
      child.parentElement = null;
      child.parentNode = null;
    }
    this.children = [];
    this.append(...nodes);
  }

  remove() {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    parent.children = parent.children.filter((c) => c !== this);
    this.parentElement = null;
    this.parentNode = null;
  }

  focus() {
    const doc = this.ownerDocument;
    if (doc.activeElement && doc.activeElement !== this) doc.activeElement._focused = false;
    doc.activeElement = this;
    this._focused = true;
    this.focusedWhileConnected = this.isConnected;
  }

  scrollIntoView(opts) { this._scrollCalls.push(opts); }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }

  _matches(sel) {
    if (sel.startsWith('.')) {
      return sel.slice(1).split('.').every((c) => this._classes.has(c));
    }
    return this.tagName === sel;
  }

  querySelectorAll(sel) {
    const out = [];
    const walk = (el) => {
      for (const child of el.children) {
        if (child._matches(sel)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
}

function makeEnv() {
  const sent = [];
  const overlays = new Map();
  const inAnims = [];
  const doc = {
    activeElement: null,
    createElement: (tag) => new El(tag, doc),
    getElementById: (id) => doc._byId[id] ?? null,
    _byId: Object.create(null),
  };
  doc.body = new El('body', doc);
  doc.body._connected = true;

  const screencastEl = new El('div', doc);
  screencastEl.id = 'screencast';
  screencastEl.hidden = true;
  const sentinel = new El('div', doc);
  sentinel.id = 'sibling-sentinel';
  doc.body.append(screencastEl, sentinel);
  doc._byId.screencast = screencastEl;

  const sandbox = {
    console,
    document: doc,
    send: (msg) => { sent.push(msg); },
    setOverlay: (name, target) => { overlays.set(name, target); },
    animateScreencastIn: (dialog, rows) => { inAnims.push({ dialog, rows }); },
    focusedId: null,
    views: new Map(),
    outputs: new Map([['DP-1', {
      name: 'DP-1', rect: { x: 10, y: 20, width: 1920, height: 1080 },
    }]]),
    activeOutputName: () => 'DP-1',
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(`
    var screencastEl = document.getElementById('screencast');
    var anrEl = document.createElement('div');
  `, ctx);
  vm.runInContext(KEYS_SOURCE, ctx);
  vm.runInContext(SCREENCAST_SOURCE, ctx);

  const dialog = () => screencastEl.children[0] ?? null;
  const title = () => dialog()?.querySelector('.screencast-title')?.textContent ?? null;
  const help = () => dialog()?.querySelector('.screencast-help')?.textContent ?? null;
  const grant = () => dialog()?.querySelector('.screencast-devices')?.textContent ?? null;
  const keyHint = () => dialog()?.querySelector('.screencast-keys')?.textContent ?? null;
  const sourceRows = () => dialog()?.querySelectorAll('.screencast-source') ?? [];

  return {
    ctx, doc, sent, overlays, inAnims, screencastEl, sentinel, dialog, title, help, grant, keyHint,
    sourceRows, evalIn: (expr) => vm.runInContext(expr, ctx),
  };
}

test('listPhrase joins 0, 1, 2 and 3+ words as a spoken sentence', () => {
  const { ctx } = makeEnv();
  assert.equal(ctx.listPhrase([]), '');
  assert.equal(ctx.listPhrase(['keyboard']), 'keyboard');
  assert.equal(ctx.listPhrase(['keyboard', 'mouse']), 'keyboard and mouse');
  assert.equal(ctx.listPhrase(['keyboard', 'mouse', 'touch']), 'keyboard, mouse and touch');
  assert.equal(ctx.listPhrase(['a', 'b', 'c', 'd']), 'a, b, c and d');
});

test('markScreencastDialog wires dialog role, ids, labelledby and describedby', () => {
  const { ctx, doc } = makeEnv();
  const dialog = doc.createElement('div');
  const title = doc.createElement('div');
  const help = doc.createElement('div');
  ctx.markScreencastDialog(dialog, title, help);

  assert.equal(dialog.getAttribute('role'), 'dialog');
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  assert.equal(dialog.tabIndex, -1);
  assert.equal(title.id, 'screencast-title');
  assert.equal(help.id, 'screencast-help');
  assert.equal(dialog.getAttribute('aria-labelledby'), 'screencast-title');
  assert.equal(dialog.getAttribute('aria-describedby'), 'screencast-help');
});

test('markScreencastSource sets role, aria-selected and roving tabIndex', () => {
  const { ctx, doc } = makeEnv();
  const rows = [0, 1, 2].map(() => doc.createElement('div'));
  rows.forEach((row, i) => ctx.markScreencastSource(row, i, 1));

  assert.equal(rows[1].getAttribute('role'), 'option');
  assert.equal(rows[1].getAttribute('aria-selected'), 'true');
  assert.equal(rows[1].tabIndex, 0);
  assert.ok(rows[1].classList.contains('selected'));

  for (const i of [0, 2]) {
    assert.equal(rows[i].getAttribute('role'), 'option');
    assert.equal(rows[i].getAttribute('aria-selected'), 'false');
    assert.equal(rows[i].tabIndex, -1);
    assert.equal(rows[i].classList.contains('selected'), false);
  }

  /* selected: -1 -> every row unselected with no Tab stop. */
  const none = doc.createElement('div');
  ctx.markScreencastSource(none, 0, -1);
  assert.equal(none.getAttribute('aria-selected'), 'false');
  assert.equal(none.tabIndex, -1);
});

test('show/hide id gating, single-child sibling clear and overlay reporting', () => {
  const env = makeEnv();
  const { ctx, screencastEl, sentinel, doc, overlays, inAnims } = env;

  ctx.showScreencastPicker({ id: 10, sources: [{ kind: 'output', label: 'DP-1' }], selected: 0 });
  assert.equal(screencastEl.hidden, false);
  assert.equal(screencastEl.children.length, 1);
  assert.equal(env.evalIn('screencastPickId'), 10);
  assert.equal(overlays.get('screencast'), screencastEl.children[0]);
  assert.equal(inAnims.length, 1); // entrance plays once on first appearance

  /* Compositor re-sends whole list on each arrow: rebuilt, never stacked. */
  ctx.showScreencastPicker({
    id: 10,
    sources: [{ kind: 'output', label: 'DP-1' }, { kind: 'output', label: 'HDMI-A-1' }],
    selected: 1,
  });
  assert.equal(screencastEl.children.length, 1);
  assert.equal(inAnims.length, 1); // no entrance replay on redraw

  /* Late done for another id must not take down the chooser on screen. */
  ctx.hideScreencastPicker(99);
  assert.equal(screencastEl.hidden, false);
  assert.equal(env.evalIn('screencastPickId'), 10);
  assert.equal(screencastEl.children.length, 1);

  /* A newer request replaces the old; late hide for old id is ignored. */
  ctx.showScreencastPicker({ id: 11, sources: [], selected: 0 });
  assert.equal(env.evalIn('screencastPickId'), 11);
  ctx.hideScreencastPicker(10);
  assert.equal(screencastEl.hidden, false);
  assert.equal(env.evalIn('screencastPickId'), 11);
  assert.equal(screencastEl.children.length, 1);

  ctx.hideScreencastPicker(11);
  assert.equal(screencastEl.hidden, true);
  assert.equal(screencastEl.children.length, 0);
  assert.equal(env.evalIn('screencastPick'), null);
  assert.equal(env.evalIn('screencastPickId'), 0);
  assert.equal(overlays.get('screencast'), null);

  /* Undefined id hides unconditionally. */
  ctx.showScreencastPicker({ id: 12, sources: [], selected: 0 });
  ctx.hideScreencastPicker();
  assert.equal(screencastEl.hidden, true);

  /* Only #screencast's children are replaced: sibling elements stay put. */
  assert.equal(doc.body.children.length, 2);
  assert.equal(doc.body.children[1], sentinel);
  assert.equal(env.inAnims.every((a) => Array.isArray(a.rows)), true);
});

test('cursorOnly vs remote vs inputCapture vs plain share copy and hints', () => {
  const env = makeEnv();
  const { ctx, title, help, grant, keyHint, sourceRows, dialog } = env;

  /* Plain ScreenCast share (no devices, or empty devices). */
  ctx.showScreencastPicker({ id: 1, devices: [], sources: [{ kind: 'output', label: 'DP-1' }], selected: 0 });
  assert.equal(title(), 'Share your screen');
  assert.equal(help(), 'An application is asking for a picture of this desktop.');
  assert.equal(grant(), null);
  assert.equal(keyHint(), 'Enter share · Esc cancel');
  assert.equal(dialog().querySelector('.screencast-list').getAttribute('role'), 'listbox');

  ctx.showScreencastPicker({
    id: 1, devices: [], selected: 0,
    sources: [{ kind: 'output', label: 'DP-1' }, { kind: 'window', label: 'Term' }],
  });
  assert.equal(keyHint(), '↑↓ choose · Enter share · Esc cancel');

  /* Remote desktop, pointer only. */
  ctx.showScreencastPicker({ id: 2, devices: ['mouse'], sources: [], selected: 0 });
  assert.equal(title(), 'Let an application control the cursor');
  assert.equal(help(), 'An application is asking to move and click the pointer on this desktop.');
  assert.equal(grant(), 'It would be able to use the mouse.');
  assert.equal(keyHint(), 'Enter allow · Esc cancel');

  ctx.showScreencastPicker({
    id: 2, devices: ['mouse'], selected: 0,
    sources: [{ kind: 'output', label: 'DP-1' }, { kind: 'output', label: 'DP-2' }],
  });
  assert.equal(keyHint(), '↑↓ choose · Enter allow · Esc cancel');

  /* Remote desktop, multiple devices and picture sources. */
  ctx.showScreencastPicker({
    id: 3, devices: ['keyboard', 'mouse', 'touch'], selected: 0,
    sources: [{ kind: 'output', label: 'DP-1' }, { kind: 'output', label: 'DP-2' }],
  });
  assert.equal(title(), 'Let an application control this computer');
  assert.equal(help(), 'An application is asking to use this desktop as if it were sitting here.');
  assert.equal(grant(), 'It would be able to use the keyboard, mouse and touch.');
  const helps = dialog().querySelectorAll('.screencast-help').map((el) => el.textContent);
  assert.ok(helps.includes('It would also see:'));
  assert.equal(keyHint(), '↑↓ choose · Enter allow · Esc cancel');

  /* Input capture barrier consent (both alone and with devices). */
  ctx.showScreencastPicker({ id: 4, purpose: 'input-capture', devices: ['keyboard'], sources: [], selected: 0 });
  assert.equal(title(), 'Let an application capture your input');
  assert.equal(help(), 'Local keyboard and pointer events would be sent to the application after you cross one of its screen-edge barriers.');
  assert.equal(grant(), 'It would receive events from the keyboard. Press Ctrl+Alt+Escape to stop capture.');
  assert.equal(keyHint(), 'Enter allow · Esc cancel');

  /* inputCapture takes precedence over cursorOnly in title and grant. */
  ctx.showScreencastPicker({ id: 5, purpose: 'input-capture', devices: ['mouse'], sources: [], selected: 0 });
  assert.equal(title(), 'Let an application capture your input');
  assert.equal(grant(), 'It would receive events from the mouse. Press Ctrl+Alt+Escape to stop capture.');

  assert.equal(sourceRows().length, 0);
});

test('unnamed source fallbacks, roving rows, focus and scrollIntoView of selected', () => {
  const env = makeEnv();
  const { ctx, sourceRows, doc, screencastEl } = env;

  ctx.showScreencastPicker({
    id: 7,
    selected: 2,
    sources: [
      { kind: 'output', label: '' },
      { kind: 'window', label: '' },
      { kind: 'window', label: 'Terminal', detail: 'foot' },
      { kind: 'other-kind', label: '' },
    ],
  });

  const rows = sourceRows();
  assert.equal(rows.length, 4);
  const labels = rows.map((r) => r.querySelector('.screencast-label').textContent);
  assert.deepEqual(labels, ['a monitor', 'an untitled window', 'Terminal', 'something to share']);
  assert.equal(rows[0].dataset.kind, 'output');
  assert.equal(rows[1].dataset.kind, 'window');
  assert.deepEqual(rows.map((r) => r.querySelector('.screencast-detail')?.textContent ?? null),
    [null, null, 'foot', null]);

  /* Roving tabindex and aria-selected match the selected row. */
  assert.deepEqual(rows.map((r) => r.tabIndex), [-1, -1, 0, -1]);
  assert.deepEqual(rows.map((r) => r.getAttribute('aria-selected')), ['false', 'false', 'true', 'false']);

  /* Focus went to the selected row after it was attached, and it scrolled into view. */
  assert.equal(doc.activeElement, rows[2]);
  assert.equal(rows[2].focusedWhileConnected, true);
  assert.deepEqual(plain(rows[2]._scrollCalls), [{ block: 'nearest' }]);

  /* Docking positioned #screencast over the active output. */
  assert.equal(screencastEl.style.left, '10px');
  assert.equal(screencastEl.style.top, '20px');
  assert.equal(screencastEl.style.width, '1920px');
});

test('shortcuts chooser renders plain list, fallback copy, focus and id gating', () => {
  const env = makeEnv();
  const { ctx, screencastEl, dialog, title, help, keyHint, overlays, doc, inAnims } = env;

  ctx.showShortcutsPicker({
    id: 50,
    app: 'org.example.App',
    shortcuts: [
      { trigger: 'Super+F1', description: 'Take screenshot' },
      { trigger: '', description: '' },
    ],
  });

  assert.equal(screencastEl.hidden, false);
  assert.equal(screencastEl.children.length, 1);
  assert.equal(title(), 'Give an application a keyboard shortcut');
  assert.equal(help(), 'org.example.App is asking to be told when these keys are pressed, even while you are working in another window.');
  assert.equal(keyHint(), 'Enter allow · Esc cancel');

  const d = dialog();
  assert.equal(d.getAttribute('role'), 'dialog');
  assert.equal(d.getAttribute('aria-labelledby'), 'screencast-title');
  assert.equal(d.getAttribute('aria-describedby'), 'screencast-help');
  assert.equal(d.tabIndex, -1);

  const list = d.querySelector('.screencast-list');
  assert.equal(list.getAttribute('role'), 'list');
  assert.equal(list.getAttribute('aria-label'), 'Shortcuts it would hear');

  const rows = env.sourceRows();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.getAttribute('role'), 'listitem');
    assert.equal(row.dataset.kind, 'shortcut');
    assert.equal(row.getAttribute('aria-selected'), null);
    assert.equal(row.classList.contains('selected'), false);
  }
  assert.deepEqual(rows.map((r) => r.querySelector('.screencast-label').textContent),
    ['Super+F1', 'an unspelled chord']);
  assert.deepEqual(rows.map((r) => r.querySelector('.screencast-detail').textContent),
    ['Take screenshot', 'no reason given']);

  /* Nothing to choose between: focus sits on the dialog itself. */
  assert.equal(doc.activeElement, d);
  assert.equal(d.focusedWhileConnected, true);
  assert.equal(inAnims.length, 1);

  /* Wrong-id hide ignored; matching-id hide clears element and overlay. */
  ctx.hideShortcutsPicker(49);
  assert.equal(screencastEl.hidden, false);
  assert.equal(env.evalIn('shortcutsPickId'), 50);

  ctx.hideShortcutsPicker(50);
  assert.equal(screencastEl.hidden, true);
  assert.equal(screencastEl.children.length, 0);
  assert.equal(env.evalIn('shortcutsPick'), null);
  assert.equal(env.evalIn('shortcutsPickId'), 0);
  assert.equal(overlays.get('screencast'), null);

  /* Unidentified app and empty shortcut list still produce a coherent question. */
  ctx.showShortcutsPicker({ id: 51, app: '', shortcuts: [] });
  assert.ok(help().startsWith('An unidentified application is asking to be told when these keys are pressed'));
  assert.equal(env.sourceRows().length, 0);
  assert.equal(doc.activeElement, dialog());
});
