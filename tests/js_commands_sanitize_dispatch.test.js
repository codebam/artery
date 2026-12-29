/* SPDX-License-Identifier: MIT
 *
 * Unit tests for data/shell/commands.js quoting, inbound sanitization, command
 * numeric coercion, view/mode dispatch guards, and viewport delivery safety.
 *
 * Loads the real data/shell/commands.js inside a fresh node:vm context per test
 * with minimal DOM/shell stubs — no browser, no sibling shell scripts, and no
 * layout/extension handlers. Internal lexicals (pendingViewReplay,
 * initialConfigReady) are bridged out by a tiny export snippet appended to the
 * script source for the vm run.
 *
 *   node --test tests/js_commands_sanitize_dispatch.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const COMMANDS_PATH = path.join(__dirname, '..', 'data', 'shell', 'commands.js');
const COMMANDS_SOURCE = fs.readFileSync(COMMANDS_PATH, 'utf8');

const EXPORT_SNIPPET = `
;globalThis.__commandsApi = {
  shQuote,
  handleShellCommand,
  inboundId,
  inboundSignedId,
  inboundAmount,
  INBOUND_WS_REF,
  inboundNotification,
  sanitizeInbound,
  dispatchViewport,
  deliverViewportMessage,
  pendingViewReplay,
  MAX_PENDING_VIEW_REPLAY,
  get initialConfigReady() { return initialConfigReady; },
  set initialConfigReady(value) { initialConfigReady = value; },
  get focusedId() { return focusedId; },
  set focusedId(value) { focusedId = value; },
  get currentMode() { return currentMode; },
  set currentMode(value) { currentMode = value; },
};
`;

function createCommandsEnv(overrides = {}) {
  const sent = [];
  const warnings = [];
  const errors = [];
  const calls = [];
  const windowListeners = Object.create(null);

  const record = (name, result) => (...args) => {
    calls.push({ name, args });
    return result;
  };

  const baseSandbox = {
    console: {
      log() {},
      warn: (...args) => { warnings.push(args.map(String).join(' ')); },
      error: (...args) => { errors.push(args.map(String).join(' ')); },
    },
    window: {
      location: { href: 'file:///shell/index.html' },
      addEventListener(type, fn) {
        (windowListeners[type] ??= []).push(fn);
      },
      removeEventListener() {},
      dispatchEvent() { return true; },
    },
    document: {
      documentElement: {
        style: { setProperty() {}, removeProperty() {} },
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      },
      body: {
        style: { setProperty() {} },
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      },
      head: { append() {}, appendChild: (node) => node },
      addEventListener() {},
      removeEventListener() {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({
        style: {},
        dataset: {},
        classList: { add() {}, remove() {} },
        addEventListener() {},
        append() {},
        remove() {},
      }),
    },
    location: { href: 'file:///shell/index.html' },
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    send: (message) => { sent.push(message); },

    // Shell state shared with commands.js through the context global.
    views: new Map(),
    outputs: new Map([['eDP-1', { name: 'eDP-1', workspace: 1 }]]),
    workspaces: new Map(),
    selectedIds: new Set(),
    disabledRuleNames: new Set(),
    fullscreens: new Map(),
    keyNavState: new Map(),
    focusedId: null,
    currentMode: 'default',
    pendingSplit: null,
    notificationDndManual: false,

    // Minimal shell helpers referenced by the handlers under test.
    activeOutputName: () => 'eDP-1',
    activeWorkspace: () => 1,
    layoutModeOf: () => 'scrolling',
    tilingModeOf: () => 'master',
    clearSelection: record('clearSelection'),
    toggleClipboard: record('toggleClipboard'),
    toggleLauncher: record('toggleLauncher'),
    toggleNotificationCentre: record('toggleNotificationCentre'),
    switchWorkspace: record('switchWorkspace'),
    moveToWorkspace: record('moveToWorkspace'),
    stepWorkspaceOnActive: record('stepWorkspaceOnActive'),
    workspaceBack: record('workspaceBack'),
    stepWorkspace: record('stepWorkspace'),
    setMaximized: record('setMaximized'),
    setMinimized: record('setMinimized'),
    isFullscreen: () => false,
    renderBars: record('renderBars'),
    relayoutAll: record('relayoutAll'),
    closeTrayMenu: record('closeTrayMenu'),
    setActiveOutput: record('setActiveOutput'),
    syncWindowTitle: record('syncWindowTitle'),
    reapplyWindowRule: record('reapplyWindowRule'),
    notifyShellExtensionsState: record('notifyShellExtensionsState'),
    flushSessionSave() {},
    // Optional layout-specific focus hooks (absent in slim builds, or no-ops).
    matrixFocused() {},
    canvasFocused() {},
    findLeaf: () => null,
    hostOfWorkspace: () => null,
    workspaceOf: () => null,
  };

  let extra = { ...overrides };
  let ctx;
  // Retry on a fresh context if this commands.js variant touches an additional
  // top-level lexical from another shell script (e.g. an extension registry).
  for (;;) {
    ctx = Object.assign({}, baseSandbox, extra);
    vm.createContext(ctx);
    try {
      vm.runInContext(`${COMMANDS_SOURCE}\n${EXPORT_SNIPPET}\n`, ctx, {
        filename: 'data/shell/commands.js',
      });
      break;
    } catch (error) {
      const match = /^(\w+) is not defined$/.exec(error?.message ?? '');
      if (!match || Object.hasOwn(extra, match[1])) throw error;
      extra = Object.assign({}, extra, {
        [match[1]]: /Registry|Sources|State$/.test(match[1])
          ? new Map() : function noop() {},
      });
    }
  }

  const api = ctx.__commandsApi;
  const callsOf = (name) => calls.filter((entry) => entry.name === name);
  return {
    ctx, api, sent, warnings, errors, calls, callsOf, windowListeners,
  };
}

function countTreeRows(rows) {
  let total = 0;
  for (const row of rows) {
    total += 1 + countTreeRows(Array.isArray(row.children) ? row.children : []);
  }
  return total;
}

/* ------------------------------------------------------------------------ *
 * shQuote
 * ------------------------------------------------------------------------ */

test('shQuote wraps words in single quotes and escapes embedded quotes', () => {
  const { api } = createCommandsEnv();
  assert.equal(api.shQuote('https://example.com'), "'https://example.com'");
  assert.equal(api.shQuote("a'b"), "'a'\\''b'");
  assert.equal(api.shQuote("''"), "''\\'''\\'''");
  assert.equal(api.shQuote(''), "''");
});

test('shQuote neutralizes dollar, backticks and backslashes by single quoting', () => {
  const { api } = createCommandsEnv();
  const hostile = '$(touch /tmp/pwn)`id` $HOME \\';
  const quoted = api.shQuote(hostile);
  assert.equal(quoted, `'${hostile}'`);
  assert.ok(quoted.startsWith("'") && quoted.endsWith("'"));
});

test('shQuote strips NUL bytes so /bin/sh cannot truncate the line', () => {
  const { api } = createCommandsEnv();
  assert.equal(api.shQuote('ab\0cd\0\0ef'), "'abcdef'");
  assert.equal(api.shQuote("x\0'y"), "'x'\\''y'");
  assert.ok(!api.shQuote('\0\0').includes('\0'));
});

/* ------------------------------------------------------------------------ *
 * inbound* primitive helpers
 * ------------------------------------------------------------------------ */

test('inboundId accepts only u32 integers and never rounds or coerces', () => {
  const { api } = createCommandsEnv();
  assert.equal(api.inboundId(0), 0);
  assert.equal(api.inboundId(42), 42);
  assert.equal(api.inboundId(0xffffffff), 0xffffffff);
  for (const bad of [-1, 1.5, 0x100000000, NaN, Infinity, '7', null, true, {}]) {
    assert.equal(api.inboundId(bad), null, `inboundId(${String(bad)})`);
  }
});

test('inboundSignedId accepts bounded negative and positive integers', () => {
  const { api } = createCommandsEnv();
  assert.equal(api.inboundSignedId(-1), -1);
  assert.equal(api.inboundSignedId(-0xffffffff), -0xffffffff);
  assert.equal(api.inboundSignedId(0xffffffff), 0xffffffff);
  for (const bad of [-0x100000000, 0x100000000, -2.5, 1.25, NaN, Infinity, '-3', null, false]) {
    assert.equal(api.inboundSignedId(bad), null, `inboundSignedId(${String(bad)})`);
  }
});

test('inboundAmount rounds and clamps to [min, max], rejecting non-numbers', () => {
  const { api } = createCommandsEnv();
  assert.equal(api.inboundAmount(5.4, 0, 10), 5);
  assert.equal(api.inboundAmount(5.5, 0, 10), 6);
  assert.equal(api.inboundAmount(-100, 0, 10), 0);
  assert.equal(api.inboundAmount(100, 0, 10), 10);
  for (const bad of ['5', null, undefined, NaN, Infinity, -Infinity, true]) {
    assert.equal(api.inboundAmount(bad, 0, 10), null);
  }
});

test('INBOUND_WS_REF requires workspace >= 1 or a bounded non-empty string', () => {
  const { api } = createCommandsEnv();
  assert.equal(api.INBOUND_WS_REF(1), 1);
  assert.equal(api.INBOUND_WS_REF(0xffffffff), 0xffffffff);
  for (const bad of [0, -1, 2.5, 0x100000000, NaN, Infinity]) {
    assert.equal(api.INBOUND_WS_REF(bad), null, `numeric ref ${bad}`);
  }
  assert.equal(api.INBOUND_WS_REF('scratchpad'), 'scratchpad');
  assert.equal(api.INBOUND_WS_REF('a'.repeat(128)), 'a'.repeat(128));
  for (const bad of ['', 'a'.repeat(129), null, undefined, true, []]) {
    assert.equal(api.INBOUND_WS_REF(bad), null, `ref ${String(bad)}`);
  }
});

test('inboundNotification rejects non-objects and normalizes urgency/actions/text/timeout', () => {
  const { api } = createCommandsEnv();
  for (const bad of [null, undefined, [], 'n', 7]) {
    assert.equal(api.inboundNotification(bad), null);
  }

  const clean = api.inboundNotification({
    id: 4,
    summary: 's'.repeat(1500),
    app_name: 123,
    urgency: 255,
    timeout: -50,
    actions: [
      { key: 'open', label: 'Open' },
      { key: 'quiet', label: 99 },
      { label: 'no key' },
      null,
      ['array'],
    ],
  });
  assert.equal(clean.summary.length, 1024);
  assert.equal(clean.app_name, '');
  assert.equal(clean.urgency, 2);
  assert.equal(Object.hasOwn(clean, 'timeout'), false);
  assert.deepEqual(
    JSON.parse(JSON.stringify(clean.actions)),
    [{ key: 'open', label: 'Open' }, { key: 'quiet', label: '' }],
  );

  assert.equal(api.inboundNotification({ urgency: -4 }).urgency, 0);
  assert.equal(api.inboundNotification({ urgency: 'bad' }).urgency, 1);
  assert.equal(api.inboundNotification({}).urgency, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(api.inboundNotification({ actions: 'bad' }).actions)), []);

  const timeoutClean = api.inboundNotification({ timeout: 1500.6 });
  assert.equal(timeoutClean.timeout, 1501);
  assert.equal(api.inboundNotification({ timeout: 1e15 }).timeout, 0x7fffffff);
  assert.equal(api.inboundNotification({ app_name: 'n'.repeat(400) }).app_name.length, 256);
});

/* ------------------------------------------------------------------------ *
 * sanitizeInbound
 * ------------------------------------------------------------------------ */

test('sanitizeInbound status.update keeps finite telemetry and rebuilds mounts', () => {
  const { api } = createCommandsEnv();
  const clean = api.sanitizeInbound({
    type: 'status.update',
    cpu: 12.5,
    memory: -1,
    load: 'not-a-number',
    volume: NaN,
    mic_volume: Infinity,
    osd: 'volume',
    mounts: [
      { path: '/', total: 100, free: 40 },
      { path: '', total: 1, free: 1 },
      { path: '/bad', total: 'big', free: 1 },
      { path: '/bad2', total: 1, free: NaN },
      null,
      ['/not-an-object'],
    ],
  });
  assert.ok(clean !== null);
  assert.equal(clean.cpu, 12.5);
  assert.equal(clean.memory, -1);
  assert.equal(clean.osd, 'volume');
  assert.ok(!Object.hasOwn(clean, 'load'));
  assert.ok(!Object.hasOwn(clean, 'volume'));
  assert.ok(!Object.hasOwn(clean, 'mic_volume'));
  assert.deepEqual(JSON.parse(JSON.stringify(clean.mounts)), [{ path: '/', total: 100, free: 40 }]);

  assert.equal(api.sanitizeInbound({ type: 'status.update', osd: 42 }), null);
  assert.equal(api.sanitizeInbound({ type: 'status.update', mounts: {} }), null);
  const tooManyMounts = Array.from({ length: 257 }, (_, i) => ({
    path: `/m${i}`, total: 1, free: 1,
  }));
  assert.equal(api.sanitizeInbound({ type: 'status.update', mounts: tooManyMounts }), null);

  const noMounts = api.sanitizeInbound({ type: 'status.update', mounts: null });
  assert.ok(noMounts !== null && !Object.hasOwn(noMounts, 'mounts'));
});

test('sanitizeInbound tray.update filters items by shape and StatusNotifier status', () => {
  const { api } = createCommandsEnv();
  assert.equal(api.sanitizeInbound({ type: 'tray.update', items: 'bad' }), null);

  const empty = api.sanitizeInbound({ type: 'tray.update' });
  assert.ok(empty !== null && Array.isArray(empty.items) && empty.items.length === 0);

  const statuses = ['active', 'passive', 'needs-attention'];
  const goodRows = statuses.map((status, i) => ({
    id: `item-${i}`,
    title: `Title ${i}`,
    status,
    icon: 'icon-png',
    tooltip: 'tip',
    is_menu: true,
    has_menu: false,
    untrusted_extra: 'drop-me',
  }));
  const clean = api.sanitizeInbound({
    type: 'tray.update',
    items: [
      ...goodRows,
      { id: 'truthy-menu', title: 'x', status: 'active', icon: '', tooltip: '', is_menu: 1 },
      { id: '', title: 'x', status: 'active', icon: '', tooltip: '' },
      { id: 'bad-status', title: 'x', status: 'weird', icon: '', tooltip: '' },
      { id: 'no-icon', title: 'x', status: 'active', tooltip: '' },
      { id: 'long-title', title: 't'.repeat(1025), status: 'active', icon: '', tooltip: '' },
      null,
      [],
    ],
  });
  assert.equal(clean.items.length, 4);
  for (let i = 0; i < 3; i++) {
    assert.equal(clean.items[i].status, statuses[i]);
    assert.equal(clean.items[i].is_menu, true);
    assert.equal(clean.items[i].has_menu, false);
    assert.ok(!Object.hasOwn(clean.items[i], 'untrusted_extra'));
  }
  assert.equal(clean.items[3].is_menu, false); // strict boolean, not truthy

  const flood = api.sanitizeInbound({
    type: 'tray.update',
    items: Array.from({ length: 300 }, (_, i) => ({
      id: `i${i}`, title: '', status: 'passive', icon: '', tooltip: '',
    })),
  });
  assert.equal(flood.items.length, 256);
});

test('sanitizeInbound tray.menu requires a non-empty string id and bounds rows/depth/nodes', () => {
  const { api } = createCommandsEnv();
  assert.equal(api.sanitizeInbound({ type: 'tray.menu', id: 7, items: [] }), null);
  assert.equal(api.sanitizeInbound({ type: 'tray.menu', id: '', items: [] }), null);
  assert.equal(api.sanitizeInbound({ type: 'tray.menu', id: 'x'.repeat(1025), items: [] }), null);
  assert.equal(api.sanitizeInbound({ type: 'tray.menu', id: 'tray', items: 'bad' }), null);
  assert.equal(api.sanitizeInbound({
    type: 'tray.menu', id: 'tray', x: NaN, items: [],
  }), null);

  // Menu row ids may be integer menu ids or non-empty strings; malformed rows drop.
  const clean = api.sanitizeInbound({
    type: 'tray.menu',
    id: 'tray.0',
    x: 10.4,
    items: [
      { id: 0, label: 'Zero', kind: 'weird', enabled: true, toggle: 'bogus', checked: true },
      { id: 'sub', label: 'Sub', kind: 'separator', toggle: 'checkmark', children: 'not-array' },
      { id: '', label: 'empty id' },
      { label: 'missing id' },
      null,
    ],
  });
  assert.equal(clean.x, 10);
  assert.equal(clean.items.length, 2);
  assert.equal(clean.items[0].kind, 'standard');
  assert.equal(clean.items[0].enabled, true);
  assert.equal(clean.items[0].toggle, null);
  assert.equal(clean.items[0].checked, true);
  assert.equal(clean.items[1].kind, 'separator');
  assert.equal(clean.items[1].toggle, 'checkmark');
  assert.equal(clean.items[1].children, undefined);

  // Deeply nested menu is cut off rather than recursing without bound.
  let leaf = { id: 999, label: 'leaf' };
  for (let i = 0; i < 40; i++) leaf = { id: i, label: `lvl${i}`, children: [leaf] };
  const deep = api.sanitizeInbound({ type: 'tray.menu', id: 'deep', items: [leaf] });
  let levels = 0;
  let cursor = deep.items[0];
  while (cursor) {
    levels++;
    cursor = Array.isArray(cursor.children) ? cursor.children[0] : null;
  }
  assert.equal(levels, 17);

  // Total row budget is capped.
  const wide = api.sanitizeInbound({
    type: 'tray.menu',
    id: 'wide',
    items: Array.from({ length: 700 }, (_, i) => ({ id: i, label: `r${i}` })),
  });
  assert.equal(countTreeRows(wide.items), 512);
});

test('sanitizeInbound mpris.update rejects array players', () => {
  const { api } = createCommandsEnv();
  assert.equal(api.sanitizeInbound({ type: 'mpris.update', player: [] }), null);
  assert.equal(api.sanitizeInbound({ type: 'mpris.update', player: ['org.mpris'] }), null);
  assert.equal(api.sanitizeInbound({ type: 'mpris.update', player: 'spotify' }), null);
  assert.equal(api.sanitizeInbound({ type: 'mpris.update', player: 5 }), null);
  const ok = { type: 'mpris.update', player: { bus_name: 'org.mpris.MediaPlayer2.test' } };
  const sanitized = api.sanitizeInbound(ok);
  assert.notEqual(sanitized, null);
  assert.deepEqual({ ...sanitized }, ok);
  assert.equal(sanitized.player, ok.player);
  const omitted = api.sanitizeInbound({ type: 'mpris.update' });
  assert.ok(omitted !== null);
});

test('sanitizeInbound session.restore enforces 1 MiB UTF-8 byte cap', () => {
  const { api } = createCommandsEnv();
  const CAP = 1 << 20;
  assert.equal(api.sanitizeInbound({ type: 'session.restore', state: 123 }), null);
  assert.equal(api.sanitizeInbound({ type: 'session.restore' }), null);

  const exactAscii = { type: 'session.restore', state: 'a'.repeat(CAP) };
  assert.equal(api.sanitizeInbound(exactAscii)?.state, exactAscii.state);
  assert.equal(api.sanitizeInbound({ type: 'session.restore', state: 'a'.repeat(CAP + 1) }), null);

  // Multi-byte text can fit the JS length cap while exceeding 1 MiB of UTF-8.
  const multibyteTooBig = 'é'.repeat(600000);
  assert.ok(multibyteTooBig.length < CAP);
  assert.ok(Buffer.byteLength(multibyteTooBig, 'utf8') > CAP);
  assert.equal(api.sanitizeInbound({ type: 'session.restore', state: multibyteTooBig }), null);

  const exactMultibyte = { type: 'session.restore', state: '\u00e9'.repeat(CAP / 2) };
  assert.equal(api.sanitizeInbound(exactMultibyte)?.state, exactMultibyte.state);
});

test('sanitizeInbound shell.command rejects NaN/Infinity and malformed args', () => {
  const { api } = createCommandsEnv();
  assert.equal(api.sanitizeInbound({ type: 'shell.command', command: '' }), null);
  assert.equal(api.sanitizeInbound({ type: 'shell.command', command: 3 }), null);
  assert.equal(api.sanitizeInbound({ type: 'shell.command', command: 'ok', args: '3' }), null);
  assert.equal(api.sanitizeInbound({ type: 'shell.command', command: 'ok', args: [NaN] }), null);
  assert.equal(api.sanitizeInbound({ type: 'shell.command', command: 'ok', args: [Infinity] }), null);
  assert.equal(api.sanitizeInbound({ type: 'shell.command', command: 'ok', args: [-Infinity] }), null);
  assert.equal(api.sanitizeInbound({ type: 'shell.command', command: 'ok', args: [{}] }), null);
  assert.equal(api.sanitizeInbound({ type: 'shell.command', command: 'ok', args: [null] }), null);

  const def = api.sanitizeInbound({ type: 'shell.command', command: 'ok' });
  assert.deepEqual(JSON.parse(JSON.stringify(def.args)), []);
  const valid = api.sanitizeInbound({
    type: 'shell.command', command: 'ok', args: ['a', 2, true],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(valid.args)), ['a', 2, true]);
});

test('sanitizeInbound refuses malformed payloads across other core cases', () => {
  const { api } = createCommandsEnv();
  assert.equal(api.sanitizeInbound({ type: 'view.added', id: -1 }), null);
  assert.equal(api.sanitizeInbound({ type: 'view.added', id: 1.2 }), null);
  assert.equal(api.sanitizeInbound({ type: 'view.added', id: 1, title: 42 }), null);
  assert.equal(api.sanitizeInbound({ type: 'view.removed', id: '9' }), null);
  assert.equal(api.sanitizeInbound({ type: 'view.props', id: 1, title: 99 }), null);
  assert.equal(api.sanitizeInbound({ type: 'workspace.request', action: '', id: 1 }), null);
  assert.equal(api.sanitizeInbound({ type: 'workspace.request', action: 'goto', id: 0 }), null);
  assert.equal(api.sanitizeInbound({ type: 'workspace.request', action: 'goto', id: 2 }) !== null, true);
  assert.equal(api.sanitizeInbound({ type: 'notification.close', id: -1 }) !== null, true);
  assert.equal(api.sanitizeInbound({ type: 'notification.close', id: -1.5 }), null);
  assert.equal(api.sanitizeInbound({ type: 'output.layout', outputs: {} }), null);

  const unknown = { type: 'unhandled.type', value: 1 };
  assert.equal(api.sanitizeInbound(unknown), unknown);
});

/* ------------------------------------------------------------------------ *
 * handleShellCommand strict numeric coercion
 * ------------------------------------------------------------------------ */

test('handleShellCommand workspace ids reject empty, null, bool, hex and fractions', () => {
  const { api, callsOf } = createCommandsEnv();
  for (const bad of ['', '   ', null, true, false, undefined, 'abc', '0x10', 1.5, '2.5', NaN, Infinity]) {
    api.handleShellCommand('workspace.switch', [bad]);
    api.handleShellCommand('workspace.move', [bad]);
    api.handleShellCommand('workspace.step', [bad]);
  }
  assert.equal(callsOf('switchWorkspace').length, 0);
  assert.equal(callsOf('moveToWorkspace').length, 0);
  assert.equal(callsOf('stepWorkspaceOnActive').length, 0);

  api.handleShellCommand('workspace.switch', ['3']);
  api.handleShellCommand('workspace.move', [4]);
  api.handleShellCommand('workspace.step', ['2']);
  assert.deepEqual(callsOf('switchWorkspace').map((c) => c.args), [['eDP-1', 3]]);
  assert.deepEqual(callsOf('moveToWorkspace').map((c) => c.args), [[4]]);
  assert.deepEqual(callsOf('stepWorkspaceOnActive').map((c) => c.args), [[2]]);
});

test('handleShellCommand window id setters reject fractional and non-numeric ids', () => {
  const { api, callsOf } = createCommandsEnv();
  for (const badId of ['', null, false, true, 3.75, '1.25', 'not-id', NaN]) {
    api.handleShellCommand('window.maximized.set', [badId, '1']);
    api.handleShellCommand('window.minimized.set', [badId, '1']);
  }
  assert.equal(callsOf('setMaximized').length, 0);
  assert.equal(callsOf('setMinimized').length, 0);

  api.handleShellCommand('window.maximized.set', ['7', '1']);
  api.handleShellCommand('window.minimized.set', [8, '0']);
  assert.deepEqual(callsOf('setMaximized').map((c) => c.args), [[7, true, false]]);
  assert.deepEqual(callsOf('setMinimized').map((c) => c.args), [[8, false, false]]);
});

test('mode.changed falls back to default for non-string or empty arguments', () => {
  const { api, callsOf } = createCommandsEnv();
  api.handleShellCommand('mode.changed', ['custom-mode']);
  assert.equal(api.currentMode, 'custom-mode');

  for (const bad of ['', 42, {}, ['modal'], true, null, undefined]) {
    api.currentMode = 'should-be-replaced';
    api.handleShellCommand('mode.changed', [bad]);
    assert.equal(api.currentMode, 'default', `mode arg ${JSON.stringify(bad)}`);
  }
  assert.ok(callsOf('renderBars').length >= 2);
});

test('handleShellCommand ignores retired panel commands and keeps retained pickers', () => {
  const { api, callsOf, warnings } = createCommandsEnv();
  for (const command of ['settings', 'network', 'bluetooth', 'osk', 'layout.overview']) {
    warnings.length = 0;
    api.handleShellCommand(command, []);
    assert.equal(callsOf('toggleClipboard').length, 0, `clipboard for ${command}`);
    assert.equal(callsOf('toggleLauncher').length, 0, `launcher for ${command}`);
    assert.equal(callsOf('toggleNotificationCentre').length, 0,
      `notifications for ${command}`);
    assert.equal(warnings.length, 1, `warning for ${command}`);
    assert.match(warnings[0], /unknown shell command/);
  }

  api.handleShellCommand('clipboard', []);
  api.handleShellCommand('launcher', []);
  api.handleShellCommand('notifications', []);
  assert.equal(callsOf('toggleClipboard').length, 1);
  assert.equal(callsOf('toggleLauncher').length, 1);
  assert.equal(callsOf('toggleNotificationCentre').length, 1);
});

/* ------------------------------------------------------------------------ *
 * view.focused and view.props dispatch
 * ------------------------------------------------------------------------ */

test('view.focused id 0 is the shell-focus sentinel that clears focusedId', () => {
  const env = createCommandsEnv();
  env.api.initialConfigReady = true;
  env.ctx.focusedId = 5;

  const clean = env.api.sanitizeInbound({ type: 'view.focused', id: 0 });
  assert.ok(clean !== null);
  assert.equal(clean.type, 'view.focused');
  assert.equal(clean.id, 0);
  assert.equal(env.api.deliverViewportMessage({ type: 'view.focused', id: 0 }), true);
  assert.equal(env.api.focusedId, null);

  env.ctx.focusedId = 6;
  assert.equal(env.api.deliverViewportMessage({ type: 'view.focused', id: null }), true);
  assert.equal(env.api.focusedId, null);
});

test('view.focused updates unhosted non-special floating workspace on active output', () => {
  const { ctx, api } = createCommandsEnv();
  api.initialConfigReady = true;
  ctx.views.set(7, { id: 7, title: 'floaty', special: false });
  ctx.workspaceOf = (id) => (id === 7 ? 42 : null);
  ctx.findLeaf = () => null; // floating windows are not tree leaves
  ctx.hostOfWorkspace = () => null; // workspace 42 is not hosted on any monitor
  ctx.outputs.get('eDP-1').workspace = 1;

  assert.equal(api.deliverViewportMessage({ type: 'view.focused', id: 7 }), true);
  assert.equal(api.focusedId, 7);
  assert.equal(ctx.outputs.get('eDP-1').workspace, 42);

  // A special workspace window must not displace the monitor's workspace.
  ctx.views.set(8, { id: 8, title: 'scratch', special: 'scratchpad' });
  ctx.workspaceOf = () => 99;
  ctx.hostOfWorkspace = () => null;
  assert.equal(api.deliverViewportMessage({ type: 'view.focused', id: 8 }), true);
  assert.equal(ctx.outputs.get('eDP-1').workspace, 42);
});

test('partial view.props preserves omitted title, app_id and tag', () => {
  const { ctx, api } = createCommandsEnv();
  api.initialConfigReady = true;
  ctx.views.set(11, { id: 11, title: 'Original Title', app_id: 'org.example.App', tag: 'work' });

  assert.equal(api.deliverViewportMessage({ type: 'view.props', id: 11, title: 'New Title' }), true);
  assert.equal(ctx.views.get(11).title, 'New Title');
  assert.equal(ctx.views.get(11).app_id, 'org.example.App');
  assert.equal(ctx.views.get(11).tag, 'work');

  assert.equal(api.deliverViewportMessage({ type: 'view.props', id: 11, app_id: 'org.example.New' }), true);
  assert.equal(ctx.views.get(11).title, 'New Title');
  assert.equal(ctx.views.get(11).app_id, 'org.example.New');

  assert.equal(api.deliverViewportMessage({ type: 'view.props', id: 11, tag: 'play' }), true);
  assert.equal(ctx.views.get(11).tag, 'play');
  assert.equal(ctx.views.get(11).title, 'New Title');
  assert.equal(ctx.views.get(11).app_id, 'org.example.New');

  // Wrong-typed title is refused before dispatch and cannot clobber the view.
  assert.equal(api.deliverViewportMessage({ type: 'view.props', id: 11, title: 123 }), false);
  assert.equal(ctx.views.get(11).title, 'New Title');
});

/* ------------------------------------------------------------------------ *
 * pendingViewReplay cap and deliverViewportMessage error containment
 * ------------------------------------------------------------------------ */

test('pendingViewReplay is bounded to its cap with a single overflow warning', () => {
  const { api, warnings } = createCommandsEnv();
  assert.equal(api.initialConfigReady, false);

  for (let i = 1; i <= 2100; i++) {
    assert.equal(api.deliverViewportMessage({ type: 'view.props', id: i, title: 't' }), true);
  }
  assert.equal(api.pendingViewReplay.length, api.MAX_PENDING_VIEW_REPLAY);
  assert.equal(api.pendingViewReplay.length, 2048);
  assert.equal(api.pendingViewReplay[0].id, 53); // ids 1..52 were evicted
  assert.equal(api.pendingViewReplay[api.pendingViewReplay.length - 1].id, 2100);
  assert.equal(warnings.filter((line) => line.includes('pending view replay cap')).length, 1);

  // Non-view messages are not queued behind the initial-config gate.
  const before = api.pendingViewReplay.length;
  api.deliverViewportMessage({ type: 'status.update', cpu: 1 });
  assert.equal(api.pendingViewReplay.length, before);
});

test('deliverViewportMessage refuses malformed envelopes and sanitizer failures', () => {
  const env = createCommandsEnv();
  env.api.initialConfigReady = true;
  let dispatched = 0;
  const realDispatch = env.ctx.dispatchViewport;
  env.ctx.dispatchViewport = (...args) => { dispatched++; return realDispatch(...args); };

  for (const bad of [null, undefined, 'str', 42, {}, { type: 123 }]) {
    assert.equal(env.api.deliverViewportMessage(bad), false);
  }
  assert.equal(env.api.deliverViewportMessage({ type: 'view.removed', id: -1 }), false);
  assert.equal(env.api.deliverViewportMessage({ type: 'shell.command', command: 'x', args: [NaN] }), false);
  assert.equal(dispatched, 0);
  assert.ok(env.warnings.some((line) => line.includes('view.removed')));
  assert.ok(env.errors.length >= 5);
});

test('deliverViewportMessage contains handler throws and keeps delivering later messages', () => {
  const env = createCommandsEnv();
  env.api.initialConfigReady = true;
  const seen = [];
  const realDispatch = env.ctx.dispatchViewport;
  env.ctx.dispatchViewport = (msg) => {
    seen.push(msg.id);
    if (msg.id === 1) throw new Error('kaboom-handler');
    return realDispatch(msg);
  };
  env.ctx.views.set(2, { id: 2, title: 'T', app_id: 'A' });

  assert.equal(env.api.deliverViewportMessage({ type: 'view.props', id: 1, title: 'a' }), true);
  assert.equal(env.api.deliverViewportMessage({ type: 'view.props', id: 2, title: 'ok' }), true);
  assert.deepEqual(seen, [1, 2]);
  assert.equal(env.ctx.views.get(2).title, 'ok');
  assert.ok(env.errors.some((line) => line.includes('viewport: view.props: kaboom-handler')));

  // The window event listener wrapper itself must never throw on bad detail.
  assert.doesNotThrow(() => {
    for (const listener of env.windowListeners.viewport) {
      listener({ detail: null });
      listener({ detail: { type: 'view.removed', id: -3 } });
    }
  });
});

test('deliverViewportMessage contains internal handler throws and config recovery failures', () => {
  // Real dispatch path: a throwing downstream shell hook is caught per message.
  const realEnv = createCommandsEnv();
  realEnv.api.initialConfigReady = true;
  realEnv.ctx.views.set(3, { id: 3, title: 'old', app_id: 'a' });
  let shouldThrow = true;
  realEnv.ctx.syncWindowTitle = () => {
    if (shouldThrow) throw new Error('title-render-failed');
  };
  assert.equal(realEnv.api.deliverViewportMessage({ type: 'view.props', id: 3, title: 'new' }), true);
  assert.equal(realEnv.ctx.views.get(3).title, 'new');
  assert.ok(realEnv.errors.some((line) => line.includes('title-render-failed')));

  shouldThrow = false;
  assert.equal(realEnv.api.deliverViewportMessage({ type: 'view.props', id: 3, title: 'after' }), true);
  assert.equal(realEnv.ctx.views.get(3).title, 'after');

  // Config that throws before the initial-config gate opens triggers recovery,
  // and even a throwing recovery cannot escape deliverViewportMessage.
  const cfgEnv = createCommandsEnv();
  cfgEnv.api.initialConfigReady = false;
  let recoveries = 0;
  cfgEnv.ctx.dispatchViewport = () => { throw new Error('config-boom'); };
  cfgEnv.ctx.finishLayoutConfig = () => { recoveries++; };
  assert.equal(cfgEnv.api.deliverViewportMessage({ type: 'config' }), true);
  assert.equal(recoveries, 1);

  cfgEnv.ctx.finishLayoutConfig = () => { throw new Error('recovery-boom'); };
  assert.equal(cfgEnv.api.deliverViewportMessage({ type: 'config' }), true);
  assert.ok(cfgEnv.errors.some((line) => line.includes('config recovery')));
});
