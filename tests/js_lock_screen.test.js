/* SPDX-License-Identifier: MIT
 *
 * The lock screen logic, without a browser.
 *
 * Loads the real data/shell/lock.js against a minimal DOM stub and drives the
 * functions directly: deterministic layout keys, the unchanged-layout redraw
 * skip, fresh-lock state reset, generation-gated errors, submit guards, the
 * two-frame painted handshake with stale-generation cancellation, focus
 * helpers, the unknown-active-output fallback, and the form's Tab trap.
 *
 *   node tests/js_lock_screen.test.js
 *
 * Exits non-zero on failure.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;

function check(what, ok) {
  console.log(`${ok ? 'ok   ' : 'not ok'} ${what}`);
  if (!ok) failures++;
}

/* ------------------------------------------------------------------------ *
 * Minimal DOM stub
 * ------------------------------------------------------------------------ */

let activeElement = null;
let createdCount = 0;

function detachActive(node) {
  if (!activeElement) return;
  for (let n = activeElement; n; n = n.parentElement) {
    if (n === node) {
      activeElement._focused = false;
      activeElement = null;
      return;
    }
  }
}

class El {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.parentElement = null;
    this._classes = new Set();
    this.hidden = false;
    this.textContent = '';
    this.attrs = {};
    this.listeners = {};
    this.style = {};
    this._focused = false;
    this.disabled = false;
    this.value = '';
  }
  get className() {
    return [...this._classes].join(' ');
  }
  set className(value) {
    this._classes = new Set(String(value).split(/\s+/).filter(Boolean));
  }
  get classList() {
    const self = this;
    return {
      add: (...names) => names.forEach((name) => self._classes.add(name)),
      remove: (...names) => names.forEach((name) => self._classes.delete(name)),
      toggle: (name, on) => {
        const want = on === undefined ? !self._classes.has(name) : !!on;
        if (want) self._classes.add(name);
        else self._classes.delete(name);
        return want;
      },
      contains: (name) => self._classes.has(name),
    };
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return this.attrs[name] ?? null; }
  removeAttribute(name) { delete this.attrs[name]; }
  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentElement) node.parentElement.removeChild(node);
      node.parentElement = this;
      this.children.push(node);
    }
  }
  appendChild(node) { this.append(node); return node; }
  removeChild(node) {
    if (!node) return;
    const had = this.children.includes(node);
    this.children = this.children.filter((child) => child !== node);
    if (had) detachActive(node);
    if (node.parentElement === this) node.parentElement = null;
  }
  replaceChildren(...nodes) {
    for (const child of [...this.children]) {
      detachActive(child);
      child.parentElement = null;
    }
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  focus() {
    if (!isInDocument(this)) return;
    if (activeElement && activeElement !== this) activeElement._focused = false;
    activeElement = this;
    this._focused = true;
  }
  blur() {
    this._focused = false;
    if (activeElement === this) activeElement = null;
  }
  querySelector(selector) {
    const want = String(selector).replace(/^\./, '');
    const stack = [...this.children];
    while (stack.length) {
      const el = stack.shift();
      if (el._classes.has(want)) return el;
      stack.push(...el.children);
    }
    return null;
  }
  querySelectorAll(selector) {
    const want = String(selector).replace(/^\./, '');
    const out = [];
    const walk = (el) => {
      for (const child of el.children) {
        if (child._classes.has(want)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

const document = {
  documentElement: new El('html'),
  createElement(tag) {
    createdCount++;
    return new El(tag);
  },
  get activeElement() { return activeElement; },
  set activeElement(value) {
    if (activeElement && activeElement !== value) activeElement._focused = false;
    activeElement = value || null;
    if (activeElement) activeElement._focused = true;
  },
};

function isInDocument(el) {
  for (let n = el; n; n = n.parentElement) {
    if (n === document.documentElement) return true;
  }
  return false;
}

/* ------------------------------------------------------------------------ *
 * Stubs the rest of the shell would provide
 * ------------------------------------------------------------------------ */

const lockElEl = new El('div');
document.documentElement.append(lockElEl);

const outputs = new Map();
let activeOut = 'DP-1';
const sent = [];

let frameSeq = 0;
const frameQueue = [];

function requestAnimationFrame(fn) {
  frameQueue.push(fn);
  return ++frameSeq;
}

function activeOutputName() { return activeOut; }

function dockToOutput(pane, output) {
  const rect = output && output.rect;
  if (!rect) return;
  pane.style.left = `${rect.x}px`;
  pane.style.top = `${rect.y}px`;
  pane.style.width = `${rect.width}px`;
  pane.style.height = `${rect.height}px`;
}

function clockFormat() { return null; }
function clockHourOptions() { return {}; }
function isKeyChord(event, chord) {
  return !!event && typeof event.key === 'string'
    && event.key.toLowerCase() === String(chord).toLowerCase();
}
function isRepeatKeydown(event) { return event?.repeat === true; }
function send(message) { sent.push(message); }
function armClockTick() {}
function syncExtensionOverlays() {}
function relayoutAll() {}
function syncOskVisibility() {}

Object.assign(globalThis, {
  document,
  outputs,
  lockEl: lockElEl,
  lockTransparent: false,
  oskMode: 'auto',
  oskPinned: false,
  clockConfig: { hour12: false },
  CLOCK_DAYS_LONG: [
    'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
  ],
  CLOCK_MONTHS_LONG: [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ],
  activeOutputName,
  dockToOutput,
  clockFormat,
  clockHourOptions,
  isKeyChord,
  isRepeatKeydown,
  send,
  armClockTick,
  syncExtensionOverlays,
  relayoutAll,
  syncOskVisibility,
  requestAnimationFrame,
});

/* ------------------------------------------------------------------------ *
 * Load the real script and expose its top-level state
 * ------------------------------------------------------------------------ */

const lockSource = fs.readFileSync(
  path.join(__dirname, '..', 'data', 'shell', 'lock.js'), 'utf8');

const EXPORTS = `
;globalThis.__lock = {
  lockLayoutKeyNow, refreshLockScreenForLayout, renderLockScreen,
  applySessionLock, applySessionUnlock, applySessionLockError, lockSubmit,
  lockAnnounceDrawn, lockFocusInForm, lockIsUp, lockTimeText, lockDateText,
  lockAnnouncementText, focusLockInput, recoverLockInputFocus,
  get lockGeneration() { return lockGeneration; },
  set lockGeneration(v) { lockGeneration = v; },
  get lockPassword() { return lockPassword; },
  set lockPassword(v) { lockPassword = v; },
  get lockError() { return lockError; },
  set lockError(v) { lockError = v; },
  get lockBusy() { return lockBusy; },
  set lockBusy(v) { lockBusy = v; },
  get lockCanAuthenticate() { return lockCanAuthenticate; },
  get lockAnnounceText() { return lockAnnounceText; },
  set lockAnnounceText(v) { lockAnnounceText = v; },
  get lockLayoutKey() { return lockLayoutKey; },
  get lockInputEl() { return lockInputEl; },
  get lockFormEl() { return lockFormEl; },
  get lockAnnounceEl() { return lockAnnounceEl; },
  get lockClockEls() { return lockClockEls; },
  get lockEl() { return lockEl; }
};
`;

vm.runInThisContext(`${lockSource}\n${EXPORTS}\n`, {
  filename: 'data/shell/lock.js',
});
const X = globalThis.__lock;

/* ------------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------------ */

function resetLock() {
  X.applySessionUnlock();
  sent.length = 0;
  frameQueue.length = 0;
  document.activeElement = null;
  document.documentElement._classes.clear();
  outputs.clear();
  activeOut = 'DP-1';
}

function setOutput(name, rect) {
  outputs.set(name, { name, rect: rect ? { ...rect } : rect });
}

function makeOutputs(...entries) {
  outputs.clear();
  for (const [name, rect] of entries) setOutput(name, rect);
}

function runFrameBatch() {
  const batch = frameQueue.splice(0);
  for (const fn of batch) fn(0);
  return batch.length;
}

function flushFrames(maxBatches = 30) {
  let batches = 0;
  while (frameQueue.length > 0 && batches < maxBatches) {
    runFrameBatch();
    batches++;
  }
  return batches;
}

function fire(el, type, event = {}) {
  const ev = {
    target: el,
    preventDefault() {},
    stopPropagation() { ev._stopped = true; },
    ...event,
  };
  for (const fn of el.listeners[type] ?? []) fn(ev);
  return ev;
}

function fireBubbling(el, type, event = {}) {
  const ev = {
    target: el,
    preventDefault() {},
    stopPropagation() { ev._stopped = true; },
    ...event,
  };
  for (let node = el; node && !ev._stopped; node = node.parentElement) {
    for (const fn of node.listeners[type] ?? []) fn(ev);
  }
  return ev;
}

function collectStops(form) {
  const stops = [];
  const walk = (el) => {
    for (const child of el.children ?? []) {
      if (child.hidden) continue;
      const tag = String(child.tagName ?? '').toLowerCase();
      if ((tag === 'button' || tag === 'input' || tag === 'select'
        || tag === 'textarea') && !child.disabled) stops.push(child);
      walk(child);
    }
  };
  walk(form);
  return stops;
}

const drawnMessages = (generation) => sent.filter(
  (m) => m.type === 'session.lock.drawn'
    && (generation === undefined || m.generation === generation));

/* The hardened shell disables the controls when PAM is unavailable; use that
 * as the capability probe for behaviours added by sibling hardening work
 * (no-auth submit guard, stale-output fallback, Tab bubbling from the input).
 * The base shell still gets the shared checks below. */
resetLock();
applySessionLockForProbe();
function applySessionLockForProbe() {
  X.applySessionLock(1, false);
  flushFrames();
}
const hardenedLock = !!(X.lockInputEl && X.lockInputEl.disabled === true);
resetLock();

/* ------------------------------------------------------------------------ *
 * lockLayoutKeyNow: deterministic sorting
 * ------------------------------------------------------------------------ */

{
  resetLock();
  makeOutputs(
    ['HDMI-A-1', { x: 1920, y: 0, width: 1920, height: 1080 }],
    ['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }],
    ['NoRect', null],
  );
  activeOut = 'DP-1';
  const first = X.lockLayoutKeyNow();

  makeOutputs(
    ['NoRect', null],
    ['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }],
    ['HDMI-A-1', { x: 1920, y: 0, width: 1920, height: 1080 }],
  );
  const second = X.lockLayoutKeyNow();

  check('the lock layout key is independent of output insertion order',
    first === second);
  check('the lock layout key names the active output and sorts output names',
    first === 'DP-1|DP-1:0,0,1920,1080;HDMI-A-1:1920,0,1920,1080;NoRect');
  check('an output without a rectangle is keyed by its name alone',
    first.includes(';NoRect'));

  activeOut = 'HDMI-A-1';
  check('changing the active output changes the key',
    X.lockLayoutKeyNow().startsWith('HDMI-A-1|'));
  activeOut = 'DP-1';
}

/* ------------------------------------------------------------------------ *
 * refreshLockScreenForLayout: unchanged layout skip
 * ------------------------------------------------------------------------ */

{
  resetLock();
  makeOutputs(['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }]);
  activeOut = 'DP-1';
  X.applySessionLock(2, true);
  flushFrames();

  const paneBefore = X.lockEl.children[0];
  const inputBefore = X.lockInputEl;
  const keyBefore = X.lockLayoutKey;
  const drawsBefore = drawnMessages().length;
  const createsBefore = createdCount;

  X.refreshLockScreenForLayout();
  check('an unchanged output layout does not rebuild the lock screen',
    X.lockEl.children[0] === paneBefore
    && X.lockInputEl === inputBefore
    && createdCount === createsBefore
    && X.lockLayoutKey === keyBefore);

  outputs.get('DP-1').rect = { x: 10, y: 20, width: 1280, height: 720 };
  X.refreshLockScreenForLayout();
  check('a changed output layout rebuilds the lock screen in place',
    X.lockEl.children[0] !== paneBefore
    && X.lockInputEl !== inputBefore
    && createdCount > createsBefore
    && X.lockLayoutKey !== keyBefore);
  check('a layout redraw does not repeat the painted handshake',
    drawnMessages().length === drawsBefore);

  X.applySessionUnlock();
  outputs.get('DP-1').rect = { x: 0, y: 0, width: 800, height: 600 };
  X.refreshLockScreenForLayout();
  check('a layout refresh while unlocked draws nothing',
    X.lockEl.hidden === true && X.lockEl.children.length === 0);
}

/* ------------------------------------------------------------------------ *
 * Fresh lock: password, error, busy and announcement reset
 * ------------------------------------------------------------------------ */

{
  resetLock();
  makeOutputs(['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }]);
  activeOut = 'DP-1';
  X.applySessionLock(10, true);
  flushFrames();

  const field = X.lockInputEl;
  field.value = 'half-typed';
  fire(field, 'input');
  check('typing updates the in-memory password', X.lockPassword === 'half-typed');

  X.lockError = 'Old refusal';
  X.lockBusy = true;
  X.lockAnnounceText = 'Old refusal';
  X.lockAnnounceEl.textContent = 'Old refusal';

  X.applySessionLock(10, true);
  flushFrames();
  check('the same lock generation keeps typed state and refusal',
    X.lockPassword === 'half-typed'
    && X.lockError === 'Old refusal'
    && X.lockBusy === true
    && X.lockAnnounceText === 'Old refusal');

  X.applySessionLock(11, true);
  check('a fresh lock clears password, error and busy synchronously',
    X.lockPassword === '' && X.lockError === '' && X.lockBusy === false);
  check('a fresh lock restarts the live-region announcement',
    X.lockAnnounceEl.textContent === ''
    && X.lockAnnounceText !== 'Old refusal');
  check('the fresh lock form starts with an empty password box',
    X.lockInputEl.value === '');
  flushFrames();
  check('the fresh lock announces the new locked state',
    (X.lockAnnounceEl.textContent ?? '').startsWith('Session locked at '));
}

/* ------------------------------------------------------------------------ *
 * applySessionLockError: generation gating
 * ------------------------------------------------------------------------ */

{
  resetLock();
  makeOutputs(['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }]);
  activeOut = 'DP-1';
  X.applySessionLock(20, true);
  flushFrames();

  X.lockPassword = 'still-typed';
  X.lockBusy = true;
  const createsBefore = createdCount;
  X.applySessionLockError(19, 'Stale refusal');
  check('an error for an old generation is ignored without a redraw',
    X.lockBusy === true
    && X.lockPassword === 'still-typed'
    && X.lockError === ''
    && createdCount === createsBefore);
  check('and the form does not show the stale refusal',
    X.lockFormEl.querySelector('lock-message').textContent === '');

  X.applySessionLockError(20, 'Sorry, try again.');
  check('an error for the live generation clears busy and the password',
    X.lockBusy === false
    && X.lockPassword === ''
    && X.lockError === 'Sorry, try again.');
  flushFrames();
  check('the refusal is drawn on the rebuilt form',
    X.lockFormEl.querySelector('lock-message').textContent === 'Sorry, try again.');
  check('and the rebuilt password box is empty', X.lockInputEl.value === '');

  X.lockPassword = 'again';
  X.lockBusy = true;
  X.applySessionLockError(20, '');
  flushFrames();
  check('an empty refusal falls back to the default wrong-password text',
    X.lockError === 'Wrong password.'
    && X.lockFormEl.querySelector('lock-message').textContent === 'Wrong password.');

  X.lockPassword = 'again';
  X.lockBusy = true;
  X.applySessionLockError(20, null);
  flushFrames();
  check('a non-string refusal falls back to the default wrong-password text',
    X.lockError === 'Wrong password.');
}

/* ------------------------------------------------------------------------ *
 * lockSubmit: empty / busy / locked guards and Enter submission
 * ------------------------------------------------------------------------ */

{
  resetLock();
  X.lockPassword = 'secret';
  sent.length = 0;
  X.lockSubmit();
  check('lockSubmit sends nothing when the session is not locked',
    X.lockBusy === false && sent.every((m) => m.type !== 'session.unlock'));

  makeOutputs(['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }]);
  activeOut = 'DP-1';
  X.applySessionLock(30, true);
  flushFrames();
  sent.length = 0;

  X.lockPassword = '';
  X.lockSubmit();
  check('lockSubmit sends nothing for an empty password',
    X.lockBusy === false && sent.every((m) => m.type !== 'session.unlock'));

  X.lockPassword = 'secret';
  X.lockSubmit();
  const attempt = sent.find((m) => m.type === 'session.unlock');
  check('lockSubmit sends the generation and password to the compositor',
    !!attempt && attempt.generation === 30 && attempt.password === 'secret');
  check('a submitted attempt marks the box busy and disables it',
    X.lockBusy === true && X.lockInputEl.disabled === true);

  const sentBeforeBusy = sent.length;
  X.lockPassword = 'second';
  X.lockSubmit();
  check('a second lockSubmit while busy is dropped',
    sent.length === sentBeforeBusy && X.lockBusy === true);

  X.applySessionLockError(30, 'Wrong.');
  flushFrames();
  sent.length = 0;

  const input = X.lockInputEl;
  input.value = 'from-input';
  fire(input, 'keydown', { key: 'Enter', repeat: true });
  check('a held Enter repeat does not submit again',
    X.lockBusy === false && sent.every((m) => m.type !== 'session.unlock'));
  fire(input, 'keydown', { key: 'Enter' });
  const enterAttempt = sent.find((m) => m.type === 'session.unlock');
  check('Enter in the password box submits the current field value',
    !!enterAttempt && enterAttempt.generation === 30
    && enterAttempt.password === 'from-input');
}

/* ------------------------------------------------------------------------ *
 * lockSubmit and the form when PAM cannot authenticate
 * ------------------------------------------------------------------------ */

{
  resetLock();
  makeOutputs(['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }]);
  activeOut = 'DP-1';
  X.applySessionLock(31, false);
  flushFrames();

  const message = X.lockFormEl.querySelector('lock-message');
  check('a session without authentication still draws the lock screen and says why',
    X.lockEl.hidden === false
    && message.className.includes('lock-message-error')
    && message.textContent.includes('cannot check a password'));
  check('and announces the same state to a reader',
    (X.lockAnnounceEl.textContent ?? '').includes('cannot check a password')
    && X.lockCanAuthenticate === false);

  if (hardenedLock) {
    const input = X.lockInputEl;
    const unlock = X.lockFormEl.querySelector('lock-unlock');
    check('without authentication the password box and Unlock are disabled',
      input.disabled === true && unlock.disabled === true);
    X.lockPassword = 'secret';
    sent.length = 0;
    X.lockSubmit();
    fire(unlock, 'click');
    check('and no unlock attempt can be sent',
      sent.every((m) => m.type !== 'session.unlock')
      && X.lockBusy === false);
  }
}

/* ------------------------------------------------------------------------ *
 * lockAnnounceDrawn: two-frame handshake and stale-generation cancel
 * ------------------------------------------------------------------------ */

{
  resetLock();
  makeOutputs(['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }]);
  activeOut = 'DP-1';
  sent.length = 0;
  X.applySessionLock(40, true);

  check('the drawn handshake waits before sending any message',
    drawnMessages(40).length === 0);
  runFrameBatch();
  check('after one animation frame the handshake is still pending',
    drawnMessages(40).length === 0);

  X.lockInputEl.blur();
  check('blurring the lock input clears the active element',
    document.activeElement === null);
  runFrameBatch();
  const drawn40 = drawnMessages(40);
  check('the second animation frame sends session.lock.drawn with its generation',
    drawn40.length === 1 && drawn40[0].generation === 40
    && sent.filter((m) => m.type === 'session.lock.drawn').length === 1);
  check('and the handshake restores a lost focus into the password box',
    document.activeElement === X.lockInputEl && X.lockInputEl._focused === true);

  resetLock();
  makeOutputs(['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }]);
  activeOut = 'DP-1';
  sent.length = 0;
  X.applySessionLock(42, true);
  runFrameBatch();
  X.applySessionUnlock();
  runFrameBatch();
  check('a lock that ended during the two frames is not answered for',
    drawnMessages(42).length === 0);

  resetLock();
  makeOutputs(['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }]);
  activeOut = 'DP-1';
  sent.length = 0;
  X.applySessionLock(43, true);
  X.applySessionLock(44, true);
  flushFrames();
  check('a superseded lock generation never sends its handshake',
    drawnMessages(43).length === 0);
  check('the newest later lock sends exactly one handshake',
    drawnMessages(44).length === 1);

  resetLock();
  makeOutputs(['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }]);
  activeOut = 'DP-1';
  sent.length = 0;
  const savedRaf = globalThis.requestAnimationFrame;
  delete globalThis.requestAnimationFrame;
  try {
    X.applySessionLock(45, true);
  } finally {
    globalThis.requestAnimationFrame = savedRaf;
  }
  check('without an animation clock the handshake is sent immediately',
    drawnMessages(45).length === 1);
}

/* ------------------------------------------------------------------------ *
 * lockFocusInForm and focus recovery
 * ------------------------------------------------------------------------ */

{
  resetLock();
  makeOutputs(['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }]);
  activeOut = 'DP-1';
  X.applySessionLock(50, true);
  flushFrames();

  const form = X.lockFormEl;
  const input = X.lockInputEl;
  const unlock = form.querySelector('lock-unlock');
  const outside = new El('div');
  document.documentElement.append(outside);

  check('the password box and controls are inside the lock form',
    X.lockFocusInForm(input) === true
    && X.lockFocusInForm(form) === true
    && X.lockFocusInForm(unlock) === true);
  check('elements outside the lock form are not in it',
    X.lockFocusInForm(outside) === false
    && X.lockFocusInForm(null) === false
    && X.lockFocusInForm(document.documentElement) === false);

  outside.focus();
  check('focus moved outside the form', document.activeElement === outside);
  X.lockAnnounceDrawn(50);
  flushFrames();
  check('focus recovery returns the caret to the password box',
    document.activeElement === input);

  unlock.focus();
  X.lockAnnounceDrawn(50);
  flushFrames();
  check('focus already on a form button is left where the user put it',
    document.activeElement === unlock);
}

/* ------------------------------------------------------------------------ *
 * Fallback form mount when no output matches the active name
 * ------------------------------------------------------------------------ */

{
  resetLock();
  outputs.clear();
  activeOut = 'STALE';
  X.applySessionLock(60, true);
  flushFrames();
  check('with no known outputs the fallback pane still mounts one password form',
    X.lockEl.children.length === 1
    && !!X.lockEl.children[0].querySelector('lock-form')
    && !!X.lockInputEl
    && document.activeElement === X.lockInputEl);
  check('the fallback layout key keeps the stale active output out of the rows',
    X.lockLayoutKey === 'STALE|');

  resetLock();
  makeOutputs(['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }]);
  activeOut = 'STALE';
  X.applySessionLock(61, true);
  flushFrames();
  check('a stale active output still draws a pane for each remaining monitor',
    X.lockEl.children.length === 1);
  if (hardenedLock) {
    const panesWithForm = X.lockEl.children.filter(
      (pane) => !!pane.querySelector('lock-form'));
    check('and mounts exactly one fallback form on the first pane',
      panesWithForm.length === 1
      && panesWithForm[0] === X.lockEl.children[0]
      && X.lockEl.children[0].querySelectorAll('lock-form').length === 1
      && !!X.lockInputEl
      && document.activeElement === X.lockInputEl);
  }
}

/* ------------------------------------------------------------------------ *
 * Tab trap: input through the form buttons
 * ------------------------------------------------------------------------ */

{
  resetLock();
  makeOutputs(['DP-1', { x: 0, y: 0, width: 1920, height: 1080 }]);
  activeOut = 'DP-1';
  X.applySessionLock(70, true);
  flushFrames();

  const form = X.lockFormEl;
  const input = X.lockInputEl;
  const unlock = form.querySelector('lock-unlock');
  const keyboard = form.querySelector('lock-keyboard');
  const stops = collectStops(form);
  check('the Tab trap sees the password box and Unlock button',
    stops.includes(input) && stops.includes(unlock) && stops.length >= 2);
  check('and the keyboard button when the shell offers one',
    !keyboard || stops.includes(keyboard));

  let prevented = 0;
  const pressTab = (shiftKey = false) => {
    let didPrevent = 0;
    fire(form, 'keydown', {
      key: 'Tab',
      shiftKey,
      preventDefault() { didPrevent++; },
    });
    prevented += didPrevent;
    return didPrevent;
  };

  check('the password box starts focused', document.activeElement === input);
  check('Tab from the password box moves to the next control and is trapped',
    pressTab(false) === 1 && document.activeElement === stops[1]);

  for (let i = 2; i < stops.length; i++) pressTab(false);
  check('Tab walks through every enabled button in the form',
    document.activeElement === stops[stops.length - 1]);
  pressTab(false);
  check('Tab wraps from the last control back to the password box',
    document.activeElement === stops[0]);
  pressTab(true);
  check('Shift-Tab wraps from the password box to the last control',
    document.activeElement === stops[stops.length - 1]);
  pressTab(true);
  check('Shift-Tab walks backwards through the controls',
    document.activeElement === stops[Math.max(0, stops.length - 2)]);
  check('every trapped Tab press called preventDefault', prevented === stops.length + 2);

  if (hardenedLock) {
    stops[0].focus();
    fireBubbling(input, 'keydown', { key: 'Tab' });
    check('Tab pressed in the input bubbles up to the form trap',
      document.activeElement === unlock);
  }

  X.lockPassword = 'secret';
  X.lockSubmit();
  flushFrames();
  const busyStops = collectStops(X.lockFormEl);
  check('a busy form skips its disabled password box and Unlock button',
    !busyStops.includes(X.lockInputEl)
    && !busyStops.includes(X.lockFormEl.querySelector('lock-unlock')));
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
