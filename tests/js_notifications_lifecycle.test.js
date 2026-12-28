/* SPDX-License-Identifier: MIT
 *
 * Notification popup lifecycle and centre age unit tests, without a browser.
 *
 * Loads the real data/shell/notifications.js into fresh vm contexts with a
 * minimal DOM stub, deterministic fake timers, stubbed animation hooks and a
 * recording `send` / `setOverlay` harness. Covers notificationAge,
 * notificationTimeoutMs, group keys and expand/collapse, the 8-message popup
 * cap eviction, compositor vs negative shell-local toast ids, and rehoming on
 * a surviving output vs with zero outputs left.
 *
 *   node tests/js_notifications_lifecycle.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'data', 'shell', 'notifications.js'), 'utf8');

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function trackEvent(el, type) {
  const tracked = { stopped: false };
  el.dispatch(type, { stopPropagation() { tracked.stopped = true; } });
  return tracked;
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
    this.tabIndex = ['button', 'input'].includes(this.tagName) ? 0 : -1;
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

  setAttribute(name, value) { this.attrs[name] = String(value); }

  getAttribute(name) {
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
    if (this.ownerDocument.activeElement) this.ownerDocument.activeElement._focused = false;
    this.ownerDocument.activeElement = this;
    this._focused = true;
  }

  scrollIntoView() {}
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }

  dispatch(type, extra = {}) {
    const ev = { target: this, stopPropagation() {}, preventDefault() {}, ...extra };
    for (const fn of [...(this.listeners[type] ?? [])]) fn(ev);
    return ev;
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
  const doc = {
    activeElement: null,
    createElement: (tag) => new El(tag, doc),
    getElementById: () => null,
  };
  doc.body = new El('body', doc);
  doc.body._connected = true;

  const sent = [];
  const overlays = new Map();
  const overlayCalls = [];
  const timers = new Map();
  let nextTimerId = 1;
  const inAnims = [];
  const outAnims = [];
  const forgottenLowBattery = [];

  const notificationCentreEl = new El('div', doc);
  notificationCentreEl.hidden = true;
  doc.body.append(notificationCentreEl);

  const sandbox = {
    console,
    document: doc,
    send: (msg) => { sent.push(msg); },
    setOverlay: (name, target) => { overlays.set(name, target); overlayCalls.push(name); },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    animateNotificationIn: (el) => { inAnims.push(el); },
    animateNotificationOut: (el, remove) => { outAnims.push(el); remove(); },
    forgetLowBatteryToast: (id) => { forgottenLowBattery.push(id); },
    __activeOutput: 'DP-1',
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(`
    var outputs = new Map();
    var views = new Map();
    const notifications = new Map();
    var notificationCentreEl = document.body.children[0];
    let notificationHistory = [];
    let notificationCentreOpen = false;
    let notificationDndManual = false;
    let screencastActive = false;
    function activeOutputName() { return globalThis.__activeOutput || 'DP-1'; }
    function workspaceOf() { return 1; }
    function hostOfWorkspace() { return null; }
    function fullscreenOn() { return null; }
    function dockToOutput() { return true; }
    function createPicker({ name, host, isOpen, setOpen, onOpen, onClose }) {
      const close = () => {
        if (!isOpen()) return;
        setOpen(false);
        onClose?.();
        host.replaceChildren();
        host.hidden = true;
        setOverlay(name, null);
      };
      const open = () => {
        setOpen(true);
        onOpen?.();
      };
      const toggle = () => { if (isOpen()) close(); else open(); };
      return { open, close, toggle };
    }
    function createPickerDialog(className, label) {
      const d = document.createElement('div');
      d.className = className;
      d.setAttribute('role', 'dialog');
      d.setAttribute('aria-modal', 'true');
      if (label !== undefined) d.setAttribute('aria-label', label);
      d.addEventListener('click', (e) => e.stopPropagation?.());
      return d;
    }
    function createPickerEmpty(className, text) {
      const e = document.createElement('div');
      e.className = className;
      e.textContent = text;
      return e;
    }
    function keyNavRowEl(el, label) {
      if (label) el.setAttribute('aria-label', label);
      el.tabIndex = -1;
      return el;
    }
    function bindKeyNav() {}
  `, ctx);
  vm.runInContext(SOURCE, ctx);

  const evalIn = (expr) => vm.runInContext(expr, ctx);
  const outputs = evalIn('outputs');
  const notifications = evalIn('notifications');
  const groups = evalIn('notificationGroups');
  const centreEl = evalIn('notificationCentreEl');

  const addOutput = (name) => {
    const notificationsEl = new El('div', doc);
    doc.body.append(notificationsEl);
    const out = { name, workspace: 1, notificationsEl };
    outputs.set(name, out);
    return out;
  };
  addOutput('DP-1');

  const bodyTexts = (group) =>
    group.bodies.children.map((item) => item.querySelector('.notification-body')?.textContent ?? '');

  const clearAll = () => {
    for (const id of [...notifications.keys()]) ctx.dropNotification(id, false, true);
    groups.length = 0;
  };

  return {
    ctx, doc, sent, overlays, overlayCalls, timers, inAnims, outAnims, forgottenLowBattery,
    evalIn, outputs, notifications, groups, centreEl, notificationCentreEl,
    addOutput, bodyTexts, clearAll,
    setActiveOutput: (name) => { sandbox.__activeOutput = name; },
  };
}

test('notificationAge formats 0, s, m, h, >=24h date, future and missing stamps', () => {
  const { ctx } = makeEnv();
  const now = 10_000_000; // ms -> t = 10000s

  assert.equal(ctx.notificationAge(0, now), '');
  assert.equal(ctx.notificationAge(null, now), '');
  assert.equal(ctx.notificationAge(undefined, now), '');

  /* Seconds never shown: <60s is "just now", and a future stamp clamps to 0s. */
  assert.equal(ctx.notificationAge(9950, now), 'just now');
  assert.equal(ctx.notificationAge(9941, now), 'just now'); // 59s
  assert.equal(ctx.notificationAge(10050, now), 'just now'); // 50s in the future

  /* Minutes. */
  assert.equal(ctx.notificationAge(9940, now), '1m ago'); // 60s boundary
  assert.equal(ctx.notificationAge(10000 - 5 * 60, now), '5m ago');
  assert.equal(ctx.notificationAge(10000 - 59 * 60, now), '59m ago');

  /* Hours. */
  assert.equal(ctx.notificationAge(10000 - 60 * 60, now), '1h ago');
  assert.equal(ctx.notificationAge(10000 - 23 * 3600, now), '23h ago');

  /* A day or more draws a short date, not "24h ago". */
  const daySec = 10000 - 24 * 3600;
  const expectedDate = new Date(daySec * 1000).toLocaleString(undefined, {
    weekday: 'short', hour: '2-digit', minute: '2-digit',
  });
  assert.equal(ctx.notificationAge(daySec, now), expectedDate);
  assert.notEqual(ctx.notificationAge(10000 - 25 * 3600, now).endsWith('h ago'), true);

  /* Default `now` parameter works when omitted. */
  assert.equal(ctx.notificationAge(Math.floor(Date.now() / 1000) - 5), 'just now');
});

test('notificationTimeoutMs handles -1 default, 0 never-expire, positive and critical', () => {
  const { ctx, evalIn } = makeEnv();
  assert.equal(evalIn('NOTIFICATION_TIMEOUT_MS'), 5000);

  assert.equal(ctx.notificationTimeoutMs({ timeout: -1 }), 5000);
  assert.equal(ctx.notificationTimeoutMs({}), 5000); // undefined timeout
  assert.equal(ctx.notificationTimeoutMs({ timeout: -42 }), 5000);
  assert.equal(ctx.notificationTimeoutMs({ timeout: 0 }), 0);
  assert.equal(ctx.notificationTimeoutMs({ timeout: 0, urgency: 2 }), 0);
  assert.equal(ctx.notificationTimeoutMs({ timeout: 2500 }), 2500);
  assert.equal(ctx.notificationTimeoutMs({ timeout: 2500, urgency: 2 }), 2500);

  assert.equal(ctx.notificationTimeoutMs({ timeout: -1, urgency: 2 }), 0);
  assert.equal(ctx.notificationTimeoutMs({ urgency: 2 }), 0);
  assert.equal(ctx.notificationTimeoutMs({ timeout: -1, urgency: 3 }), 0);
  assert.equal(ctx.notificationTimeoutMs({ timeout: -1, urgency: 1 }), 5000);
});

test('notificationGroupKey and group expand/collapse rendering', () => {
  const env = makeEnv();
  const { ctx, groups, bodyTexts } = env;

  assert.equal(ctx.notificationGroupKey({ app_name: 'Mail', summary: 'Hi' }), 'mail\u0000Hi');
  assert.equal(ctx.notificationGroupKey({ app_name: 'MAIL', summary: 'Hi' }),
    ctx.notificationGroupKey({ app_name: 'mail', summary: 'Hi' }));
  assert.notEqual(ctx.notificationGroupKey({ app_name: 'mail', summary: 'hi' }),
    ctx.notificationGroupKey({ app_name: 'mail', summary: 'Hi' }));
  assert.equal(ctx.notificationGroupKey({}), '\u0000');

  ctx.showNotification({ id: 1, app_name: 'Mail', summary: 'Build', body: 'first body', timeout: 0 });
  ctx.showNotification({ id: 2, app_name: 'mail', summary: 'Build', body: 'second body', timeout: 0 });

  assert.equal(groups.length, 1);
  const group = groups[0];
  assert.equal(group.messages.length, 2);
  assert.equal(group.countEl.hidden, false);
  assert.equal(group.countEl.textContent, '2');
  assert.equal(group.expandEl.hidden, false);
  assert.equal(group.expandEl.textContent, 'Show all');
  assert.equal(group.expandEl.getAttribute('aria-expanded'), 'false');

  /* Collapsed shows newest body only; expanded shows every message's body. */
  assert.deepEqual(bodyTexts(group), ['second body']);
  group.expandEl.dispatch('mousedown');
  assert.equal(group.expanded, true);
  assert.equal(group.expandEl.textContent, 'Show less');
  assert.equal(group.expandEl.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(bodyTexts(group), ['first body', 'second body']);

  /* A repeat arriving while expanded stays expanded and re-renders all 3. */
  ctx.showNotification({ id: 3, app_name: 'Mail', summary: 'Build', body: 'third body', timeout: 0 });
  assert.equal(groups.length, 1);
  assert.deepEqual(bodyTexts(group), ['first body', 'second body', 'third body']);

  group.expandEl.dispatch('mousedown');
  assert.equal(group.expanded, false);
  assert.equal(group.expandEl.textContent, 'Show all');
  assert.deepEqual(bodyTexts(group), ['third body']);

  /* Consecutive rule: an interleaved app breaks grouping on that output. */
  ctx.showNotification({ id: 4, app_name: 'Other', summary: 'Other title', body: 'x', timeout: 0 });
  ctx.showNotification({ id: 5, app_name: 'Mail', summary: 'Build', body: 'later', timeout: 0 });
  assert.equal(groups.length, 3);
  assert.equal(groups[2].messages.length, 1);
});

test('MAX_NOTIFICATION_POPUPS (8) evicts oldest message/group immediately', () => {
  const env = makeEnv();
  const { ctx, notifications, groups, timers, outAnims, sent } = env;
  assert.equal(env.evalIn('MAX_NOTIFICATION_POPUPS'), 8);

  /* 8 messages with distinct summaries -> 8 cards on screen. */
  for (let i = 1; i <= 8; i++) {
    ctx.showNotification({ id: 100 + i, app_name: 'App', summary: `Title ${i}`, timeout: -1 });
  }
  assert.equal(notifications.size, 8);
  assert.equal(groups.length, 8);
  assert.equal(timers.size, 8);
  const oldestEntry = notifications.get(101);
  const oldestTimer = oldestEntry.timer;
  const oldestEl = oldestEntry.group.el;
  assert.equal(timers.has(oldestTimer), true);

  /* 9th message evicts the oldest: its timer cleared, card retired immediately
     without exit tween, and expiry reported for compositor id. */
  ctx.showNotification({ id: 109, app_name: 'App', summary: 'Title 9', timeout: -1 });
  assert.equal(notifications.size, 8);
  assert.equal(notifications.has(101), false);
  assert.equal(notifications.has(109), true);
  assert.equal(timers.has(oldestTimer), false);
  assert.equal(timers.size, 8);
  assert.equal(groups.length, 8);
  assert.equal(groups[0].messages[0].id, 102);
  assert.equal(oldestEl.parentElement, null);
  assert.equal(outAnims.includes(oldestEl), false);
  assert.ok(sent.some((m) => m.type === 'notification.expire' && m.id === 101));

  /* The cap counts messages, not cards: 9 repeats of one key still cap at 8. */
  env.clearAll();
  sent.length = 0;
  for (let i = 1; i <= 9; i++) {
    ctx.showNotification({ id: 200 + i, app_name: 'Spam', summary: 'Same', timeout: 0 });
  }
  assert.equal(notifications.size, 8);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].messages.length, 8);
  assert.equal(notifications.has(201), false);
  assert.equal(notifications.has(209), true);
});

test('isCompositorNotificationId rejects negative shell toast ids on the wire', () => {
  const env = makeEnv();
  const { ctx, sent, notifications, forgottenLowBattery, timers } = env;

  for (const good of [0, 1, 42, 0xffffffff]) {
    assert.equal(ctx.isCompositorNotificationId(good), true, String(good));
  }
  for (const bad of [-1, -5, 1.5, '3', NaN, Infinity, null, undefined, true, {}]) {
    assert.equal(ctx.isCompositorNotificationId(bad), false, String(bad));
  }

  /* Negative-id toast dismissed by hand: removed locally, low-battery toast
     bookkeeping informed, no notification.dismiss sent for -1. */
  ctx.showNotification({ id: -1, app_name: 'battery', summary: 'Low battery', timeout: 0 });
  ctx.showNotification({ id: 77, app_name: 'mail', summary: 'Hello', timeout: -1 });
  assert.equal(notifications.size, 2);
  const toastTimerEntry = notifications.get(77);
  const timerId = toastTimerEntry.timer;

  const toastGroup = env.groups.find((g) => g.messages.some((r) => r.id === -1));
  ctx.dismissNotificationGroup(toastGroup);
  assert.equal(notifications.has(-1), false);
  assert.equal(sent.some((m) => m.type === 'notification.dismiss' && m.id === -1), false);
  assert.ok(forgottenLowBattery.includes(-1));

  /* Expiry path likewise drops negative ids locally only. */
  ctx.showNotification({ id: -2, app_name: 'battery', summary: 'Still low', timeout: 0 });
  ctx.dropNotification(-2, true, true);
  assert.equal(sent.some((m) => m.type === 'notification.expire' && m.id < 0), false);
  assert.equal(notifications.has(-2), false);

  /* Positive compositor ids still report dismiss and expiry. */
  ctx.dismissNotificationGroup(env.groups.find((g) => g.messages.some((r) => r.id === 77)));
  assert.ok(sent.some((m) => m.type === 'notification.dismiss' && m.id === 77));
  assert.equal(timers.has(timerId), false);
  ctx.showNotification({ id: 78, app_name: 'mail', summary: 'Bye', timeout: -1 });
  ctx.dropNotification(78, true, true);
  assert.ok(sent.some((m) => m.type === 'notification.expire' && m.id === 78));
});

test('rehomeNotifications moves to surviving output, or dismisses all with zero outputs', () => {
  const env = makeEnv();
  const { ctx, outputs, notifications, groups, timers, sent, addOutput, setActiveOutput, forgottenLowBattery } = env;
  const hdmi = addOutput('HDMI-A-1');
  const dp1 = outputs.get('DP-1');

  setActiveOutput('DP-1');
  ctx.showNotification({ id: 301, app_name: 'Mail', summary: 'One', body: '1', timeout: 5000 });
  ctx.showNotification({ id: 302, app_name: 'Mail', summary: 'One', body: '2', timeout: 5000 });

  setActiveOutput('HDMI-A-1');
  ctx.showNotification({ id: 303, app_name: 'Chat', summary: 'Other', body: '3', timeout: 0 });

  assert.equal(groups.length, 2);
  const movedGroup = groups.find((g) => g.messages[0].id === 301);
  const stayingGroup = groups.find((g) => g.messages[0].id === 303);
  assert.equal(movedGroup.output, 'DP-1');
  assert.equal(dp1.notificationsEl.children.includes(movedGroup.el), true);
  const timerIds = movedGroup.messages.map((r) => notifications.get(r.id).timer);

  /* DP-1 has already left `outputs` when rehomeNotifications runs. */
  outputs.delete('DP-1');
  ctx.rehomeNotifications('DP-1');

  assert.equal(movedGroup.output, 'HDMI-A-1');
  assert.equal(movedGroup.el.parentElement, hdmi.notificationsEl);
  assert.equal(hdmi.notificationsEl.children.includes(movedGroup.el), true);
  assert.equal(movedGroup.el.parentElement === dp1.notificationsEl, false);
  assert.equal(movedGroup.messages.length, 2);
  for (const t of timerIds) assert.equal(timers.has(t), true, 'surviving timers kept');
  assert.equal(sent.some((m) => m.type === 'notification.dismiss'), false);
  assert.equal(stayingGroup.output, 'HDMI-A-1');
  assert.equal(notifications.size, 3);

  /* Now zero outputs survive: everything on the gone output is dismissed, and
     negative shell toasts are removed locally without wire dismissal. */
  setActiveOutput('HDMI-A-1');
  ctx.showNotification({ id: -9, app_name: 'battery', summary: 'Toast', timeout: 0 });
  assert.equal(notifications.size, 4);

  const overlayWritesBefore = env.overlayCalls.length;
  outputs.clear();
  ctx.rehomeNotifications('HDMI-A-1');

  assert.equal(notifications.size, 0);
  assert.equal(groups.length, 0);
  assert.equal(timers.size, 0);
  assert.deepEqual(plain(sent.filter((m) => m.type === 'notification.dismiss').map((m) => m.id).sort((a, b) => a - b)),
    [301, 302, 303]);
  assert.equal(forgottenLowBattery.includes(-9), true);
  assert.equal(hdmi.notificationsEl.children.length, 0);
  assert.equal(env.overlayCalls.length, overlayWritesBefore); // no overlays left to report
});

test('popup clicks invoke default and named actions once, dismiss without invocation, and never click through', () => {
  const env = makeEnv();
  const { ctx, sent, notifications, groups } = env;
  const strip = env.outputs.get('DP-1').notificationsEl;
  const only = () => plain(sent.filter((m) => String(m.type).startsWith('notification.')));

  /* A named action button sends that key for that id exactly once, stops the
     press from reaching the card, and swallowing the synthesised click keeps
     it from bubbling out to the document. */
  ctx.showNotification({
    id: 500, app_name: 'Mail', summary: 'Named action', body: 'body',
    timeout: 0, actions: [{ key: 'default', label: 'Open' }, { key: 'reply', label: 'Reply' }],
  });
  assert.equal(groups.length, 1);
  const reply = groups[0].el.querySelector('.notification-actions').children[0];
  assert.equal(trackEvent(reply, 'click').stopped, true);
  assert.deepEqual(only(), []);
  assert.equal(trackEvent(reply, 'mousedown').stopped, true);
  assert.deepEqual(only(), [{ type: 'notification.action', id: 500, action: 'reply' }]);
  assert.equal(notifications.has(500), false);
  assert.equal(strip.children.length, 0);
  /* The click that follows the press must not send a second action. */
  assert.equal(trackEvent(reply, 'click').stopped, true);
  assert.deepEqual(only(), [{ type: 'notification.action', id: 500, action: 'reply' }]);

  /* Clicking the card with a default action invokes that action, not dismiss. */
  sent.length = 0;
  ctx.showNotification({
    id: 501, app_name: 'Mail', summary: 'Default action', body: 'body',
    timeout: 0, actions: [{ key: 'default', label: 'Open' }, { key: 'open', label: 'Open' }],
  });
  let card = groups[0].el;
  assert.equal(trackEvent(card, 'click').stopped, true); // no click-through
  assert.deepEqual(only(), []);
  assert.equal(trackEvent(card, 'mousedown').stopped, true);
  assert.deepEqual(only(), [{ type: 'notification.action', id: 501, action: 'default' }]);
  assert.equal(strip.children.length, 0);

  /* A card with no default action falls back to dismissing the message. */
  sent.length = 0;
  ctx.showNotification({
    id: 502, app_name: 'Mail', summary: 'No action', body: 'body',
    timeout: 0, actions: [],
  });
  card = groups[0].el;
  assert.equal(trackEvent(card, 'mousedown').stopped, true);
  assert.deepEqual(only(), [{ type: 'notification.dismiss', id: 502 }]);
  assert.equal(strip.children.length, 0);

  /* The cross dismisses without invoking any action, even where the message
     carries a default. */
  sent.length = 0;
  ctx.showNotification({
    id: 503, app_name: 'Mail', summary: 'Dismiss me', body: 'body',
    timeout: 0, actions: [{ key: 'default', label: 'Open' }],
  });
  card = groups[0].el;
  const close = card.querySelector('.notification-dismiss');
  assert.equal(trackEvent(close, 'click').stopped, true);
  assert.deepEqual(only(), []);
  assert.equal(trackEvent(close, 'mousedown').stopped, true);
  assert.deepEqual(only(), [{ type: 'notification.dismiss', id: 503 }]);
  assert.equal(strip.children.length, 0);
});

test('visible centre entry opens and closes the centre; rows act, forget, clear, and show empty state', () => {
  const env = makeEnv();
  const { ctx, sent, notificationCentreEl, outputs, doc } = env;
  const barEl = new El('div', doc);
  const entry = new El('button', doc);
  entry.className = 'notifications-entry module';
  barEl.append(entry);
  outputs.get('DP-1').barEl = barEl;
  ctx.wireNotificationEntry(entry);
  assert.equal(entry.textContent, '󰂚');

  let tracked = trackEvent(entry, 'click');
  assert.equal(tracked.stopped, true);
  assert.equal(notificationCentreEl.hidden, false);
  assert.ok(sent.some((m) => m.type === 'notification.list'));
  assert.equal(entry.getAttribute('aria-expanded'), 'true');
  assert.equal(entry.classList.contains('open'), true);

  tracked = trackEvent(entry, 'click');
  assert.equal(tracked.stopped, true);
  assert.equal(notificationCentreEl.hidden, true);
  assert.equal(entry.getAttribute('aria-expanded'), 'false');
  assert.equal(entry.classList.contains('open'), false);

  const now = Math.floor(Date.now() / 1000);
  ctx.applyNotificationHistory([
    {
      id: 11, app_name: 'mail', summary: 'newest', body: 'hello', urgency: 1,
      timeout: -1, at: now - 30,
      actions: [{ key: 'default', label: 'Open' }, { key: 'reply', label: 'Reply' }],
    },
    {
      id: 12, app_name: 'chat', summary: 'older', body: '', urgency: 1,
      timeout: -1, at: now - 120, actions: [],
    },
  ]);
  assert.equal(entry.textContent, '󰂚 2');

  ctx.toggleNotificationCentre();
  let dialog = notificationCentreEl.children[0];
  let list = dialog.children[0];
  let rows = list.children.filter((el) => el.classList.contains('notification-centre-row'));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].querySelector('.notification-centre-app').textContent, 'mail');
  assert.equal(rows[0].querySelector('.notification-centre-summary').textContent, 'newest');
  assert.equal(rows[0].querySelector('.notification-centre-body').textContent, 'hello');

  const reply = rows[0].querySelector('.notification-centre-actions').children[0];
  sent.length = 0;
  tracked = trackEvent(reply, 'click');
  assert.equal(tracked.stopped, true);
  assert.deepEqual(plain(sent), [{ type: 'notification.action', id: 11, action: 'reply' }]);
  assert.equal(notificationCentreEl.hidden, false);

  sent.length = 0;
  tracked = trackEvent(rows[0], 'click');
  assert.equal(tracked.stopped, true);
  assert.deepEqual(plain(sent), [{ type: 'notification.action', id: 11, action: 'default' }]);

  /* A row without a default action does nothing at all and still stops the
     click from reaching the document. */
  sent.length = 0;
  tracked = trackEvent(rows[1], 'click');
  assert.equal(tracked.stopped, true);
  assert.deepEqual(plain(sent), []);

  sent.length = 0;
  tracked = trackEvent(rows[0].querySelector('.notification-centre-forget'), 'click');
  assert.equal(tracked.stopped, true);
  assert.deepEqual(plain(sent), [{ type: 'notification.forget', id: 11 }]);
  assert.equal(notificationCentreEl.hidden, false);

  sent.length = 0;
  tracked = trackEvent(dialog.children[1].children[0], 'click');
  assert.equal(tracked.stopped, true);
  assert.deepEqual(plain(sent), [{ type: 'notification.forget' }]);

  /* Empty history empties the list and says so. */
  ctx.applyNotificationHistory([]);
  assert.equal(entry.textContent, '󰂚');
  dialog = notificationCentreEl.children[0];
  list = dialog.children[0];
  rows = list.children.filter((el) => el.classList.contains('notification-centre-row'));
  assert.equal(rows.length, 0);
  const empty = list.querySelector('.notification-centre-empty');
  assert.equal(empty.textContent, 'No notifications.');

  ctx.toggleNotificationCentre();
  assert.equal(notificationCentreEl.hidden, true);
  assert.equal(entry.getAttribute('aria-expanded'), 'false');
});
