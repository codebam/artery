/* SPDX-License-Identifier: MIT
 *
 * keys.js chord, stack, navigation, field-Tab and docking unit tests.
 *
 * Runs the real data/shell/keys.js in fresh vm contexts backed by a minimal
 * DOM stub with event bubbling, focus tracking and a recording `send` stub.
 *
 *   node tests/js_keys_navigation.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'data', 'shell', 'keys.js'), 'utf8');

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
    this._clicks = 0;
  }

  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v ?? ''); }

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
  }

  scrollIntoView(opts) { this._scrollCalls.push(opts); }

  click() { this._clicks += 1; this.dispatchEvent({ type: 'click' }); }

  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }

  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }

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
}

function makeEnv({ focusedId = null, views = [], outputs = [], activeOutput = null } = {}) {
  const sent = [];
  const doc = {
    activeElement: null,
    createElement: (tag) => new El(tag, doc),
  };
  doc.body = new El('body', doc);
  doc.body._connected = true;

  const viewMap = new Map(views.map((id) => [id, { id }]));
  const outputMap = new Map(outputs.map((o) => [o.name, o]));

  const sandbox = {
    console,
    document: doc,
    send: (msg) => { sent.push(msg); },
    focusedId,
    views: viewMap,
    outputs: outputMap,
    activeOutputName: () => activeOutput,
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(SOURCE, ctx);
  const evalIn = (expr) => vm.runInContext(expr, ctx);

  /* Build a detached-or-attached list of rows marked with keyNavRowEl. */
  const makeRows = (specs) => {
    const root = new El('div', doc);
    doc.body.append(root);
    const rows = specs.map((spec) => {
      const row = new El(spec.tag ?? 'div', doc);
      ctx.keyNavRowEl(row, spec.label ?? '', spec.role === undefined ? 'option' : spec.role);
      if (spec.classes) row.className = `${row.className} ${spec.classes}`.trim();
      if (spec.hidden) row.hidden = true;
      root.append(row);
      return row;
    });
    return { root, rows };
  };

  const press = (target, key, extra = {}) => {
    const ev = { type: 'keydown', key, ...extra };
    target.dispatchEvent(ev);
    return ev;
  };

  return { ctx, doc, sent, evalIn, viewMap, outputMap, makeRows, press };
}

test('normalizeChord orders modifiers, aliases Super/Mod4/Meta, dedups and keeps key case', () => {
  const { ctx } = makeEnv();

  assert.equal(ctx.normalizeChord('Shift+Ctrl+Tab'), 'Ctrl+Shift+Tab');
  assert.equal(ctx.normalizeChord('alt + shift + ctrl + super + x'), 'Mod4+Ctrl+Shift+Alt+x');
  assert.equal(ctx.normalizeChord('alt + shift + ctrl + super + X'), 'Mod4+Ctrl+Shift+Alt+X');
  for (const alias of ['Super', 'super', 'Mod4', 'mod4', 'Command', 'Win', 'Meta', 'meta']) {
    assert.equal(ctx.normalizeChord(`${alias}+d`), 'Mod4+d', alias);
  }
  /* Browser Meta spelling folds to Mod4 in strings and on live events. */
  assert.equal(ctx.normalizeChord('Meta+d'), 'Mod4+d');
  assert.equal(ctx.chordsEqual('Meta+d', 'Super+d'), true);
  assert.equal(ctx.normalizeChord({ metaKey: true, key: 'd' }), 'Mod4+d');
  assert.equal(ctx.chordsEqual({ metaKey: true, key: 'd' }, 'Meta+d'), true);
  assert.equal(ctx.chordsEqual({ metaKey: true, key: 'd' }, 'Mod4+d'), true);
  assert.equal(ctx.normalizeChord('Ctrl+Control+ctrl+a'), 'Ctrl+a');
  assert.equal(ctx.normalizeChord('Control+Escape'), 'Ctrl+Escape');
  assert.equal(ctx.normalizeChord('Mod4 + '), 'Mod4');
  assert.equal(ctx.normalizeChord('Escape'), 'Escape');

  /* Live event objects read boolean flags and keep e.key verbatim. */
  assert.equal(ctx.normalizeChord({ metaKey: true, key: 'k' }), 'Mod4+k');
  assert.equal(ctx.normalizeChord({ altKey: true, ctrlKey: true, shiftKey: true, metaKey: true, key: 'K' }),
    'Mod4+Ctrl+Shift+Alt+K');
  assert.equal(ctx.normalizeChord({ shiftKey: true, key: 'G' }), 'Shift+G');
  assert.equal(ctx.normalizeChord({ ctrlKey: true }), 'Ctrl');
  assert.equal(ctx.normalizeChord({}), '');

  for (const bad of ['', null, undefined, 123, true]) {
    assert.equal(ctx.normalizeChord(bad), '');
  }
});

test('chordsEqual and isKeyChord compare chord sets and require bare keys unmodified', () => {
  const { ctx } = makeEnv();

  assert.equal(ctx.chordsEqual('Shift+Ctrl+x', 'Ctrl+Shift+x'), true);
  assert.equal(ctx.chordsEqual({ metaKey: true, key: 'd' }, 'Super+d'), true);
  assert.equal(ctx.chordsEqual({ ctrlKey: true, key: 'Escape' }, 'Escape'), false);
  assert.equal(ctx.chordsEqual('Ctrl+a', 'Ctrl+Shift+a'), false);
  assert.equal(ctx.chordsEqual('', ''), false); // empty chord never matches
  assert.equal(ctx.chordsEqual('', 'Ctrl'), false);

  assert.equal(ctx.isKeyChord({ key: 'Escape' }, 'Escape'), true);
  assert.equal(ctx.isKeyChord({ key: 'Escape', ctrlKey: true }, 'Escape'), false);
  assert.equal(ctx.isKeyChord({ key: 'ArrowDown', shiftKey: true, ctrlKey: true }, 'Shift+Ctrl+ArrowDown'), true);
  assert.equal(ctx.isKeyChord(null, 'Escape'), false);
  assert.equal(ctx.isKeyChord({ key: 'a' }, ''), false);
  assert.equal(ctx.isKeyChord({ key: 'a' }, undefined), false);
});

test('isRepeatKeydown and keyNavKey swallow auto-repeat without moving or activating', () => {
  const env = makeEnv();
  const { ctx, makeRows } = env;
  assert.equal(ctx.isRepeatKeydown({ repeat: true }), true);
  assert.equal(ctx.isRepeatKeydown({ repeat: false }), false);
  assert.equal(ctx.isRepeatKeydown({}), false);
  assert.equal(ctx.isRepeatKeydown(null), false);
  assert.equal(ctx.isRepeatKeydown(undefined), false);

  const { root, rows } = makeRows([{}, {}, {}]);
  let dismissed = 0;
  let activated = 0;
  ctx.keyNavOpen('nav');
  ctx.bindKeyNav('nav', root, {
    dismiss: () => { dismissed += 1; },
    activate: () => { activated += 1; },
  });

  for (const key of ['ArrowDown', 'Enter', ' ', 'Escape']) {
    const ev = env.press(rows[0], key, { repeat: true });
    assert.equal(ev.defaultPrevented, true, `repeat ${key} consumed`);
  }
  assert.equal(ctx.keyNavIndex('nav'), 0);
  assert.equal(dismissed, 0);
  assert.equal(activated, 0);

  env.press(rows[0], 'ArrowDown');
  assert.equal(ctx.keyNavIndex('nav'), 1);
});

test('keyNavStack topmost Escape gating and reopen moves to top without duplicates', () => {
  const env = makeEnv();
  const { ctx, makeRows, press } = env;
  const a = makeRows([{}]);
  const b = makeRows([{}]);
  let dismissA = 0;
  let dismissB = 0;
  ctx.bindKeyNav('A', a.root, { dismiss: () => { dismissA += 1; } });
  ctx.bindKeyNav('B', b.root, { dismiss: () => { dismissB += 1; } });

  ctx.keyNavOpen('A');
  ctx.keyNavOpen('B');
  assert.equal(ctx.keyNavTop(), 'B');
  assert.deepEqual(plain(evalInStack(ctx)), ['A', 'B']);

  /* Escape on a non-topmost surface is ignored; topmost Escape dismisses. */
  const evA = press(a.root, 'Escape');
  assert.equal(dismissA, 0);
  assert.equal(evA.defaultPrevented, false); // returned before preventDefault
  ctx.keyNavKey('A', { key: 'Escape' });
  assert.equal(dismissA, 0);

  press(b.root, 'Escape');
  assert.equal(dismissB, 1);
  assert.equal(dismissA, 0);

  /* Reopening A moves it to the top rather than listing it twice. */
  ctx.keyNavOpen('A');
  assert.equal(ctx.keyNavTop(), 'A');
  assert.deepEqual(plain(evalInStack(ctx)), ['B', 'A']);
  ctx.keyNavKey('B', { key: 'Escape' });
  assert.equal(dismissB, 1);
  ctx.keyNavKey('A', { key: 'Escape' });
  assert.equal(dismissA, 1);
});

function evalInStack(ctx) {
  return vm.runInContext('keyNavStack', ctx);
}

test('keyNavOpen and keyNavClose manage restoreId, views existence and listeners', () => {
  const env = makeEnv({ focusedId: 42, views: [42, 99] });
  const { ctx, sent, evalIn, press } = env;
  const root = new El('div', ctx.document);
  const input = new El('input', ctx.document);
  root.append(input);

  ctx.keyNavOpen('pick');
  assert.deepEqual(plain(sent[0]), { type: 'shell.focus' });
  assert.equal(evalIn("keyNavState.get('pick').restoreId"), 42);

  /* Compositor nulls focusedId in answer to shell.focus; a redraw re-open must
     not overwrite the remembered restore target with null. */
  evalIn('focusedId = null');
  ctx.keyNavOpen('pick');
  assert.equal(evalIn("keyNavState.get('pick').restoreId"), 42);

  let dismissed = 0;
  ctx.bindKeyNav('pick', root, { focus: input, dismiss: () => { dismissed += 1; } });
  assert.equal(root.listeners.keydown.length, 1);

  ctx.keyNavClose('pick');
  assert.deepEqual(plain(sent[sent.length - 1]), { type: 'view.focus', id: 42 });
  assert.equal(evalIn("keyNavState.has('pick')"), false);
  assert.deepEqual(plain(evalIn('keyNavStack')), []);
  assert.equal(root.listeners.keydown.length, 0); // handler detached
  press(input, 'Escape');
  assert.equal(dismissed, 0);

  /* A restore target whose window has since closed is not chased. */
  sent.length = 0;
  evalIn('focusedId = 99');
  ctx.keyNavOpen('gone');
  env.viewMap.delete(99);
  ctx.keyNavClose('gone');
  assert.equal(sent.some((m) => m.type === 'view.focus'), false);

  /* Closing a surface that never opened is a no-op. */
  sent.length = 0;
  assert.doesNotThrow(() => ctx.keyNavClose('never-opened'));
  assert.equal(sent.length, 0);
});

test('keyNavRows skips hidden and disabled rows and descends non-row wrappers', () => {
  const env = makeEnv();
  const { ctx, makeRows, doc } = env;
  const { root, rows } = makeRows([
    { role: 'menuitem' },
    { classes: 'disabled' },
    { hidden: true },
  ]);
  const wrapper = new El('div', doc);
  const nested = new El('div', doc);
  ctx.keyNavRowEl(nested, 'nested');
  wrapper.append(nested);
  root.append(wrapper);

  const hiddenWrap = new El('div', doc);
  hiddenWrap.hidden = true;
  const buried = new El('div', doc);
  ctx.keyNavRowEl(buried, 'buried');
  hiddenWrap.append(buried);
  root.append(hiddenWrap);

  assert.deepEqual([...ctx.keyNavRows(root)], [rows[0], nested]);
  assert.deepEqual([...ctx.keyNavRows(null)], []);

  /* keyNavRowEl with role=null removes role rather than stamping option. */
  const radio = new El('div', doc);
  ctx.keyNavRowEl(radio, 'label', 'radio');
  assert.equal(radio.getAttribute('role'), 'radio');
  ctx.keyNavRowEl(radio, 'label', null);
  assert.equal(radio.getAttribute('role'), null);
  assert.ok(radio.classList.contains('kbd-row'));
});

test('keyNavRefresh clamps index and distinguishes aria-selected from aria-activedescendant', () => {
  const env = makeEnv();
  const { ctx, makeRows, doc } = env;

  const { root, rows } = makeRows([
    { role: 'option' },
    { role: 'radio' },
    { role: null },
  ]);
  rows[1].setAttribute('aria-selected', 'true'); // stale attribute must be removed
  let currentRows = rows;
  ctx.bindKeyNav('list', root, { rows: () => currentRows });

  ctx.keyNavSelect('list', 5); // beyond end -> clamps to last (2)
  assert.equal(ctx.keyNavIndex('list'), 2);
  assert.equal(rows[0].getAttribute('aria-selected'), 'false');
  assert.equal(rows[0].classList.contains('kbd-here'), false);
  assert.equal(rows[1].getAttribute('aria-selected'), null); // radio uses aria-checked
  assert.equal(rows[2].getAttribute('role'), null);
  assert.equal(rows[2].getAttribute('aria-selected'), null); // role-less row: neither
  assert.equal(rows[2].getAttribute('aria-selected'), null);
  assert.ok(rows[2].classList.contains('kbd-here'));
  assert.deepEqual(rows.map((r) => r.tabIndex), [-1, -1, 0]);
  assert.equal(doc.activeElement, rows[2]); // non-field focuses the row
  assert.deepEqual(plain(rows[2]._scrollCalls.at(-1)), { block: 'nearest' });

  /* Shrinking list clamps an out-of-range index down to the new last row. */
  ctx.keyNavSelect('list', 2);
  currentRows = rows.slice(0, 2);
  ctx.keyNavRefresh('list');
  assert.equal(ctx.keyNavIndex('list'), 1);

  /* Field mode: rows are all tabIndex -1, never focused, input points by id. */
  const f = makeRows([{ role: 'option' }, { role: 'option' }]);
  f.rows[0].id = 'already-named';
  const input = new El('input', doc);
  f.root.append(input);
  ctx.bindKeyNav('field', f.root, { focus: input, field: true });
  assert.equal(ctx.keyNavIndex('field'), 0);
  assert.deepEqual(f.rows.map((r) => r.tabIndex), [-1, -1]);
  assert.equal(input.getAttribute('aria-activedescendant'), 'already-named');
  assert.equal(f.rows[0]._focused, false);
  assert.equal(doc.activeElement, input); // caret stayed in the field

  ctx.keyNavSelect('field', 1);
  assert.equal(input.getAttribute('aria-activedescendant'), f.rows[1].id);
  assert.ok(f.rows[1].id.length > 0); // generated when row had no id
  assert.equal(doc.activeElement, input);

  /* Function-valued `field` is also honoured; empty rows clear active descendant. */
  ctx.keyNavSelect('field', 1);
  assert.equal(f.rows[1].getAttribute('aria-selected'), 'true');

  const dyn = makeRows([{ role: 'option' }]);
  const dInput = new El('input', doc);
  let isField = true;
  ctx.bindKeyNav('dyn', dyn.root, { focus: dInput, field: () => isField });
  assert.equal(dyn.rows[0].tabIndex, -1);
  ctx.keyNavRefresh('dyn');
  assert.notEqual(dInput.getAttribute('aria-activedescendant'), null);

  /* Empty list resets index and drops aria-activedescendant. */
  const emptyRoot = new El('div', doc);
  ctx.bindKeyNav('empty', emptyRoot, { focus: input, field: true });
  ctx.keyNavRefresh('empty');
  assert.equal(input.getAttribute('aria-activedescendant'), null);
  assert.equal(ctx.keyNavIndex('empty'), 0);
});

test('keyNavTabField wraps forward and backward and skips non-tabbable controls', () => {
  const env = makeEnv();
  const { ctx, doc, press } = env;
  const root = new El('div', doc);
  doc.body.append(root);
  const input = new El('input', doc);
  const join = new El('button', doc);
  const hiddenBtn = new El('button', doc); hiddenBtn.hidden = true;
  const disabledBtn = new El('button', doc); disabledBtn.disabled = true;
  const minusOneBtn = new El('button', doc); minusOneBtn.tabIndex = -1;
  root.append(input, hiddenBtn, disabledBtn, minusOneBtn, join);

  /* Bound on the dialog; without opts.focus, tabbables are picked by activeElement. */
  ctx.bindKeyNav('f', root, { field: true });

  const t0 = press(root, 'Tab'); // active root is not a tabbable -> enters at first
  assert.equal(t0.defaultPrevented, true);
  assert.equal(doc.activeElement, input);

  press(input, 'Tab');
  assert.equal(doc.activeElement, join);

  press(join, 'Tab'); // forward wrap from last back to first
  assert.equal(doc.activeElement, input);

  const back = press(input, 'Tab', { shiftKey: true }); // backward wrap
  assert.equal(back.defaultPrevented, true);
  assert.equal(doc.activeElement, join);

  press(join, 'Tab', { shiftKey: true });
  assert.equal(doc.activeElement, input);

  /* With opts.focus on the first tabbable, activeElement still decides the
     current stop: Tab wraps forward and backward from both input and button. */
  const bound = new El('div', doc);
  doc.body.append(bound);
  const bInput = new El('input', doc);
  const bBtn = new El('button', doc);
  bound.append(bInput, bBtn);
  ctx.bindKeyNav('bound', bound, { field: true, focus: bInput });

  bInput.focus();
  assert.equal(press(bInput, 'Tab').defaultPrevented, true);
  assert.equal(doc.activeElement, bBtn);
  press(bBtn, 'Tab');
  assert.equal(doc.activeElement, bInput);
  assert.equal(press(bInput, 'Tab', { shiftKey: true }).defaultPrevented, true);
  assert.equal(doc.activeElement, bBtn);
  press(bBtn, 'Tab', { shiftKey: true });
  assert.equal(doc.activeElement, bInput);

  /* When activeElement is not a tabbable, fall back to opts.focus's index. */
  bInput._focused = false;
  bBtn._focused = false;
  doc.activeElement = root; // outside `bound`'s tabbables and not _focused
  press(bound, 'Tab');
  assert.equal(doc.activeElement, bBtn);

  /* Only one tabbable (launcher's lone input): Tab stays in the dialog on input. */
  const soloRoot = new El('div', doc);
  doc.body.append(soloRoot);
  const soloInput = new El('input', doc);
  soloRoot.append(soloInput);
  ctx.bindKeyNav('solo', soloRoot, { field: true, focus: soloInput, keysOn: soloInput });
  press(soloInput, 'Tab');
  assert.equal(doc.activeElement, soloInput);

  /* Non-field Tab steps the highlight with wrap rather than field cycle. */
  const l = env.makeRows([{}, {}]);
  ctx.bindKeyNav('rows', l.root, {});
  press(l.root, 'Tab');
  assert.equal(ctx.keyNavIndex('rows'), 1);
  press(l.root, 'Tab');
  assert.equal(ctx.keyNavIndex('rows'), 0); // wrapped
});

test('field-mode Space passthrough via stopPropagation; arrows and Enter still navigate', () => {
  const env = makeEnv();
  const { ctx, doc, press } = env;
  const dialog = new El('div', doc);
  doc.body.append(dialog);
  const input = new El('input', doc);
  dialog.append(input);

  let activated = 0;
  const rows = [ctx.keyNavRowEl(new El('button', doc), 'one'), ctx.keyNavRowEl(new El('button', doc), 'two')];
  dialog.append(...rows);

  ctx.bindKeyNav('field', dialog, {
    field: true,
    focus: input,
    activate: () => { activated += 1; },
  });
  /* The field's own keydown handler (as clipboard.js writes) lets Space type a
     space in the filter rather than letting it bubble to activation. */
  input.addEventListener('keydown', (e) => {
    if (e.key === ' ') e.stopPropagation?.();
  });

  const space = press(input, ' ');
  assert.equal(space.defaultPrevented, false);
  assert.equal(activated, 0);

  /* Ordinary text keys are left completely untouched by keyNavKey. */
  const letter = press(input, 'a');
  assert.equal(letter.defaultPrevented, false);
  assert.equal(activated, 0);

  /* Navigation and removal without Backspace interference remain intact. */
  const down = press(input, 'ArrowDown');
  assert.equal(down.defaultPrevented, true);
  assert.equal(ctx.keyNavIndex('field'), 1);

  /* Backspace/Delete on a field binding without `remove` are not swallowed. */
  const noRemoveRoot = new El('div', doc);
  const noRemoveInput = new El('input', doc);
  noRemoveRoot.append(noRemoveInput);
  doc.body.append(noRemoveRoot);
  ctx.bindKeyNav('no-remove', noRemoveRoot, { field: true, focus: noRemoveInput, keysOn: noRemoveInput });
  assert.equal(press(noRemoveInput, 'Backspace').defaultPrevented, false);
  assert.equal(press(noRemoveInput, 'Delete').defaultPrevented, false);
});

test('default activation clicks the row; Home/End and arrows wrap; orient both', () => {
  const env = makeEnv();
  const { ctx, makeRows, press } = env;
  const { root, rows } = makeRows([{}, {}, {}]);
  const clicks = [0, 0, 0];
  rows.forEach((r, i) => r.addEventListener('click', (e) => { clicks[i] += 1; e.stopPropagation(); }));

  ctx.bindKeyNav('m', root, { orient: 'both' });
  press(root, 'End');
  assert.equal(ctx.keyNavIndex('m'), 2);
  press(root, 'ArrowDown'); // wraps last -> first
  assert.equal(ctx.keyNavIndex('m'), 0);
  press(root, 'ArrowLeft'); // wraps first -> last under orient: 'both'
  assert.equal(ctx.keyNavIndex('m'), 2);
  press(root, 'Home');
  assert.equal(ctx.keyNavIndex('m'), 0);

  press(root, 'Enter');
  assert.deepEqual(clicks, [1, 0, 0]);
  press(root, ' ');
  assert.deepEqual(clicks, [2, 0, 0]);

  /* Vertical-only binding leaves Left/Right to the client underneath. */
  const vert = makeRows([{}, {}, {}]);
  ctx.bindKeyNav('vert', vert.root, {});
  assert.equal(press(vert.root, 'ArrowRight').defaultPrevented, false);
  assert.equal(ctx.keyNavIndex('vert'), 0);
});

test('dockToOutput positions el over explicit or active output and skips missing rect', () => {
  const rect = { x: 1920, y: -120, width: 2560, height: 1440 };
  const explicit = { name: 'HDMI-A-1', rect };
  const env = makeEnv({ outputs: [explicit], activeOutput: 'HDMI-A-1' });
  const { ctx, doc } = env;

  const el = new El('div', doc);
  assert.equal(ctx.dockToOutput(el, explicit), true);
  assert.equal(el.style.left, '1920px');
  assert.equal(el.style.top, '-120px');
  assert.equal(el.style.width, '2560px');
  assert.equal(el.style.height, '1440px');

  /* Default parameter resolves activeOutputName() in `outputs`. */
  const el2 = new El('div', doc);
  assert.equal(ctx.dockToOutput(el2), true);
  assert.equal(el2.style.left, '1920px');
  assert.equal(el2.style.width, '2560px');

  /* Missing rect leaves existing styles untouched and reports false. */
  const untouched = new El('div', doc);
  untouched.style.left = '7px';
  assert.equal(ctx.dockToOutput(untouched, { name: 'off' }), false);
  assert.equal(untouched.style.left, '7px');
  assert.equal(ctx.dockToOutput(null, explicit), false);
  assert.equal(ctx.dockToOutput(untouched, null), false);

  /* No active output in map -> returns false without throwing. */
  env.outputMap.clear();
  assert.equal(ctx.dockToOutput(untouched), false);
});
