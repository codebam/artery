/* SPDX-License-Identifier: MIT
 *
 * Clipboard history picker unit tests, without a browser or compositor.
 *
 * Loads the real data/shell/keys.js and data/shell/clipboard.js into fresh vm
 * contexts backed by a minimal DOM stub (with real bubbling and propagation
 * control, so field-level Space stopPropagation and dialog-level key bindings
 * are exercised honestly), then drives the picker with real input, keydown and
 * click events and checks what it draws and sends.
 *
 *   node tests/js_clipboard_picker.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SHELL_DIR = path.join(__dirname, '..', 'data', 'shell');
const KEYS_SOURCE = fs.readFileSync(path.join(SHELL_DIR, 'keys.js'), 'utf8');
const CLIPBOARD_SOURCE = fs.readFileSync(path.join(SHELL_DIR, 'clipboard.js'), 'utf8');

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
    this.type = '';
    this.placeholder = '';
    this.src = '';
    this.alt = '';
    this.value = '';
    this.tabIndex = ['button', 'input', 'select', 'textarea'].includes(this.tagName) ? 0 : -1;
    this.disabled = false;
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
    if (doc.activeElement && doc.activeElement !== this) {
      doc.activeElement._focused = false;
    }
    doc.activeElement = this;
    this._focused = true;
    this.focusedWhileConnected = this.isConnected;
  }

  scrollIntoView(opts) { this._scrollCalls.push(opts); }

  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }

  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }

  click() { this.dispatchEvent({ type: 'click' }); }

  dispatchEvent(init) {
    const ev = init;
    if (ev.target === undefined) ev.target = this;
    if (ev.bubbles === undefined) ev.bubbles = true;
    ev.defaultPrevented = Boolean(ev.defaultPrevented);
    ev._stopped = false;
    if (!ev.preventDefault) ev.preventDefault = () => { ev.defaultPrevented = true; };
    if (!ev.stopPropagation) ev.stopPropagation = () => { ev._stopped = true; };
    let node = this;
    while (node) {
      for (const fn of [...(node.listeners[ev.type] ?? [])]) {
        fn(ev);
        if (ev._stopped) break;
      }
      if (ev._stopped || !ev.bubbles) break;
      node = node.parentElement;
    }
    return !ev.defaultPrevented;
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

function clipboardElFooterOnlyKeyRow(env) {
  return env.ctx.keyNavRow('clipboard') === env.clipboardEl.querySelector('.clipboard-clear');
}

function makeEnv() {
  const sent = [];
  const overlays = new Map();
  const doc = {
    activeElement: null,
    createElement: (tag) => new El(tag, doc),
    getElementById: (id) => doc._byId[id] ?? null,
    _byId: Object.create(null),
  };
  doc.body = new El('body', doc);
  doc.body._connected = true;

  const clipboardEl = new El('div', doc);
  clipboardEl.id = 'clipboard';
  clipboardEl.hidden = true;
  doc.body.append(clipboardEl);
  doc._byId.clipboard = clipboardEl;

  const sandbox = {
    console,
    document: doc,
    send: (msg) => { sent.push(msg); },
    setOverlay: (name, target) => { overlays.set(name, target); },
    focusedId: 7,
    views: new Map([[7, { id: 7 }]]),
    outputs: new Map([['DP-1', {
      name: 'DP-1', rect: { x: 100, y: 50, width: 1920, height: 1080 },
    }]]),
    activeOutputName: () => 'DP-1',
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(`
    var clipboardEl = document.getElementById('clipboard');
    let clipboardOpen = false;
    let clipboardEntries = [];
  `, ctx);
  vm.runInContext(KEYS_SOURCE, ctx);
  vm.runInContext(CLIPBOARD_SOURCE, ctx);

  const evalIn = (expr) => vm.runInContext(expr, ctx);
  const input = () => clipboardEl.querySelector('.clipboard-input');
  const rows = () => clipboardEl.querySelectorAll('.clipboard-row');
  const emptyText = () => clipboardEl.querySelector('.clipboard-empty')?.textContent ?? null;
  const press = (target, key, extra = {}) => {
    const ev = { type: 'keydown', key, ...extra };
    target.dispatchEvent(ev);
    return ev;
  };
  const typeFilter = (value) => {
    const field = input();
    field.value = value;
    field.dispatchEvent({ type: 'input' });
  };
  const openWith = (entries) => {
    ctx.applyClipboard(entries);
    ctx.toggleClipboard();
  };

  return {
    ctx, doc, sent, overlays, clipboardEl, evalIn,
    input, rows, emptyText, press, typeFilter, openWith,
  };
}

test('applyClipboard enforces schema and u32 id bounds, 64 items, and 4096 chars', () => {
  const env = makeEnv();
  const { ctx, evalIn, clipboardEl } = env;

  for (const bad of [null, undefined, 'text', 42, { id: 1 }]) {
    ctx.applyClipboard(bad);
    assert.equal(evalIn('clipboardEntries.length'), 0);
  }

  ctx.applyClipboard([
    { id: 0, text: 'zero', extra: 'dropped' },
    { id: -1, text: 'negative' },
    { id: 0x100000000, text: 'too large' },
    { id: 1.5, text: 'fractional' },
    { id: '2', text: 'string id' },
    { id: 3, text: 99 },
    { text: 'no id' },
    null,
    [],
    'row',
    { id: 0xffffffff, text: 'max' },
  ]);
  assert.deepEqual(plain(evalIn('clipboardEntries')), [
    { id: 0, text: 'zero' },
    { id: 0xffffffff, text: 'max' },
  ]);

  const many = Array.from({ length: 70 }, (_, i) => ({ id: i, text: `entry ${i}` }));
  ctx.applyClipboard(many);
  assert.equal(evalIn('clipboardEntries.length'), 64);
  assert.equal(evalIn('clipboardEntries[63].id'), 63);
  assert.equal(evalIn('clipboardEntries[64]'), undefined);

  ctx.applyClipboard([{ id: 1, text: 'a'.repeat(5000) }]);
  assert.equal(evalIn('clipboardEntries[0].text.length'), 4096);
  ctx.applyClipboard([{ id: 1, text: 'b'.repeat(4096) }]);
  assert.equal(evalIn('clipboardEntries[0].text.length'), 4096);

  /* Closed picker is not drawn into; opening draws the kept entries. */
  assert.equal(clipboardEl.children.length, 0);
  assert.equal(clipboardEl.hidden, true);
  ctx.toggleClipboard();
  assert.equal(env.rows().length, 1);
  ctx.closeClipboard();
});

test('clipboardRowText collapses whitespace and tolerates nullish input', () => {
  const { ctx } = makeEnv();
  assert.equal(ctx.clipboardRowText('  alpha\n\t beta \r\n  gamma  '), 'alpha beta gamma');
  assert.equal(ctx.clipboardRowText('line1\nline2'), 'line1 line2');
  assert.equal(ctx.clipboardRowText(''), '');
  assert.equal(ctx.clipboardRowText(null), '');
  assert.equal(ctx.clipboardRowText(undefined), '');
  assert.equal(ctx.clipboardRowText(123), '123');
});

test('clipboardMatches is case-insensitive and matches collapsed row text', () => {
  const { ctx, evalIn, typeFilter, openWith } = makeEnv();
  openWith([{ id: 1, text: 'Hello\nWORLD' }]);
  assert.equal(evalIn('clipboardMatches({ text: "" })'), true);

  typeFilter('HELLO world');
  assert.equal(evalIn("clipboardMatches({ text: 'Hello\\nWORLD' })"), true);
  assert.equal(ctx.clipboardMatches({ text: 'hello\nworld again' }), true);
  assert.equal(ctx.clipboardMatches({ text: 'hello there' }), false);
  assert.equal(ctx.clipboardMatches(null), false);
  assert.equal(ctx.clipboardMatches(undefined), false);
});

test('toggleClipboard requests history and draws dialog with two-step Escape dismiss', () => {
  const env = makeEnv();
  const { ctx, evalIn, clipboardEl, sent, press, input, rows, typeFilter } = env;
  ctx.applyClipboard([
    { id: 1, text: 'alpha' },
    { id: 2, text: 'beta' },
    { id: 3, text: 'gamma' },
  ]);
  ctx.toggleClipboard();

  assert.equal(evalIn('clipboardOpen'), true);
  assert.ok(sent.some((m) => m.type === 'shell.focus'));
  assert.ok(sent.some((m) => m.type === 'clipboard.query'));
  assert.equal(clipboardEl.hidden, false);
  const dialog = clipboardEl.querySelector('.clipboard-dialog');
  assert.equal(dialog.getAttribute('role'), 'dialog');
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  assert.equal(dialog.getAttribute('aria-label'), 'Clipboard history');
  assert.equal(input().getAttribute('role'), 'combobox');
  assert.equal(input().getAttribute('aria-expanded'), 'true');
  assert.equal(rows().length, 3);

  typeFilter('GAM');
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].querySelector('.clipboard-text').textContent, 'gamma');

  /* First Escape clears only the filter and keeps the picker open. */
  const first = press(input(), 'Escape');
  assert.equal(first.defaultPrevented, true);
  assert.equal(evalIn('clipboardFilter'), '');
  assert.equal(input().value, '');
  assert.equal(evalIn('clipboardOpen'), true);
  assert.equal(rows().length, 3);
  assert.equal(env.doc.activeElement, input());

  /* Second Escape, with an empty filter, closes the picker. */
  press(input(), 'Escape');
  assert.equal(evalIn('clipboardOpen'), false);
  assert.equal(clipboardEl.hidden, true);
  assert.equal(clipboardEl.children.length, 0);
  assert.equal(env.overlays.get('clipboard'), null);
  assert.deepEqual(plain(evalIn('keyNavStack')), []);
});

test('empty history vs no-match text, filter selection reset, and closed apply', () => {
  const env = makeEnv();
  const { ctx, evalIn, openWith, typeFilter, rows, press, input, emptyText } = env;
  openWith([
    { id: 10, text: 'apple pie' },
    { id: 20, text: 'banana' },
    { id: 30, text: 'apricot' },
  ]);
  press(input(), 'ArrowDown');
  press(input(), 'ArrowDown');
  assert.equal(ctx.keyNavIndex('clipboard'), 2);
  assert.ok(rows()[2].classList.contains('kbd-here'));

  /* Typing a filter resets the highlight to row 0 of the narrowed list. */
  typeFilter('ap');
  assert.equal(ctx.keyNavIndex('clipboard'), 0);
  assert.equal(rows().length, 2);
  assert.ok(rows()[0].classList.contains('kbd-here'));
  assert.equal(input().getAttribute('aria-activedescendant'), rows()[0].id);

  /* A filter that matches nothing says what found nothing, not empty history.
     The footer "Forget everything" button is then the only kbd-row left (the
     documented reason Enter routes through _keyPaste rather than row click). */
  typeFilter('no-such-item');
  assert.equal(rows().length, 0);
  assert.equal(emptyText(), 'Nothing matches “no-such-item”.');
  assert.equal(clipboardElFooterOnlyKeyRow(env), true);
  const sentBeforeEmptyEnter = env.sent.length;
  press(input(), 'Enter');
  assert.equal(env.sent.length, sentBeforeEmptyEnter); // no paste, no accidental wipe

  /* Clearing the filter with an empty history says nothing was copied yet. */
  ctx.applyClipboard([]);
  typeFilter('');
  assert.equal(emptyText(), 'Nothing copied yet.');

  /* applyClipboard redraws live only while open. */
  ctx.applyClipboard([{ id: 77, text: 'fresh' }]);
  assert.equal(rows().length, 1);
  ctx.closeClipboard();
  ctx.applyClipboard([{ id: 78, text: 'later' }, { id: 79, text: 'newer' }]);
  assert.equal(env.clipboardEl.children.length, 0);
  assert.equal(evalIn('clipboardEntries.length'), 2);
});

test('Space in the filter is allowed rather than pasting; Enter pastes highlighted row', () => {
  const env = makeEnv();
  const { ctx, sent, press, input, rows, openWith } = env;
  openWith([
    { id: 101, text: 'two words' },
    { id: 102, text: 'other' },
  ]);
  press(input(), 'ArrowDown');
  assert.equal(ctx.keyNavIndex('clipboard'), 1);

  const space = press(input(), ' ');
  assert.equal(space.defaultPrevented, false);
  assert.equal(sent.filter((m) => m.type === 'clipboard.paste').length, 0);
  assert.equal(env.evalIn('clipboardOpen'), true);

  /* A multi-word filter containing a space narrows and pastes the right id. */
  input().value = 'two words';
  input().dispatchEvent({ type: 'input' });
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].querySelector('.clipboard-text').textContent, 'two words');

  const enter = press(input(), 'Enter');
  assert.equal(enter.defaultPrevented, true);
  assert.deepEqual(plain(sent.filter((m) => m.type === 'clipboard.paste')), [
    { type: 'clipboard.paste', id: 101 },
  ]);
  assert.equal(env.evalIn('clipboardOpen'), false);
});

test('Delete and Backspace in input guard; forget, forget-all and paste IPC payloads', () => {
  const env = makeEnv();
  const { ctx, sent, press, input, rows, openWith } = env;
  openWith([
    { id: 5, text: 'first' },
    { id: 6, text: 'second' },
  ]);

  /* Backspace edits the filter: it is never read as "forget this entry". */
  const backspace = press(input(), 'Backspace');
  assert.equal(backspace.defaultPrevented, false);
  assert.equal(sent.filter((m) => m.type === 'clipboard.forget').length, 0);

  /* Delete forgets only the highlighted entry, exactly once, and stays open. */
  const del = press(input(), 'Delete');
  assert.equal(del.defaultPrevented, true);
  assert.deepEqual(plain(sent.filter((m) => m.type === 'clipboard.forget')), [
    { type: 'clipboard.forget', id: 5 },
  ]);
  assert.equal(env.evalIn('clipboardOpen'), true);

  /* Clicking the ✕ span forgets that id without pasting or closing. */
  sent.length = 0;
  const forgetSpan = rows()[1].querySelector('.clipboard-forget');
  forgetSpan.dispatchEvent({ type: 'click' });
  assert.deepEqual(plain(sent), [{ type: 'clipboard.forget', id: 6 }]);
  assert.equal(env.evalIn('clipboardOpen'), true);

  /* Clicking elsewhere on the row pastes that id (original id, not text) and closes. */
  sent.length = 0;
  rows()[0].querySelector('.clipboard-text').dispatchEvent({ type: 'click' });
  assert.deepEqual(plain(sent.filter((m) => m.type === 'clipboard.paste')), [
    { type: 'clipboard.paste', id: 5 },
  ]);
  assert.equal(env.evalIn('clipboardOpen'), false);

  /* Footer "Forget everything" sends clipboard.forget with no id field. */
  ctx.toggleClipboard();
  sent.length = 0;
  env.clipboardEl.querySelector('.clipboard-clear').dispatchEvent({ type: 'click' });
  assert.equal(sent.length, 1);
  assert.deepEqual(plain(sent), [{ type: 'clipboard.forget' }]);
  assert.equal('id' in sent[0], false);
  assert.equal(env.evalIn('clipboardOpen'), true);
});

test('multi-line entry draws collapsed text while paste keeps original id', () => {
  const env = makeEnv();
  env.openWith([{ id: 9001, text: 'first line\n\nsecond\tline' }]);
  assert.equal(env.rows()[0].querySelector('.clipboard-text').textContent, 'first line second line');
  env.rows()[0].dispatchEvent({ type: 'click' });
  assert.deepEqual(plain(env.sent.filter((m) => m.type === 'clipboard.paste')), [
    { type: 'clipboard.paste', id: 9001 },
  ]);
});
