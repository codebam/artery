/* SPDX-License-Identifier: MIT
 *
 * Launcher unit tests, without a browser or compositor.
 *
 * Runs the real data/shell/keys.js and data/shell/launcher.js in fresh vm
 * contexts with a minimal DOM stub and a recording `send` stub, using the real
 * safeImageUrl from data/shell/bar.js so the icon-vs-fallback-glyph decision
 * is tested against the real URL policy rather than a copy of it.
 *
 *   node tests/js_launcher_picker.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SHELL_DIR = path.join(__dirname, '..', 'data', 'shell');
const KEYS_SOURCE = fs.readFileSync(path.join(SHELL_DIR, 'keys.js'), 'utf8');
const LAUNCHER_SOURCE = fs.readFileSync(path.join(SHELL_DIR, 'launcher.js'), 'utf8');
const BAR_SOURCE = fs.readFileSync(path.join(SHELL_DIR, 'bar.js'), 'utf8');
const SAFE_IMAGE_URL_SOURCE = BAR_SOURCE.match(/function safeImageUrl\(value\) \{[\s\S]*?\n\}/)?.[0];

assert.ok(SAFE_IMAGE_URL_SOURCE, 'safeImageUrl found in bar.js');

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
  }

  scrollIntoView() {}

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

function makeEnv() {
  const sent = [];
  const overlays = new Map();
  const siblingCloses = [];
  const doc = {
    activeElement: null,
    createElement: (tag) => new El(tag, doc),
    getElementById: (id) => doc._byId[id] ?? null,
    _byId: Object.create(null),
  };
  doc.body = new El('body', doc);
  doc.body._connected = true;

  const launcherEl = new El('div', doc);
  launcherEl.id = 'launcher';
  launcherEl.hidden = true;
  doc.body.append(launcherEl);
  doc._byId.launcher = launcherEl;

  const sandbox = {
    console,
    document: doc,
    send: (msg) => { sent.push(msg); },
    setOverlay: (name, target) => { overlays.set(name, target); },
    focusedId: 42,
    views: new Map([[42, { id: 42 }]]),
    outputs: new Map([['DP-1', {
      name: 'DP-1', rect: { x: 0, y: 0, width: 1920, height: 1080 },
    }]]),
    activeOutputName: () => 'DP-1',
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(`
    var launcherEl = document.getElementById('launcher');
    function closeClipboard() { globalThis.__siblingCloses.push('clipboard'); }
    function closeNotificationCentre() { globalThis.__siblingCloses.push('notifications'); }
  `, ctx);
  sandbox.__siblingCloses = siblingCloses;
  vm.runInContext(KEYS_SOURCE, ctx);
  vm.runInContext(SAFE_IMAGE_URL_SOURCE, ctx);
  vm.runInContext(LAUNCHER_SOURCE, ctx);

  const evalIn = (expr) => vm.runInContext(expr, ctx);
  const input = () => launcherEl.querySelector('.launcher-input');
  const rows = () => launcherEl.querySelectorAll('.launcher-row');
  const names = () => rows().map((r) => r.querySelector('.launcher-name').textContent);
  const emptyText = () => launcherEl.querySelector('.launcher-empty')?.textContent ?? null;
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
  const openWith = (apps, gen) => {
    ctx.applyLauncher(apps, gen);
    ctx.toggleLauncher();
  };

  return {
    ctx, doc, sent, overlays, siblingCloses, launcherEl, evalIn,
    input, rows, names, emptyText, press, typeFilter, openWith,
  };
}

test('applyLauncher enforces generation monotonicity and allows equal-gen redelivery', () => {
  const env = makeEnv();
  const { ctx, evalIn, launcherEl, openWith, names } = env;

  ctx.applyLauncher([{ id: 0, name: 'One' }], 10);
  assert.equal(evalIn('launcherGeneration'), 10);
  assert.equal(launcherEl.children.length, 0); // not drawn while closed

  ctx.applyLauncher([{ id: 0, name: 'Stale' }], 4);
  assert.equal(evalIn('launcherGeneration'), 10);
  assert.equal(evalIn('launcherApps[0].name'), 'One');

  openWith([{ id: 0, name: 'One' }], 10);
  assert.deepEqual(env.names(), ['One']);
  assert.equal(env.siblingCloses.length, 2); // launcher closes clipboard + centre

  /* Equal generation is the same answer redelivered, not a stale one. */
  ctx.applyLauncher([{ id: 0, name: 'One v2' }], 10);
  assert.equal(evalIn('launcherGeneration'), 10);
  assert.deepEqual(env.names(), ['One v2']);

  /* Older generation cannot overwrite the newer list or its generation. */
  ctx.applyLauncher([{ id: 0, name: 'Old' }], 9);
  assert.equal(evalIn('launcherGeneration'), 10);
  assert.deepEqual(env.names(), ['One v2']);

  /* Non-array payload becomes an empty list; non-number generation does not
     move launcherGeneration. */
  ctx.applyLauncher(null, 11);
  assert.equal(evalIn('launcherGeneration'), 11);
  assert.equal(env.emptyText(), 'No applications found.');
  ctx.applyLauncher([{ id: 1, name: 'NoGen' }], undefined);
  assert.equal(evalIn('launcherGeneration'), 11);
  assert.deepEqual(env.names(), ['NoGen']);
});

test('staleEmpty suppresses empty equal-generation answer only while open with filter', () => {
  const env = makeEnv();
  const { ctx, evalIn, openWith, typeFilter, names, emptyText, sent, input } = env;
  openWith([
    { id: 1, name: 'Firefox' },
    { id: 2, name: 'Files' },
  ], 3);

  typeFilter('fi');
  assert.equal(evalIn('launcherFilter'), 'fi');
  assert.deepEqual(plain(sent[sent.length - 1]), { type: 'launcher.query', filter: 'fi' });
  assert.equal(ctx.keyNavIndex('launcher'), 0);

  /* Same-generation empty answer while filter is non-empty is stale. */
  ctx.applyLauncher([], 3);
  assert.deepEqual(names(), ['Firefox', 'Files']);
  assert.equal(evalIn('launcherApps.length'), 2);
  assert.equal(evalIn('launcherGeneration'), 3);

  /* Non-number generation is not subject to numeric staleEmpty equality. */
  ctx.applyLauncher([], undefined);
  assert.equal(evalIn('launcherApps.length'), 0);

  /* Repopulate, then a strictly newer empty answer is the real filtered result. */
  ctx.applyLauncher([{ id: 1, name: 'Firefox' }], 4);
  assert.deepEqual(names(), ['Firefox']);
  typeFilter('fire');
  ctx.applyLauncher([], 5);
  assert.equal(evalIn('launcherGeneration'), 5);
  assert.equal(evalIn('launcherApps.length'), 0);
  assert.equal(emptyText(), 'Nothing matches “fire”.');

  /* Closed picker never suppresses an empty answer, even with a filter string. */
  ctx.closeLauncher();
  ctx.applyLauncher([{ id: 1, name: 'Firefox' }], 6);
  evalIn("launcherFilter = 'fire'");
  ctx.applyLauncher([], 6);
  assert.equal(evalIn('launcherApps.length'), 0);
  evalIn("launcherFilter = ''");

  /* Typing sends queries with the new filter string. */
  ctx.toggleLauncher();
  assert.equal(input().value, ''); // filter was reset on close
  typeFilter('web');
  assert.equal(sent[sent.length - 1].filter, 'web');
});

test('highlight follows app identity across reorders and clamps when it falls out', () => {
  const env = makeEnv();
  const { ctx, openWith, names, rows, press, input, emptyText } = env;
  openWith([
    { id: 'a1', name: 'Alpha' },
    { id: 'b1', name: 'Beta' },
    { id: 'c1', name: 'Gamma' },
  ], 1);

  press(input(), 'ArrowDown'); // onto Beta (index 1)
  assert.equal(ctx.keyNavIndex('launcher'), 1);

  ctx.applyLauncher([
    { id: 'c2', name: 'Gamma' },
    { id: 'a2', name: 'Alpha' },
    { id: 'b2', name: 'Beta' },
  ], 2);
  assert.deepEqual(names(), ['Gamma', 'Alpha', 'Beta']);
  assert.equal(ctx.keyNavIndex('launcher'), 2);
  assert.ok(rows()[2].classList.contains('kbd-here'));
  assert.equal(rows()[2].getAttribute('aria-label'), 'Beta');

  /* Highlighted app falls out and list shrinks: index clamps, never wraps. */
  ctx.applyLauncher([
    { id: 'd', name: 'Delta' },
    { id: 'e', name: 'Epsilon' },
  ], 3);
  assert.equal(ctx.keyNavIndex('launcher'), 1);

  ctx.applyLauncher([], 4);
  assert.equal(ctx.keyNavIndex('launcher'), 0);
  assert.equal(emptyText(), 'No applications found.');
  assert.equal(input().getAttribute('aria-activedescendant'), null);
});

test('safeImageUrl decides img vs fallback letter glyph, and labels include detail', () => {
  const env = makeEnv();
  env.openWith([
    { id: 1, name: '  firefox', detail: 'Web Browser', icon: 'javascript:alert(1)' },
    { id: 2, name: '', icon: null },
    { id: 3, name: 'DataApp', icon: 'data:image/png;base64,AAAA' },
    { id: 4, name: 'Secure', icon: 'https://example.com/icon.png' },
    { id: 5, name: 'Insecure', icon: 'http://example.com/icon.png' },
  ], 1);

  const icons = env.rows().map((r) => r.querySelector('.launcher-icon'));
  assert.equal(icons[0].textContent, 'F'); // trim + uppercase initial
  assert.equal(icons[0].children.length, 0);
  assert.equal(env.rows()[0].getAttribute('aria-label'), '  firefox, Web Browser');

  assert.equal(icons[1].textContent, '?');
  assert.equal(env.rows()[1].getAttribute('aria-label'), null); // empty label omitted

  assert.equal(icons[2].children.length, 1);
  assert.equal(icons[2].children[0].tagName, 'img');
  assert.equal(icons[2].children[0].src, 'data:image/png;base64,AAAA');
  assert.equal(icons[2].children[0].alt, '');

  assert.equal(icons[3].children.length, 1);
  assert.equal(icons[3].children[0].src, 'https://example.com/icon.png');
  assert.equal(icons[4].textContent, 'I'); // http:// rejected by safeImageUrl
  assert.equal(icons[4].children.length, 0);
});

test('launchSelected clamps to last row, launchApp forwards generation, close cleans up', () => {
  const env = makeEnv();
  const { ctx, evalIn, sent, launcherEl, openWith, typeFilter, input, press } = env;
  openWith([
    { id: 'app-a', name: 'Alpha' },
    { id: 'app-b', name: 'Beta' },
  ], 7);
  assert.ok(sent.some((m) => m.type === 'launcher.query' && m.filter === undefined));

  typeFilter('a');
  ctx.applyLauncher([
    { id: 'app-a', name: 'Alpha' },
    { id: 'app-b', name: 'Beta' },
  ], 8);

  /* Out-of-range keyboard index clamps to the last app on launchSelected. */
  evalIn("keyNavFor('launcher').index = 50");
  ctx.launchSelected();

  const launches = sent.filter((m) => m.type === 'launcher.launch');
  assert.equal(launches.length, 1);
  assert.deepEqual(plain(launches[0]), { type: 'launcher.launch', id: 'app-b', generation: 8 });
  assert.equal(evalIn('launcherOpen'), false);
  assert.equal(launcherEl.hidden, true);
  assert.equal(launcherEl.children.length, 0);
  assert.equal(env.overlays.get('launcher'), null);
  assert.equal(evalIn('launcherFilter'), '');
  assert.equal(evalIn('launcherListEl'), null);
  assert.equal(evalIn('launcherDialogEl'), null);
  assert.equal(evalIn('keyNavState.has("launcher")'), false);
  assert.deepEqual(plain(evalIn('keyNavStack')), []);
  assert.ok(sent.some((m) => m.type === 'view.focus' && m.id === 42));

  /* Reopening keeps last list but starts with an empty filter field. */
  ctx.toggleLauncher();
  assert.equal(input().value, '');
  assert.equal(evalIn('launcherApps.length'), 2);

  /* Empty list launchSelected does nothing and does not close. */
  ctx.applyLauncher([], 9);
  sent.length = 0;
  ctx.launchSelected();
  assert.equal(sent.filter((m) => m.type === 'launcher.launch').length, 0);
  assert.equal(evalIn('launcherOpen'), true);

  /* Row click and Enter both launch through launchApp with generation. */
  ctx.applyLauncher([{ id: 555, name: 'Five' }], 21);
  env.rows()[0].dispatchEvent({ type: 'click' });
  assert.deepEqual(plain(sent.filter((m) => m.type === 'launcher.launch')), [
    { type: 'launcher.launch', id: 555, generation: 21 },
  ]);
  assert.equal(evalIn('launcherOpen'), false);

  ctx.toggleLauncher();
  press(input(), 'Enter');
  const allLaunches = sent.filter((m) => m.type === 'launcher.launch');
  assert.equal(allLaunches.length, 2);
  assert.deepEqual(plain(allLaunches[1]), { type: 'launcher.launch', id: 555, generation: 21 });
});
