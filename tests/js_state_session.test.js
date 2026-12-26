/* SPDX-License-Identifier: MIT
 *
 * Standalone node:test suite for the shell's state and session scripts.
 *
 * Loads the real data/shell/state.js and data/shell/session.js in a fresh vm
 * sandbox per test, together with the scrolling/window helpers they call
 * into.  Every test gets its own workspace catalog, views, outputs, slots
 * and fake timers so nothing leaks between descriptions.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SHELL_DIR = path.resolve(__dirname, '..', 'data', 'shell');
const SOURCE_FILES = ['state.js', 'scrolling.js', 'windows.js', 'session.js'];

function toPlain(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeElement(bounds, { hidden = false, isConnected = true } = {}) {
  return {
    hidden,
    isConnected,
    getBoundingClientRect() {
      if (typeof bounds === 'function') return bounds();
      return bounds ? { ...bounds } : undefined;
    },
  };
}

function makeShell(options = {}) {
  const bridgeMode = options.bridge ?? 'working';
  const sent = [];
  const warns = [];
  const errors = [];
  const dndCalls = [];
  const controls = {
    areas: new Map(),
    activeOutputName: null,
    relayoutCalls: 0,
    gestureRelayoutCalls: 0,
  };
  let outputsRef = null;

  const timers = new Map();
  const scheduled = [];
  const cleared = [];
  let nextTimerId = 1;
  const fakeSetTimeout = (fn, delay, ...args) => {
    const id = nextTimerId++;
    timers.set(id, { fn, delay, args });
    scheduled.push({ id, delay, fn, args });
    return id;
  };
  const fakeClearTimeout = (id) => {
    cleared.push(id);
    timers.delete(id);
  };

  const bridge = bridgeMode === 'none'
    ? undefined
    : {
        postMessage(text) {
          if (bridgeMode === 'throw') throw new Error('bridge send failed');
          sent.push(JSON.parse(text));
        },
      };

  const sandbox = {
    window: bridge ? { webkit: { messageHandlers: { viewport: bridge } } } : {},
    document: { getElementById: () => null, currentScript: null },
    console: {
      warn: (...args) => warns.push(args),
      error: (...args) => errors.push(args),
      log: () => {},
    },
    TextEncoder,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    hostOfWorkspace: (n) => {
      if (!outputsRef) return null;
      for (const [name, output] of outputsRef) {
        if (output && output.workspace === n) return name;
      }
      return null;
    },
    activeOutputName: () => controls.activeOutputName,
    windowsContentAreaOf: (workspace) => controls.areas.get(workspace) ?? null,
    setNotificationDnd: (value, opts) => {
      dndCalls.push({ value, opts });
    },
    relayoutAll: () => {
      controls.relayoutCalls += 1;
    },
    gestureRelayout: () => {
      controls.gestureRelayoutCalls += 1;
    },
  };

  const ctx = vm.createContext(sandbox);
  for (const file of SOURCE_FILES) {
    vm.runInContext(
      fs.readFileSync(path.join(SHELL_DIR, file), 'utf8'),
      ctx,
      { filename: file },
    );
  }

  const api = vm.runInContext(`(() => {
    const spy = { collapse: 0, removeLeaf: 0, dissolveSwallow: 0 };
    let collapseDepth = 0;
    const origCollapse = globalThis.collapse;
    const origRemoveLeaf = globalThis.removeLeaf;
    const origDissolveSwallow = globalThis.dissolveSwallow;
    globalThis.collapse = function (...args) {
      if (collapseDepth === 0) spy.collapse += 1;
      collapseDepth += 1;
      try { return origCollapse(...args); }
      finally { collapseDepth -= 1; }
    };
    globalThis.removeLeaf = function (...args) {
      spy.removeLeaf += 1;
      return origRemoveLeaf(...args);
    };
    globalThis.dissolveSwallow = function (...args) {
      spy.dissolveSwallow += 1;
      return origDissolveSwallow(...args);
    };
    return {
      snapI32, edgeSnapRect, sanitizeWireRect, sanitizePartialWireRect,
      sanitizeOutboundMessage, redactForLog, send, displaySsid,
      validWorkspaceId, ensureWorkspace, sortedWorkspaceIds, nextWorkspaceId,
      sanitizeWorkspaceName, workspaceRule, overlayRect, sameOverlayRects,
      setOverlay, dropOverlaysForOutput,
      serialiseNode, serialiseSession, forEachSessionEntry, safeSessionWeight,
      safeSessionColumnWidth, sessionWorkspaceId, sanitizeFloatingSlot,
      reviveNode, restoreSession, restoreSessionImpl, dropUnclaimedSlots,
      claimSlot, claimFloatSlot, clampRestoredFloatingRect, moveViewToWorkspace,
      gestureScroll, gestureSettle,
      newSplit, newLeaf, walk, collapse, removeLeaf, workspaceRoot,
      workspaceOf, hasLayoutView, normaliseForLayout,
      safePseudoDimensions, dissolveSwallow,
      constants: {
        I32_MIN, I32_MAX, MAX_WORKSPACES, MAX_WORKSPACE_ID, WORKSPACE_NAME_MAX,
        SLOT_TIMEOUT_MS, MAX_SESSION_NODES, MAX_SESSION_DEPTH,
        MAX_SESSION_WEIGHT, MAX_SESSION_ENTRIES, SESSION_MIN_WEIGHT,
        MAX_SAVE_FRAME_BYTES, COLUMN_WIDTHS: [...COLUMN_WIDTHS],
      },
      maps: {
        workspaceCatalog, workspaceRules, outputs, rememberedOutputWorkspaces,
        physicalOutputs, views, workspaces, workspaceHomes, workspaceRuntime,
        overlays, fullscreens, maximized, scrollOffsets,
      },
      getRestoringSession: () => restoringSession,
      setRestoringSession: (value) => { restoringSession = value; },
      getNotificationDndManual: () => notificationDndManual,
      getLayoutMode: () => layoutMode,
      setLayoutMode: (value) => { layoutMode = value; },
      getTreeGeneration: () => treeGeneration,
      setTreeGeneration: (value) => { treeGeneration = value; },
      getGestureWorkspace: () => gestureWorkspace,
      setGestureWorkspace: (value) => { gestureWorkspace = value; },
      getNextSlotId: () => nextSlotId,
      setNextSlotId: (value) => { nextSlotId = value; },
      getSlotsPending: () => slotsPending,
      setSlotsPending: (value) => { slotsPending = value; },
      getFloatSlots: () => floatSlots,
      setFloatSlots: (value) => { floatSlots = value; },
      getSlotTimeoutId: () => slotTimeoutId,
      setSlotTimeoutId: (value) => { slotTimeoutId = value; },
      getSaveTimer: () => saveTimer,
      hasOwn: (obj, key) => Object.hasOwn(obj, key),
      keys: (obj) => Object.keys(obj),
      prototypeIsPlainObject: (obj) => Object.getPrototypeOf(obj) === Object.prototype,
      spy: () => ({ ...spy }),
      resetSpy: () => {
        spy.collapse = 0;
        spy.removeLeaf = 0;
        spy.dissolveSwallow = 0;
      },
    };
  })()`, ctx);

  outputsRef = api.maps.outputs;

  return {
    api,
    sent,
    warns,
    errors,
    dndCalls,
    controls,
    timers: {
      scheduled,
      cleared,
      pending: () => [...timers.keys()],
      run(id) {
        const timer = timers.get(id);
        if (!timer) return false;
        timers.delete(id);
        timer.fn(...timer.args);
        return true;
      },
    },
  };
}

function addOutput(h, name, workspace, width, height) {
  h.api.maps.outputs.set(name, {
    workspace,
    windowsEl: {
      getBoundingClientRect: () => ({ width, height }),
    },
  });
}

/* ------------------------------------------------------------------------
 * 1. state rects & outbound
 * --------------------------------------------------------------------- */

describe('state rects & outbound', () => {
  it('snapI32 rounds, clamps, rejects non-finite and normalises -0', () => {
    const h = makeShell();
    assert.equal(h.api.snapI32(1.4), 1);
    assert.equal(h.api.snapI32(1.5), 2);
    assert.equal(h.api.snapI32(-1.5), -1);
    assert.equal(h.api.snapI32(-1.6), -2);
    assert.equal(h.api.snapI32(1e20), 2147483647);
    assert.equal(h.api.snapI32(-1e20), -2147483648);
    assert.equal(h.api.snapI32(NaN), null);
    assert.equal(h.api.snapI32(Infinity), null);
    assert.equal(h.api.snapI32(-Infinity), null);
    assert.equal(h.api.snapI32(undefined), null);
    assert.equal(h.api.snapI32('12'), null);
    assert.equal(h.api.snapI32(null), null);
    assert.ok(Object.is(h.api.snapI32(-0), 0));
    assert.ok(Object.is(h.api.snapI32(-0.2), 0));
  });

  it('edgeSnapRect snaps from snapped edges, drops out-of-range origins and non-finite input', () => {
    const h = makeShell();
    assert.deepStrictEqual(toPlain(h.api.edgeSnapRect(10.4, 20.6, 100.2, 50.4)), {
      x: 10, y: 21, width: 101, height: 50,
    });
    /* The far edge clamps, so the reported span is what fits. */
    assert.deepStrictEqual(toPlain(h.api.edgeSnapRect(2147483640, 0, 100, 10)), {
      x: 2147483640, y: 0, width: 7, height: 10,
    });
    /* An origin past the i32 edge must not snap onto the corner. */
    assert.equal(h.api.edgeSnapRect(2147483648, 0, 10, 10), null);
    assert.equal(h.api.edgeSnapRect(0, 2147483648, 10, 10), null);
    assert.equal(h.api.edgeSnapRect(-2147483649, 0, 10, 10), null);
    assert.equal(h.api.edgeSnapRect(0, -2147483649, 10, 10), null);
    for (const args of [
      [NaN, 0, 10, 10],
      [0, Infinity, 10, 10],
      [0, 0, NaN, 10],
      [0, 0, 10, -Infinity],
    ]) {
      assert.equal(h.api.edgeSnapRect(...args), null);
    }
  });

  it('sanitizeWireRect snaps fields, enforces minSize and preserves extra fields', () => {
    const h = makeShell();
    assert.equal(h.api.sanitizeWireRect(null), null);
    assert.equal(h.api.sanitizeWireRect(undefined), null);
    assert.equal(h.api.sanitizeWireRect('x'), null);
    assert.equal(h.api.sanitizeWireRect({}), null);
    assert.equal(h.api.sanitizeWireRect({ x: 0, y: 0, width: 0, height: 1 }), null);
    assert.equal(h.api.sanitizeWireRect({ x: NaN, y: 0, width: 10, height: 10 }), null);

    const clean = h.api.sanitizeWireRect(
      { x: 1.4, y: 2.6, width: 10.2, height: 5.5, id: 7, extra: 'keep' },
    );
    assert.deepStrictEqual(toPlain(clean), {
      x: 1, y: 3, width: 10, height: 6, id: 7, extra: 'keep',
    });
    /* width 0 is allowed only when the caller asks for minSize 0. */
    assert.deepStrictEqual(
      toPlain(h.api.sanitizeWireRect({ x: 0, y: 0, width: 0, height: 0 }, 0)),
      { x: 0, y: 0, width: 0, height: 0 },
    );
    assert.equal(
      h.api.sanitizeWireRect({ x: 0, y: 0, width: 4, height: 5 }, 5),
      null,
    );
    assert.equal(
      h.api.sanitizeWireRect({ x: 0, y: 0, width: -1, height: 5 }),
      null,
    );
  });

  it('sanitizePartialWireRect snaps present fields and skips undefined fields', () => {
    const h = makeShell();
    assert.equal(h.api.sanitizePartialWireRect(null), null);
    assert.equal(h.api.sanitizePartialWireRect('x'), null);
    assert.deepStrictEqual(toPlain(h.api.sanitizePartialWireRect({})), {});
    const partial = h.api.sanitizePartialWireRect({
      x: 1.4, width: 10.6, extra: 'keep', y: undefined,
    });
    assert.deepStrictEqual(toPlain(partial), { x: 1, width: 11, extra: 'keep' });
    assert.equal(h.api.hasOwn(partial, 'height'), false);
    /* minSize defaults to 0: zero is fine, negative is not. */
    assert.deepStrictEqual(
      toPlain(h.api.sanitizePartialWireRect({ width: 0, height: 0 })),
      { width: 0, height: 0 },
    );
    assert.equal(h.api.sanitizePartialWireRect({ width: -1 }), null);
    assert.equal(h.api.sanitizePartialWireRect({ height: -1 }), null);
    assert.equal(h.api.sanitizePartialWireRect({ x: NaN }), null);
    assert.equal(h.api.sanitizePartialWireRect({ x: null }), null);
    assert.equal(h.api.sanitizePartialWireRect({ width: 0 }, 1), null);
    assert.deepStrictEqual(
      toPlain(h.api.sanitizePartialWireRect({ width: 3, height: 2 }, 2)),
      { width: 3, height: 2 },
    );
    assert.equal(h.api.sanitizePartialWireRect({ width: 3, height: 1 }, 2), null);
  });

  it('sanitizeOutboundMessage handles screencast.rect, view.layout, opacity, opacity_rule, shell.overlay and tray.activate', () => {
    const h = makeShell();

    assert.equal(h.api.sanitizeOutboundMessage(null), null);
    assert.equal(h.api.sanitizeOutboundMessage(undefined), undefined);
    assert.equal(h.api.sanitizeOutboundMessage('raw'), 'raw');
    const untouched = { type: 'other', x: 1 };
    assert.equal(h.api.sanitizeOutboundMessage(untouched), untouched);

    /* screencast.rect allows zero-sized rects (minSize 0). */
    assert.deepStrictEqual(
      toPlain(h.api.sanitizeOutboundMessage({
        type: 'screencast.rect', x: 1.4, y: 2.6, width: 0, height: 3.5,
      })),
      { type: 'screencast.rect', x: 1, y: 3, width: 0, height: 4 },
    );
    assert.equal(
      h.api.sanitizeOutboundMessage({
        type: 'screencast.rect', x: 0, y: 0, width: -1, height: 10,
      }),
      null,
    );

    /* view.layout snaps the rect, checks scale and sanitises clip/frame. */
    const layout = h.api.sanitizeOutboundMessage({
      type: 'view.layout', id: 4, x: 1.4, y: 2.6, width: 100.5, height: 50.4,
      scale: 2, extra: 'keep',
      clip: { x: 1.4, width: 10.6 },
      frame: { x: 2, y: 3, width: 50.5, height: 20.4 },
    });
    assert.deepStrictEqual(toPlain(layout), {
      type: 'view.layout', id: 4, x: 1, y: 3, width: 101, height: 50,
      scale: 2, extra: 'keep',
      clip: { x: 1, width: 11 },
      frame: { x: 2, y: 3, width: 51, height: 20 },
    });
    assert.equal(h.api.hasOwn(layout.clip, 'height'), false);
    const badParts = h.api.sanitizeOutboundMessage({
      type: 'view.layout', x: 0, y: 0, width: 10, height: 10,
      clip: { width: -1 },
      frame: { width: 0 },
    });
    assert.equal(h.api.hasOwn(badParts, 'clip'), false);
    assert.equal(h.api.hasOwn(badParts, 'frame'), false);
    assert.equal(
      h.api.sanitizeOutboundMessage({ type: 'view.layout', x: 0, y: 0, width: 0, height: 10 }),
      null,
    );
    for (const scale of [0, -1, NaN, Infinity, '1', null]) {
      assert.equal(
        h.api.sanitizeOutboundMessage({
          type: 'view.layout', x: 0, y: 0, width: 10, height: 10, scale,
        }),
        null,
      );
    }
    assert.equal(
      h.api.hasOwn(h.api.sanitizeOutboundMessage({
        type: 'view.layout', x: 0, y: 0, width: 10, height: 10,
      }), 'scale'),
      false,
    );

    /* view.opacity clamps to [0,1] and rejects non-finite. */
    const opacity = h.api.sanitizeOutboundMessage({
      type: 'view.opacity', id: 3, opacity: 2.5, tag: 'keep',
    });
    assert.deepStrictEqual(toPlain(opacity), { type: 'view.opacity', id: 3, opacity: 1, tag: 'keep' });
    assert.equal(
      h.api.sanitizeOutboundMessage({ type: 'view.opacity', opacity: -2 }).opacity,
      0,
    );
    assert.equal(
      h.api.sanitizeOutboundMessage({ type: 'view.opacity', opacity: '0.4' }).opacity,
      0.4,
    );
    for (const opacityValue of [NaN, Infinity, -Infinity, 'nope', undefined]) {
      assert.equal(
        h.api.sanitizeOutboundMessage({ type: 'view.opacity', opacity: opacityValue }),
        null,
      );
    }

    /* view.opacity_rule rejects negatives and non-finite and clamps > 1. */
    for (const bad of [-0.1, -1, NaN, Infinity, -Infinity, 'nope']) {
      assert.equal(
        h.api.sanitizeOutboundMessage({ type: 'view.opacity_rule', id: 1, opacity: bad }),
        null,
      );
    }
    for (const [raw, expected] of [[2, 1], [100, 1], [1.5, 1], [0.25, 0.25], [0, 0]]) {
      const rule = h.api.sanitizeOutboundMessage({
        type: 'view.opacity_rule', id: 8, opacity: raw, extra: 'keep',
      });
      assert.equal(rule.opacity, expected);
      assert.equal(rule.id, 8);
      assert.equal(rule.extra, 'keep');
    }
    const zeroRule = h.api.sanitizeOutboundMessage({ type: 'view.opacity_rule', opacity: -0 });
    assert.ok(Object.is(zeroRule.opacity, 0));

    /* shell.overlay requires an array and filters/sanitises its rects. */
    for (const notArray of [{}, null, undefined, 'rects', 42]) {
      assert.equal(
        h.api.sanitizeOutboundMessage({
          type: 'shell.overlay', rects: notArray,
        }),
        null,
      );
    }
    assert.equal(h.api.sanitizeOutboundMessage({ type: 'shell.overlay' }), null);
    const overlay = h.api.sanitizeOutboundMessage({
      type: 'shell.overlay', tag: 'keep',
      rects: [
        { x: 1.4, y: 2.6, width: 10.2, height: 20.5, passthrough: true },
        { x: 0, y: 0, width: 0, height: 10 },
        { x: NaN, y: 0, width: 10, height: 10 },
        { x: 5, y: 6, width: 7, height: 8 },
      ],
    });
    assert.deepStrictEqual(toPlain(overlay), {
      type: 'shell.overlay', tag: 'keep',
      rects: [
        { x: 1, y: 3, width: 10, height: 21, passthrough: true },
        { x: 5, y: 6, width: 7, height: 8 },
      ],
    });
    assert.deepStrictEqual(
      toPlain(h.api.sanitizeOutboundMessage({ type: 'shell.overlay', rects: [] })),
      { type: 'shell.overlay', rects: [] },
    );

    /* tray.activate snaps x/y and ignores the message on non-finite values. */
    const tray = h.api.sanitizeOutboundMessage({
      type: 'tray.activate', id: 'item', x: 1.4, y: -2.6,
    });
    assert.deepStrictEqual(toPlain(tray), { type: 'tray.activate', id: 'item', x: 1, y: -3 });
    assert.deepStrictEqual(
      toPlain(h.api.sanitizeOutboundMessage({ type: 'tray.activate', x: 1e20, y: -1e20 })),
      { type: 'tray.activate', x: 2147483647, y: -2147483648 },
    );
    for (const bad of [
      { x: NaN, y: 0 },
      { x: 0, y: Infinity },
      { x: 0 },
      { y: 0 },
      {},
    ]) {
      assert.equal(
        h.api.sanitizeOutboundMessage({ type: 'tray.activate', ...bad }),
        null,
      );
    }
  });

  it('displaySsid strips every spoof character, including the nine added codepoints', () => {
    const h = makeShell();
    const spoofChars = [
      '\u0000', '\u001f', '\u007f', '\u009f',
      '\u00ad', '\u034f', '\u061c',
      '\u200b', '\u200c', '\u200d', '\u200e', '\u200f',
      '\u2028', '\u2029',
      '\u202a', '\u202b', '\u202c', '\u202d', '\u202e',
      '\u2060', '\u2066', '\u2067', '\u2068', '\u2069',
      '\u2800', '\ufeff',
    ];
    const input = `${spoofChars.join('')}Caf\u00e9 \u{1F512}Net`;
    assert.equal(h.api.displaySsid(input), 'Caf\u00e9 \u{1F512}Net');
    for (const ch of spoofChars) {
      assert.equal(h.api.displaySsid(`a${ch}b`), 'ab', `expected U+${ch.codePointAt(0).toString(16)} stripped`);
    }
    assert.equal(h.api.displaySsid('plain-ssid_5G'), 'plain-ssid_5G');
    assert.equal(h.api.displaySsid(null), '');
    assert.equal(h.api.displaySsid(undefined), '');
    assert.equal(h.api.displaySsid(123), '123');
  });

  it('redactForLog and send never log session.unlock passwords, but keep the wire value', () => {
    const h = makeShell({ bridge: 'none' });
    const original = { type: 'session.unlock', password: 'hunter2', id: 3 };
    const redacted = h.api.redactForLog(original);
    assert.equal(redacted.password, '[redacted]');
    assert.equal(redacted.id, 3);
    assert.equal(original.password, 'hunter2');
    const other = { type: 'view.focus', id: 7 };
    assert.equal(h.api.redactForLog(other), other);
    assert.equal(h.api.redactForLog(null), null);

    h.api.send(original);
    assert.equal(h.warns.length, 1);
    assert.equal(h.warns[0][0], 'not running under viewport:');
    assert.equal(h.warns[0][1].password, '[redacted]');
    assert.equal(h.warns[0][1].id, 3);
    assert.equal(JSON.stringify(h.warns).includes('hunter2'), false);

    h.api.send({ type: 'view.focus', id: 7 });
    assert.equal(h.warns.length, 2);
    assert.equal(h.warns[1][1].id, 7);

    /* A throwing bridge warns with the redacted copy too. */
    const throwing = makeShell({ bridge: 'throw' });
    throwing.api.send({ type: 'session.unlock', password: 'secret-pass', id: 5 });
    assert.equal(throwing.warns.length, 1);
    assert.equal(throwing.warns[0][0], 'viewport bridge send failed:');
    assert.match(String(throwing.warns[0][1].message ?? throwing.warns[0][1]), /bridge send failed/);
    assert.equal(throwing.warns[0][2].password, '[redacted]');
    assert.equal(throwing.warns[0][2].id, 5);
    assert.equal(JSON.stringify(throwing.warns).includes('secret-pass'), false);

    /* The real wire message still carries the password the compositor needs. */
    const working = makeShell();
    working.api.send({ type: 'session.unlock', password: 'wire-pass', id: 9 });
    assert.equal(working.warns.length, 0);
    assert.equal(working.sent.length, 1);
    assert.equal(working.sent[0].type, 'session.unlock');
    assert.equal(working.sent[0].password, 'wire-pass');
    assert.equal(working.sent[0].id, 9);
  });
});

/* ------------------------------------------------------------------------
 * 2. state workspaces & overlays
 * --------------------------------------------------------------------- */

describe('state workspaces & overlays', () => {
  it('validWorkspaceId accepts integers 1..0xffffffff only', () => {
    const h = makeShell();
    for (const valid of [1, 9, 512, 0xffffffff]) {
      assert.equal(h.api.validWorkspaceId(valid), true, `expected ${valid} valid`);
    }
    for (const invalid of [0, -1, 1.5, NaN, Infinity, -Infinity, '1', null, undefined, true, {}, [], 0x100000000]) {
      assert.equal(h.api.validWorkspaceId(invalid), false, `expected ${String(invalid)} invalid`);
    }
  });

  it('ensureWorkspace seeds 1..9, coerces numeric strings, rejects invalid IDs and enforces MAX_WORKSPACES', () => {
    const h = makeShell();
    assert.deepStrictEqual([...h.api.sortedWorkspaceIds()], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    for (let n = 1; n <= 9; n++) {
      assert.equal(h.api.maps.workspaceCatalog.get(n), String(n));
    }

    assert.equal(h.api.ensureWorkspace('10'), 10);
    assert.equal(h.api.maps.workspaceCatalog.has(10), true);
    assert.equal(h.api.maps.workspaceCatalog.get(10), '10');
    for (const bad of [0, -1, 1.5, NaN, Infinity, 'abc', null, undefined, {}, [1, 2], 4294967296]) {
      assert.equal(h.api.ensureWorkspace(bad), null, `expected ${String(bad)} rejected`);
    }

    /* Fill the catalog to its cap. */
    for (let n = 11; n <= 512; n++) {
      assert.equal(h.api.ensureWorkspace(n), n);
    }
    assert.equal(h.api.maps.workspaceCatalog.size, 512);
    assert.equal(h.api.constants.MAX_WORKSPACES, 512);

    assert.equal(h.api.ensureWorkspace(513), null);
    assert.equal(h.api.ensureWorkspace(513, 'Overflow'), null);
    assert.equal(h.api.maps.workspaceCatalog.has(513), false);
    assert.equal(h.api.nextWorkspaceId(), null);

    /* At the cap an existing workspace can still be re-created/renamed. */
    assert.equal(h.api.ensureWorkspace(1, 'Renamed'), 1);
    assert.equal(h.api.maps.workspaceCatalog.get(1), 'Renamed');
    assert.equal(h.api.sortedWorkspaceIds().length, 512);
  });

  it('ensureWorkspace applies default_name on creation, sanitises names, and suppresses on_created_empty while restoring', () => {
    const h = makeShell();
    h.api.maps.workspaceRules.set(20, { default_name: '\u200bDefault\u202eName\u0007' });
    assert.equal(h.api.ensureWorkspace(20), 20);
    assert.equal(h.api.maps.workspaceCatalog.get(20), 'DefaultName');
    /* default_name is only for the creation moment; a later call does not reapply it. */
    assert.equal(h.api.ensureWorkspace(20, '   '), 20);
    assert.equal(h.api.maps.workspaceCatalog.get(20), 'DefaultName');

    /* A provided name wins over default_name and is sanitised/trimmed. */
    h.api.maps.workspaceRules.set(21, { default_name: 'RuleName' });
    assert.equal(h.api.ensureWorkspace(21, ' \u200bNamed\u2066Workspace\u0007 '), 21);
    assert.equal(h.api.maps.workspaceCatalog.get(21), 'NamedWorkspace');
    assert.equal(h.api.ensureWorkspace(21), 21);
    assert.equal(h.api.maps.workspaceCatalog.get(21), 'NamedWorkspace');

    /* Whitespace/spoof-only names fall back to the numeric default. */
    assert.equal(h.api.ensureWorkspace(22, ' \u200b\u202e '), 22);
    assert.equal(h.api.maps.workspaceCatalog.get(22), '22');
    h.api.maps.workspaceRules.set(23, { default_name: '\u200b  \u202e' });
    assert.equal(h.api.ensureWorkspace(23), 23);
    assert.equal(h.api.maps.workspaceCatalog.get(23), '23');

    /* Names are capped at 64 characters. */
    const longName = 'x'.repeat(100);
    assert.equal(h.api.ensureWorkspace(24, longName), 24);
    assert.equal(h.api.maps.workspaceCatalog.get(24), 'x'.repeat(64));
    assert.equal(h.api.maps.workspaceCatalog.get(24).length, 64);

    /* Existing names are not overwritten by a blank name. */
    assert.equal(h.api.ensureWorkspace(1, ' \u200bMain '), 1);
    assert.equal(h.api.maps.workspaceCatalog.get(1), 'Main');
    assert.equal(h.api.ensureWorkspace(1, '   '), 1);
    assert.equal(h.api.maps.workspaceCatalog.get(1), 'Main');

    /* on_created_empty runs only on creation, with a trimmed command. */
    h.api.maps.workspaceRules.set(30, { on_created_empty: '  foot  ' });
    assert.equal(h.api.ensureWorkspace(30), 30);
    assert.equal(h.sent.length, 1);
    assert.deepStrictEqual(h.sent[0], { type: 'shell.exec', command: 'foot' });
    assert.equal(h.api.ensureWorkspace(30), 30);
    assert.equal(h.sent.length, 1);

    /* Blank or non-string on_created_empty sends nothing. */
    h.api.maps.workspaceRules.set(31, { on_created_empty: '   ' });
    assert.equal(h.api.ensureWorkspace(31), 31);
    h.api.maps.workspaceRules.set(32, { on_created_empty: 42 });
    assert.equal(h.api.ensureWorkspace(32), 32);
    assert.equal(h.sent.length, 1);

    /* restoringSession suppresses on_created_empty for the creation. */
    h.api.maps.workspaceRules.set(33, { on_created_empty: 'spawn-restore' });
    h.api.setRestoringSession(true);
    assert.equal(h.api.getRestoringSession(), true);
    assert.equal(h.api.ensureWorkspace(33), 33);
    assert.equal(h.sent.length, 1);
    assert.equal(h.api.maps.workspaceCatalog.has(33), true);
    h.api.setRestoringSession(false);
    assert.equal(h.api.ensureWorkspace(33), 33);
    assert.equal(h.sent.length, 1);
    assert.equal(h.api.getRestoringSession(), false);
  });

  it('sortedWorkspaceIds sorts numerically and nextWorkspaceId fills the lowest gap', () => {
    const h = makeShell();
    assert.deepStrictEqual([...h.api.sortedWorkspaceIds()], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    h.api.ensureWorkspace(20);
    h.api.ensureWorkspace(11);
    h.api.ensureWorkspace(15);
    assert.deepStrictEqual(
      [...h.api.sortedWorkspaceIds()],
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 15, 20],
    );
    assert.equal(h.api.nextWorkspaceId(), 10);
    h.api.maps.workspaceCatalog.delete(3);
    assert.equal(h.api.nextWorkspaceId(), 3);
    assert.equal(h.api.sortedWorkspaceIds().includes(3), false);

    /* Filling 10 makes the next id skip over it. */
    h.api.ensureWorkspace(10);
    assert.equal(h.api.nextWorkspaceId(), 3);
    h.api.ensureWorkspace(3);
    assert.equal(h.api.nextWorkspaceId(), 12);
  });

  it('overlayRect snaps rects, coerces boolean flags, and rejects collapsed/hidden/non-finite elements', () => {
    const h = makeShell();
    const el = makeElement({ left: 10.4, top: 20.6, width: 100.2, height: 50.4 });
    const rect = h.api.overlayRect(el, { passthrough: 1, blur: 'yes', keepFocus: 0 });
    assert.deepStrictEqual(toPlain(rect), {
      x: 10, y: 21, width: 101, height: 50,
      passthrough: true, keep_focus: false, blur: true,
    });
    assert.deepStrictEqual(toPlain(h.api.overlayRect(el)), {
      x: 10, y: 21, width: 101, height: 50,
      passthrough: false, keep_focus: false, blur: false,
    });

    assert.equal(h.api.overlayRect(null), null);
    assert.equal(h.api.overlayRect(undefined), null);
    assert.equal(h.api.overlayRect(makeElement({ left: 0, top: 0, width: 10, height: 10 }, { hidden: true })), null);
    assert.equal(h.api.overlayRect(makeElement({ left: 0, top: 0, width: 10, height: 10 }, { isConnected: false })), null);
    assert.equal(h.api.overlayRect({}), null);
    assert.equal(h.api.overlayRect({ getBoundingClientRect: () => null }), null);
    assert.equal(h.api.overlayRect({ getBoundingClientRect: () => ({ left: NaN, top: 0, width: 10, height: 10 }) }), null);
    assert.equal(h.api.overlayRect({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 0.4, height: 10 }) }), null);
  });

  it('setOverlay deduplicates unchanged rects and sends only when the overlay map changes', () => {
    const h = makeShell();
    let box = { left: 0, top: 0, width: 100, height: 40 };
    const el = makeElement(() => box);

    h.api.setOverlay('bar:DP-1', el, { passthrough: true, blur: true });
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].type, 'shell.overlay');
    assert.equal(h.sent[0].rects.length, 1);
    assert.deepStrictEqual(h.sent[0].rects[0], {
      x: 0, y: 0, width: 100, height: 40,
      passthrough: true, keep_focus: false, blur: true,
    });

    /* Identical call: dedup leaves the map and the wire alone. */
    h.api.setOverlay('bar:DP-1', el, { passthrough: true, blur: true });
    assert.equal(h.sent.length, 1);
    assert.equal(h.api.maps.overlays.get('bar:DP-1').length, 1);

    /* Changed geometry sends again. */
    box = { left: 5, top: 6, width: 100, height: 40 };
    h.api.setOverlay('bar:DP-1', el, { passthrough: true, blur: true });
    assert.equal(h.sent.length, 2);
    assert.deepStrictEqual(h.sent[1].rects[0], {
      x: 5, y: 6, width: 100, height: 40,
      passthrough: true, keep_focus: false, blur: true,
    });

    /* Changed flags only: also a change. */
    h.api.setOverlay('bar:DP-1', el, { passthrough: false, blur: true });
    assert.equal(h.sent.length, 3);

    /* A second overlay name flattens all rects into one message. */
    const second = makeElement({ left: 0, top: 50, width: 100, height: 30 });
    h.api.setOverlay('notifications:DP-1', [el, second]);
    assert.equal(h.sent.length, 4);
    assert.equal(h.sent[3].rects.length, 3);

    /* Clearing an existing overlay sends the remainder; clearing a missing one is a no-op. */
    h.api.setOverlay('bar:DP-1', null);
    assert.equal(h.sent.length, 5);
    assert.equal(h.sent[4].rects.length, 2);
    h.api.setOverlay('bar:DP-1', null);
    assert.equal(h.sent.length, 5);

    /* Invalid elements in a list are filtered before the empty check. */
    const hidden = makeElement({ left: 0, top: 0, width: 10, height: 10 }, { hidden: true });
    const before = h.sent.length;
    h.api.setOverlay('osk:DP-1', [el, hidden]);
    assert.equal(h.sent.length, before + 1);
    /* notifications:DP-1 still contributes its two rects; the hidden element contributes none. */
    assert.equal(h.sent[before].rects.length, 3);
    const beforeEmpty = h.sent.length;
    h.api.setOverlay('empty:DP-1', hidden);
    assert.equal(h.sent.length, beforeEmpty);
  });

  it('sameOverlayRects compares every rect field and length', () => {
    const h = makeShell();
    const base = {
      x: 1, y: 2, width: 3, height: 4,
      passthrough: true, keep_focus: false, blur: true,
    };
    assert.equal(h.api.sameOverlayRects([], []), true);
    assert.equal(h.api.sameOverlayRects([base], [{ ...base }]), true);
    assert.equal(h.api.sameOverlayRects([base], []), false);
    assert.equal(h.api.sameOverlayRects([base], [base, base]), false);
    for (const change of [
      { x: 9 },
      { y: 9 },
      { width: 9 },
      { height: 9 },
      { passthrough: false },
      { keep_focus: true },
      { blur: false },
    ]) {
      assert.equal(
        h.api.sameOverlayRects([base], [{ ...base, ...change }]),
        false,
        `expected ${JSON.stringify(change)} to differ`,
      );
    }
  });

  it('dropOverlaysForOutput matches output name after the first colon only', () => {
    const h = makeShell();
    const rect = (i) => ({
      x: i, y: i, width: 10, height: 10,
      passthrough: false, keep_focus: false, blur: false,
    });
    const keys = [
      'bar:DP-1',
      'notifications:DP-1',
      'bar:foo:DP-1',
      'bar:DP-11',
      'bar:DP-1:extra',
      'DP-1',
      'launcher:HDMI-A-1',
    ];
    keys.forEach((key, i) => h.api.maps.overlays.set(key, [rect(i)]));

    h.api.dropOverlaysForOutput('DP-1');
    const remaining = [...h.api.maps.overlays.keys()];
    assert.equal(remaining.includes('bar:DP-1'), false);
    assert.equal(remaining.includes('notifications:DP-1'), false);
    /* Only the segment after the first colon counts as the output name. */
    assert.equal(remaining.includes('bar:foo:DP-1'), true);
    assert.equal(remaining.includes('bar:DP-11'), true);
    assert.equal(remaining.includes('bar:DP-1:extra'), true);
    assert.equal(remaining.includes('DP-1'), true);
    assert.equal(remaining.includes('launcher:HDMI-A-1'), true);
    assert.equal(remaining.length, 5);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].type, 'shell.overlay');
    assert.equal(h.sent[0].rects.length, 5);

    /* Nothing left for that output: no send. */
    h.api.dropOverlaysForOutput('DP-1');
    assert.equal(h.sent.length, 1);
  });
});

/* ------------------------------------------------------------------------
 * 3. session serialize/restore
 * --------------------------------------------------------------------- */

describe('session serialize/restore', () => {
  it('serialiseNode and reviveNode walk a deep 5000-node tree iteratively', () => {
    const h = makeShell();
    let tree = { type: 'leaf', app: 'deep-app', weight: 1 };
    for (let i = 0; i < 4999; i++) {
      tree = {
        type: 'split', dir: 'horizontal', layout: 'split',
        weight: 1, active: 0, children: [tree],
      };
    }

    const serialised = h.api.serialiseNode(tree);
    assert.equal(serialised.type, 'split');
    let node = serialised;
    let splits = 0;
    while (node.type === 'split') {
      assert.equal(node.children.length, 1);
      splits += 1;
      node = node.children[0];
    }
    assert.equal(splits, 4999);
    assert.equal(node.type, 'leaf');
    assert.equal(node.app, 'deep-app');

    const budget = { nodes: 0 };
    const revived = h.api.reviveNode(tree, budget);
    assert.equal(revived.type, 'split');
    node = revived;
    splits = 0;
    while (node.type === 'split') {
      assert.equal(node.children.length, 1);
      splits += 1;
      node = node.children[0];
    }
    assert.equal(splits, 4999);
    assert.equal(node.type, 'leaf');
    assert.equal(node.app, 'deep-app');
    assert.ok(node.id < 0);
    assert.equal(budget.nodes, 5000);
    assert.equal(h.api.getSlotsPending(), 1);
    assert.equal(h.api.constants.MAX_SESSION_NODES, 10000);
  });

  it('serialiseNode resolves live views and swallows, drops app-less leaves, bad types and empty splits', () => {
    const h = makeShell();
    h.api.maps.views.set(1, {
      app_id: 'app-one', title: 'Title', tag: 'tag-one',
      pseudotile: { width: 100, height: 50 },
    });
    h.api.maps.views.set(2, {
      swallowParent: 3, app_id: 'child-app', tag: 'child-tag',
    });
    h.api.maps.views.set(3, {
      app_id: '', title: 'ParentTitle', tag: 'parent-tag', pseudotile: null,
    });

    const out = h.api.serialiseNode({
      type: 'split', dir: 'vertical', layout: 'ignored', weight: 2,
      active: 1, width: 0.5,
      children: [
        { type: 'leaf', id: 1, weight: 3, width: 0.25, tag: 'node-tag' },
        { type: 'leaf', app: 'fallback' },
        { type: 'leaf' },
        { type: 'weird' },
        { type: 'split', children: [] },
        { type: 'leaf', id: 2 },
      ],
    });
    assert.equal(out.type, 'split');
    assert.equal(out.layout, 'split');
    assert.equal(out.dir, 'vertical');
    assert.equal(out.weight, 2);
    assert.equal(out.active, 1);
    assert.equal(out.width, 0.5);
    assert.equal(out.children.length, 3);

    const first = out.children[0];
    assert.equal(first.app, 'app-one');
    assert.equal(first.tag, 'tag-one');
    assert.equal(first.weight, 3);
    assert.equal(first.width, 0.25);
    assert.deepStrictEqual(toPlain(first.pseudotile), { width: 100, height: 50 });
    assert.equal(h.api.hasOwn(first, 'id'), false);

    const fallback = out.children[1];
    assert.equal(fallback.app, 'fallback');
    assert.equal(fallback.weight, 1);
    assert.equal(h.api.hasOwn(fallback, 'width'), false);
    assert.equal(h.api.hasOwn(fallback, 'tag'), false);

    /* A swallowed view serialises the parent that swallowed it. */
    const swallowed = out.children[2];
    assert.equal(swallowed.app, 'ParentTitle');
    assert.equal(swallowed.tag, 'parent-tag');
    assert.equal(h.api.hasOwn(swallowed, 'pseudotile'), false);

    /* Root invalid shapes and app-less leaves produce null. */
    assert.equal(h.api.serialiseNode(null), null);
    assert.equal(h.api.serialiseNode([]), null);
    assert.equal(h.api.serialiseNode({ type: 'leaf' }), null);
    assert.equal(h.api.serialiseNode({ type: 'leaf', id: 99 }), null);
    assert.equal(h.api.serialiseNode({ type: 'split', children: [] }), null);
    assert.equal(h.api.serialiseNode({ type: 'split', children: [{ type: 'leaf' }] }), null);
  });

  it('serialiseSession writes an output named __proto__ as an own property without touching the prototype', () => {
    const h = makeShell();
    h.api.maps.outputs.set('__proto__', { workspace: 5, previous: 9 });
    h.api.maps.outputs.set('DP-1', { workspace: 2, previous: 3 });
    h.api.maps.outputs.set('DP-2', { workspace: 4 });

    const saved = h.api.serialiseSession();
    assert.equal(h.api.prototypeIsPlainObject(saved.outputs), true);
    assert.equal(h.api.hasOwn(saved.outputs, '__proto__'), true);
    assert.equal(saved.outputs.workspace, undefined);
    assert.equal(saved.outputs.previous, undefined);
    assert.equal(saved.outputs['__proto__'].workspace, 5);
    assert.equal(saved.outputs['__proto__'].previous, 9);
    assert.equal(saved.outputs['DP-1'].workspace, 2);
    assert.equal(saved.outputs['DP-1'].previous, 3);
    assert.equal(saved.outputs['DP-2'].workspace, 4);
    assert.equal(h.api.hasOwn(saved.outputs['DP-2'], 'previous'), false);
    assert.deepStrictEqual([...h.api.keys(saved.outputs)].sort(), ['DP-1', 'DP-2', '__proto__']);
  });

  it('forEachSessionEntry rejects arrays, caps entries, skips inherited keys and honours false', () => {
    const h = makeShell();
    assert.equal(h.api.constants.MAX_SESSION_ENTRIES, 4096);

    const visited = [];
    h.api.forEachSessionEntry([1, 2, 3], (k, v) => visited.push([k, v]));
    const withProp = [1];
    withProp.extra = 2;
    h.api.forEachSessionEntry(withProp, (k, v) => visited.push([k, v]));
    for (const ignored of [null, undefined, 42, 'str', true]) {
      h.api.forEachSessionEntry(ignored, (k, v) => visited.push([k, v]));
    }
    assert.equal(visited.length, 0);

    const proto = { inherited: 'x' };
    const object = Object.create(proto);
    object.own = 'y';
    const seen = [];
    h.api.forEachSessionEntry(object, (key, value) => {
      seen.push([key, value]);
      return undefined;
    });
    assert.deepStrictEqual(seen, [['own', 'y']]);

    const order = [];
    h.api.forEachSessionEntry({ a: 1, b: 2, c: 3 }, (key, value) => {
      order.push([key, value]);
      if (key === 'b') return false;
    });
    assert.deepStrictEqual(order, [['a', 1], ['b', 2]]);

    const big = {};
    for (let i = 0; i < 5000; i++) big[`k${i}`] = i;
    let count = 0;
    let lastKey = null;
    h.api.forEachSessionEntry(big, (key) => {
      count += 1;
      lastKey = key;
    });
    assert.equal(count, 4096);
    assert.equal(lastKey, 'k4095');
  });

  it('safeSessionWeight and safeSessionColumnWidth clamp and reject non-finite values', () => {
    const h = makeShell();
    assert.equal(h.api.safeSessionWeight(NaN), 1);
    assert.equal(h.api.safeSessionWeight(Infinity), 1);
    assert.equal(h.api.safeSessionWeight(-Infinity), 1);
    assert.equal(h.api.safeSessionWeight(undefined), 1);
    assert.equal(h.api.safeSessionWeight(null), 1);
    assert.equal(h.api.safeSessionWeight('2'), 1);
    assert.equal(h.api.safeSessionWeight(0), 1);
    assert.equal(h.api.safeSessionWeight(-5), 1);
    assert.equal(h.api.safeSessionWeight(1), 1);
    assert.equal(h.api.safeSessionWeight(0.5), 0.5);
    assert.equal(h.api.safeSessionWeight(0.01), 0.15);
    assert.equal(h.api.safeSessionWeight(0.15), 0.15);
    assert.equal(h.api.safeSessionWeight(1e9), 1000000);
    assert.equal(h.api.safeSessionWeight(1000000), 1000000);
    assert.equal(h.api.safeSessionWeight(-0), 1);

    for (const bad of [NaN, Infinity, -Infinity, undefined, null, '0.5']) {
      assert.equal(h.api.safeSessionColumnWidth(bad), null);
    }
    assert.equal(h.api.safeSessionColumnWidth(0.5), 0.5);
    assert.equal(h.api.safeSessionColumnWidth(0.1), 0.1);
    assert.equal(h.api.safeSessionColumnWidth(1), 1);
    assert.equal(h.api.safeSessionColumnWidth(0), 0.1);
    assert.equal(h.api.safeSessionColumnWidth(-1), 0.1);
    assert.equal(h.api.safeSessionColumnWidth(0.01), 0.1);
    assert.equal(h.api.safeSessionColumnWidth(5), 1);
  });

  it('sanitizeFloatingSlot keeps positive finite dimensions and only valid optional fields', () => {
    const h = makeShell();
    const clean = h.api.sanitizeFloatingSlot({
      app: 'term',
      workspace: '3',
      tag: 'tab',
      x: -12.5,
      y: 40,
      width: 0,
      height: 100,
      output: 'DP-1',
      special: '',
      hidden: false,
      pseudotile: { width: 100.4, height: 50.6 },
    });
    assert.deepStrictEqual(toPlain(clean), {
      app: 'term', workspace: 3, tag: 'tab', x: -12.5, y: 40, height: 100,
      output: 'DP-1', hidden: false, pseudotile: { width: 100, height: 51 },
    });
    assert.equal(h.api.hasOwn(clean, 'width'), false);
    assert.equal(h.api.hasOwn(clean, 'special'), false);

    const bare = h.api.sanitizeFloatingSlot({
      app: 'two',
      workspace: 2,
      tag: '',
      x: NaN,
      y: Infinity,
      width: -1,
      height: NaN,
      output: 7,
      special: 9,
      hidden: 'yes',
      pseudotile: { width: 0, height: 10 },
    });
    assert.deepStrictEqual(toPlain(bare), { app: 'two', workspace: 2 });
    assert.equal(h.api.hasOwn(bare, 'tag'), false);
    assert.equal(h.api.hasOwn(bare, 'x'), false);
    assert.equal(h.api.hasOwn(bare, 'width'), false);
    assert.equal(h.api.hasOwn(bare, 'hidden'), false);
    assert.equal(h.api.hasOwn(bare, 'pseudotile'), false);
    assert.equal(h.api.hasOwn(h.api.sanitizeFloatingSlot({ app: 'a', workspace: 2, output: '' }), 'output'), true);
  });

  it('restoreSession refuses invalid JSON, schema violations and non-empty sessions before touching state', () => {
    const invalidJson = makeShell();
    invalidJson.api.restoreSession('{not json');
    assert.equal(invalidJson.errors.length, 1);
    assert.match(String(invalidJson.errors[0][0]), /not valid JSON/);
    assert.equal(invalidJson.warns.length, 0);
    assert.equal(invalidJson.dndCalls.length, 0);
    assert.equal(invalidJson.api.maps.workspaces.size, 0);
    assert.equal(invalidJson.api.getSlotTimeoutId(), null);
    assert.equal(invalidJson.timers.scheduled.length, 0);
    assert.equal(invalidJson.controls.relayoutCalls, 0);
    assert.deepStrictEqual([...invalidJson.api.sortedWorkspaceIds()], [1, 2, 3, 4, 5, 6, 7, 8, 9]);

    const schemaCases = [
      ['array document', '[]', /not an object/],
      ['null document', 'null', /not an object/],
      ['version 2', '{"version":2,"workspaces":{}}', /version 2/],
      ['version string', '{"version":"1","workspaces":{}}', /version "1"/],
      ['version missing', '{"workspaces":{}}', /version undefined/],
      ['workspaces missing', '{"version":1}', /workspaces is not an object/],
      ['workspaces array', '{"version":1,"workspaces":[]}', /workspaces is not an object/],
      ['workspaces null', '{"version":1,"workspaces":null}', /workspaces is not an object/],
    ];
    for (const [label, text, pattern] of schemaCases) {
      const h = makeShell();
      h.api.restoreSession(text);
      assert.equal(h.errors.length, 0, label);
      assert.equal(h.warns.length, 1, label);
      assert.match(String(h.warns[0][0]), /session schema/, label);
      assert.match(String(h.warns[0][0]), pattern, label);
      assert.equal(h.dndCalls.length, 0, label);
      assert.equal(h.api.maps.workspaces.size, 0, label);
      assert.equal(h.api.getSlotsPending(), 0, label);
      assert.equal(h.api.getSlotTimeoutId(), null, label);
      assert.equal(h.timers.scheduled.length, 0, label);
      assert.equal(h.controls.relayoutCalls, 0, label);
      assert.deepStrictEqual([...h.api.sortedWorkspaceIds()], [1, 2, 3, 4, 5, 6, 7, 8, 9], label);
    }

    const nonEmpty = makeShell();
    nonEmpty.api.maps.views.set(7, { app_id: 'already' });
    nonEmpty.api.restoreSession(JSON.stringify({
      version: 1,
      notification_dnd: true,
      workspace_catalog: [{ id: 50, name: 'New' }],
      workspaces: { 10: { type: 'leaf', app: 'term' } },
      outputs: { 'DP-1': { workspace: 2 } },
      floating: [{ app: 'f', workspace: 2, width: 10, height: 10 }],
    }));
    assert.equal(nonEmpty.warns.length, 1);
    assert.match(String(nonEmpty.warns[0][0]), /1 window is already open/);
    assert.equal(nonEmpty.dndCalls.length, 0);
    assert.equal(nonEmpty.api.maps.workspaceCatalog.has(50), false);
    assert.equal(nonEmpty.api.maps.workspaces.size, 0);
    assert.equal(nonEmpty.api.maps.rememberedOutputWorkspaces.size, 0);
    assert.equal(nonEmpty.api.getSlotsPending(), 0);
    assert.equal(nonEmpty.timers.scheduled.length, 0);
    assert.equal(nonEmpty.controls.relayoutCalls, 0);

    nonEmpty.api.maps.views.set(8, { app_id: 'second' });
    nonEmpty.api.restoreSession(JSON.stringify({ version: 1, workspaces: {} }));
    assert.equal(nonEmpty.warns.length, 2);
    assert.match(String(nonEmpty.warns[1][0]), /2 windows are already open/);
  });

  it('restoreSession rejects boolean workspace IDs and keeps an old previous value', () => {
    const h = makeShell();
    assert.equal(h.api.sessionWorkspaceId(true), null);
    assert.equal(h.api.sessionWorkspaceId(false), null);
    assert.equal(h.api.sessionWorkspaceId('5'), 5);
    assert.equal(h.api.sessionWorkspaceId(5), 5);

    h.api.maps.outputs.set('DP-1', { workspace: 1, previous: 4 });
    h.api.restoreSession(JSON.stringify({
      version: 1,
      workspace_catalog: [
        { id: true, name: 'BOOL-CATALOG' },
        { id: false, name: 'FALSE-CATALOG' },
        { id: 20, name: 'TWENTY' },
      ],
      workspaces: { 21: { type: 'leaf', app: 'ok' } },
      workspace_homes: { 20: 'DP-9' },
      workspace_state: { 20: { layout: 'scrolling' } },
      floating: [
        { app: 'bool-float', workspace: true, width: 10, height: 10 },
        { app: 'ok-float', workspace: 20, width: 20, height: 20 },
      ],
      outputs: {
        'DP-1': { workspace: 20, previous: true },
        'DP-2': { workspace: true, previous: 3 },
      },
    }));

    assert.equal(h.warns.length, 0);
    assert.equal(h.errors.length, 0);
    assert.equal(h.api.maps.workspaceCatalog.get(1), '1');
    assert.equal(h.api.maps.workspaceCatalog.get(20), 'TWENTY');
    assert.deepStrictEqual(
      [...h.api.sortedWorkspaceIds()],
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 20, 21],
    );
    assert.equal(h.api.maps.workspaceHomes.get(20), 'DP-9');
    assert.equal(h.api.maps.workspaceHomes.size, 1);
    assert.deepStrictEqual(toPlain(h.api.maps.workspaceRuntime.get(20)), { layout: 'scrolling' });

    const floats = h.api.getFloatSlots();
    assert.equal(floats.length, 1);
    assert.equal(floats[0].app, 'ok-float');
    assert.equal(floats[0].workspace, 20);
    assert.equal(floats[0].width, 20);

    assert.equal(h.api.maps.outputs.get('DP-1').workspace, 20);
    assert.equal(h.api.maps.outputs.get('DP-1').previous, 4);
    assert.equal(h.api.maps.rememberedOutputWorkspaces.get('DP-1'), 20);
    assert.equal(h.api.maps.rememberedOutputWorkspaces.has('DP-2'), false);
    assert.equal(h.api.maps.rememberedOutputWorkspaces.size, 1);
    assert.equal(h.api.getSlotsPending(), 1);
  });

  it('restoreSession skips previous when it equals workspace, while restoring different previous', () => {
    const h = makeShell();
    h.api.maps.outputs.set('DP-1', { workspace: 1, previous: 4 });
    h.api.maps.outputs.set('DP-2', { workspace: 1 });
    h.api.maps.outputs.set('DP-4', { workspace: 1, previous: 7 });
    h.api.restoreSession(JSON.stringify({
      version: 1,
      workspaces: {},
      outputs: {
        'DP-1': { workspace: 3, previous: 3 },
        'DP-2': { workspace: 3, previous: 5 },
        'DP-3': { workspace: 4, previous: 4 },
        'DP-4': { workspace: '3', previous: 3 },
      },
    }));
    assert.equal(h.warns.length, 0);
    assert.equal(h.api.maps.outputs.get('DP-1').workspace, 3);
    assert.equal(h.api.maps.outputs.get('DP-1').previous, 4);
    assert.equal(h.api.maps.outputs.get('DP-2').workspace, 3);
    assert.equal(h.api.maps.outputs.get('DP-2').previous, 5);
    assert.equal(h.api.maps.outputs.get('DP-4').workspace, 3);
    assert.equal(h.api.maps.outputs.get('DP-4').previous, 7);
    assert.equal(h.api.maps.outputs.has('DP-3'), false);
    assert.equal(h.api.maps.rememberedOutputWorkspaces.get('DP-3'), 4);
    assert.equal(h.api.maps.rememberedOutputWorkspaces.get('DP-1'), 3);
  });

  it('reviveNode drops empty-app leaves and empty splits, charges the budget and keeps tag-only slots', () => {
    const h = makeShell();
    const droppedBudget = { nodes: 0 };
    assert.equal(h.api.reviveNode({ type: 'leaf' }, droppedBudget), null);
    assert.equal(droppedBudget.nodes, 1);
    assert.equal(h.api.reviveNode({ type: 'leaf', app: '' }, { nodes: 0 }), null);
    assert.equal(h.api.reviveNode({ type: 'leaf', tag: '' }, { nodes: 0 }), null);
    assert.equal(h.api.getSlotsPending(), 0);

    const tagOnly = h.api.reviveNode({ type: 'leaf', tag: 'taggy' }, { nodes: 0 });
    assert.equal(tagOnly.type, 'leaf');
    assert.equal(tagOnly.id, -1);
    assert.equal(tagOnly.tag, 'taggy');
    assert.equal(h.api.hasOwn(tagOnly, 'app'), false);
    assert.equal(h.api.getSlotsPending(), 1);

    /* Empty splits are pruned, whether root or nested. */
    assert.equal(h.api.reviveNode({ type: 'split', children: [] }), null);
    assert.equal(h.api.reviveNode({ type: 'split' }), null);
    const nestedEmpty = h.api.reviveNode({
      type: 'split',
      children: [
        { type: 'split', children: [] },
        { type: 'split', children: [{ type: 'split', children: [] }] },
      ],
    });
    assert.equal(nestedEmpty, null);

    /* Weight, column width, pseudotile and active are sanitised; empty split siblings drop. */
    const revived = h.api.reviveNode({
      type: 'split', dir: 'vertical', weight: 0, active: 99,
      children: [
        { type: 'split', children: [] },
        {
          type: 'leaf', app: 'one', weight: 0.01, width: 0.01,
          pseudotile: { width: 100.4, height: 50.6 },
        },
        { type: 'leaf', app: 'two', weight: 1e9, width: 9 },
      ],
    });
    assert.equal(revived.type, 'split');
    assert.equal(revived.dir, 'vertical');
    assert.equal(revived.weight, 1);
    assert.equal(revived.children.length, 2);
    assert.equal(revived.active, 1);
    const one = revived.children[0];
    const two = revived.children[1];
    assert.equal(one.app, 'one');
    assert.equal(one.weight, 0.15);
    assert.equal(one.width, 0.1);
    assert.deepStrictEqual(toPlain(one.pseudotile), { width: 100, height: 51 });
    assert.equal(two.app, 'two');
    assert.equal(two.weight, 1000000);
    assert.equal(two.width, 1);
    assert.ok(one.id < 0 && two.id < 0);

    /* Non-object children spend the node budget too. */
    const budget = { nodes: 0 };
    const mixed = h.api.reviveNode({
      type: 'split',
      children: [1, 'two', null, { type: 'leaf', app: 'keep' }],
    }, budget);
    assert.equal(mixed.children.length, 1);
    assert.equal(mixed.children[0].app, 'keep');
    assert.equal(budget.nodes, 5);
  });

  it('restoreSession restores workspaces, homes, runtime, floating filters, DND and schedules the slot timeout', () => {
    const h = makeShell();
    h.api.restoreSession(JSON.stringify({
      version: 1,
      layout: 'scrolling',
      notification_dnd: true,
      workspace_catalog: [{ id: 10, name: 'Mapped' }],
      workspaces: {
        10: {
          type: 'split', dir: 'horizontal', active: 5,
          children: [
            {
              type: 'split', dir: 'vertical',
              children: [
                { type: 'leaf', app: 'a' },
                { type: 'leaf', app: 'b' },
              ],
            },
            { type: 'split', children: [] },
          ],
        },
      },
      workspace_homes: { 10: 'DP-9' },
      workspace_state: { 10: { layout: 'scrolling' } },
      outputs: { 'HDMI-A-1': { workspace: 10 } },
      floating: [
        { tag: 'tag-only', workspace: 2, width: 100, height: 80 },
        { app: '', tag: '', workspace: 2, width: 100, height: 80 },
        { app: 'app-only', workspace: 2, width: 100, height: 80 },
        { app: 'no-width', workspace: 2, width: 0, height: -5 },
        { app: 'bad-ws', workspace: 0, width: 100, height: 80 },
      ],
    }));

    assert.equal(h.errors.length, 0);
    assert.equal(h.warns.length, 0);
    assert.equal(h.api.getRestoringSession(), false);
    assert.equal(h.dndCalls.length, 1);
    assert.equal(h.dndCalls[0].value, true);
    assert.equal(h.dndCalls[0].opts.fromConfig, true);

    assert.equal(h.api.maps.workspaceCatalog.get(10), 'Mapped');
    const root = h.api.maps.workspaces.get(10);
    assert.equal(root.type, 'split');
    assert.equal(root.dir, 'horizontal');
    assert.equal(root.layout, 'split');
    assert.equal(root.children.length, 1);
    assert.equal(root.active, 0);
    const column = root.children[0];
    assert.equal(column.type, 'split');
    assert.equal(column.dir, 'vertical');
    assert.equal(column.layout, 'split');
    assert.equal(column.width, h.api.constants.COLUMN_WIDTHS[1]);
    assert.equal(column.children.length, 2);
    assert.equal(column.children[0].app, 'a');
    assert.equal(column.children[1].app, 'b');
    assert.equal(h.api.getSlotsPending(), 2);
    assert.equal(h.api.maps.workspaceHomes.get(10), 'DP-9');
    assert.deepStrictEqual(toPlain(h.api.maps.workspaceRuntime.get(10)), { layout: 'scrolling' });
    assert.equal(h.api.maps.rememberedOutputWorkspaces.get('HDMI-A-1'), 10);

    const floats = h.api.getFloatSlots();
    assert.equal(floats.length, 3);
    assert.equal(floats[0].tag, 'tag-only');
    assert.equal(floats[0].width, 100);
    assert.equal(floats[1].app, 'app-only');
    assert.equal(floats[2].app, 'no-width');
    assert.equal(h.api.hasOwn(floats[2], 'width'), false);
    assert.equal(h.api.hasOwn(floats[2], 'height'), false);

    assert.equal(h.timers.scheduled.length, 1);
    assert.equal(h.timers.scheduled[0].delay, h.api.constants.SLOT_TIMEOUT_MS);
    assert.equal(h.api.getSlotTimeoutId(), h.timers.scheduled[0].id);
    assert.equal(h.controls.relayoutCalls, 1);
    assert.equal(h.api.getTreeGeneration(), 1);
  });

  it('restoreSession suppresses on_created_empty and restores the previous restoringSession flag', () => {
    const h = makeShell();
    h.api.maps.workspaceRules.set(10, { on_created_empty: 'spawn-me' });
    assert.equal(h.api.getRestoringSession(), false);
    h.api.restoreSession(JSON.stringify({
      version: 1,
      workspaces: { 10: { type: 'leaf', app: 'app' } },
    }));
    assert.equal(h.sent.filter((m) => m.type === 'shell.exec').length, 0);
    assert.equal(h.api.getRestoringSession(), false);
    assert.equal(h.api.maps.workspaceCatalog.has(10), true);

    /* The flag is restored to its prior value, even when it was already true. */
    h.api.setRestoringSession(true);
    h.api.restoreSession(JSON.stringify({ version: 1, workspaces: {} }));
    assert.equal(h.api.getRestoringSession(), true);
  });

  it('restoreSession wraps a bare leaf root in a split and drops empty roots', () => {
    const h = makeShell();
    h.api.restoreSession(JSON.stringify({
      version: 1,
      workspaces: {
        10: { type: 'leaf', app: 'solo' },
        11: { type: 'split', children: [] },
        12: { type: 'split', children: [{ type: 'split', children: [] }] },
        13: {
          type: 'split', active: 99,
          children: [
            { type: 'leaf', app: 'first' },
            { type: 'leaf', app: 'second' },
          ],
        },
      },
    }));
    const solo = h.api.maps.workspaces.get(10);
    assert.equal(solo.type, 'split');
    assert.equal(solo.dir, 'horizontal');
    assert.equal(solo.children.length, 1);
    assert.equal(solo.children[0].type, 'leaf');
    assert.equal(solo.children[0].app, 'solo');
    assert.equal(h.api.maps.workspaces.has(11), false);
    assert.equal(h.api.maps.workspaces.has(12), false);
    const multi = h.api.maps.workspaces.get(13);
    assert.equal(multi.children.length, 2);
    assert.equal(multi.active, 1);
    assert.equal(multi.children[0].app, 'first');
    assert.equal(multi.children[1].app, 'second');
    assert.equal(h.api.getSlotsPending(), 3);
  });

  it('restoreSession tracks and cleans up slot timeouts on re-restore, drop and timer fire', () => {
    const h = makeShell();
    h.api.restoreSession(JSON.stringify({
      version: 1,
      workspaces: { 10: { type: 'leaf', app: 'a' } },
    }));
    assert.equal(h.timers.scheduled.length, 1);
    const first = h.timers.scheduled[0];
    assert.equal(first.delay, h.api.constants.SLOT_TIMEOUT_MS);
    assert.equal(h.api.getSlotTimeoutId(), first.id);

    /* A second restore cancels the previous handle before scheduling a new one. */
    h.api.restoreSession(JSON.stringify({ version: 1, workspaces: {} }));
    assert.ok(h.timers.cleared.includes(first.id));
    assert.equal(h.timers.pending().includes(first.id), false);
    assert.equal(h.timers.scheduled.length, 2);
    const second = h.timers.scheduled[1];
    assert.notEqual(second.id, first.id);
    assert.equal(h.api.getSlotTimeoutId(), second.id);

    /* Dropping slots cancels the handle and clears it. */
    h.api.dropUnclaimedSlots();
    assert.ok(h.timers.cleared.includes(second.id));
    assert.equal(h.api.getSlotTimeoutId(), null);
    assert.equal(h.timers.pending().length, 0);

    /* Floating-only slots still get a timeout; firing it clears the handle. */
    const floatingOnly = makeShell();
    floatingOnly.api.restoreSession(JSON.stringify({
      version: 1,
      workspaces: {},
      floating: [{ app: 'f', workspace: 2, width: 10, height: 10 }],
    }));
    assert.equal(floatingOnly.api.getSlotsPending(), 0);
    assert.equal(floatingOnly.api.getFloatSlots().length, 1);
    assert.equal(floatingOnly.timers.scheduled.length, 1);
    const timer = floatingOnly.timers.scheduled[0];
    assert.equal(floatingOnly.api.getSlotTimeoutId(), timer.id);
    const beforeRelayout = floatingOnly.controls.relayoutCalls;
    assert.equal(floatingOnly.timers.run(timer.id), true);
    assert.equal(floatingOnly.api.getSlotTimeoutId(), null);
    assert.equal(floatingOnly.api.getFloatSlots().length, 0);
    assert.equal(floatingOnly.controls.relayoutCalls, beforeRelayout);

    /* No slots and no floating slots: no timer at all. */
    const empty = makeShell();
    empty.api.restoreSession(JSON.stringify({ version: 1, workspaces: {} }));
    assert.equal(empty.timers.scheduled.length, 0);
    assert.equal(empty.api.getSlotTimeoutId(), null);
  });
});

/* ------------------------------------------------------------------------
 * 4. session slots & gestures
 * --------------------------------------------------------------------- */

describe('session slots & gestures', () => {
  it('claimSlot matches live slots by app or tag only, once each, and copies pseudotile', () => {
    const h = makeShell();
    const root = h.api.newSplit('horizontal');
    const live = h.api.newLeaf(3);
    live.app = 'terminal';
    const slot = h.api.newLeaf(-1);
    slot.app = 'terminal';
    slot.width = 0.5;
    slot.pseudotile = { width: 100, height: 50 };
    root.children.push(live, slot);
    h.api.maps.workspaces.set(1, root);
    h.api.maps.views.set(10, { pseudotile: null });
    h.api.setSlotsPending(1);

    assert.equal(h.api.claimSlot(10, 'terminal'), true);
    assert.equal(slot.id, 10);
    assert.equal(slot.width, 0.5);
    assert.equal(h.api.hasOwn(slot, 'app'), false);
    assert.equal(h.api.hasOwn(slot, 'tag'), false);
    assert.equal(h.api.hasOwn(slot, 'pseudotile'), false);
    assert.equal(h.api.getSlotsPending(), 0);
    assert.deepStrictEqual(toPlain(h.api.maps.views.get(10).pseudotile), { width: 100, height: 50 });
    assert.equal(live.id, 3);
    assert.equal(h.api.claimSlot(11, 'terminal'), false);

    /* slotsPending === 0 refuses before matching. */
    const secondRoot = h.api.newSplit('horizontal');
    const secondSlot = h.api.newLeaf(-2);
    secondSlot.app = 'terminal';
    secondRoot.children.push(secondSlot);
    h.api.maps.workspaces.set(2, secondRoot);
    h.api.setSlotsPending(0);
    assert.equal(h.api.claimSlot(12, 'terminal'), false);
    assert.equal(secondSlot.id, -2);

    /* Both app and tag absent is a refusal. */
    h.api.setSlotsPending(1);
    assert.equal(h.api.claimSlot(12, null, null), false);
    assert.equal(h.api.claimSlot(12, '', ''), false);
    assert.equal(h.api.claimSlot(12, undefined), false);
    assert.equal(secondSlot.id, -2);
  });

  it('claimSlot claims tag-only slots without an app', () => {
    const h = makeShell();
    const root = h.api.newSplit('horizontal');
    const slot = h.api.newLeaf(-1);
    slot.tag = 'tab-tag';
    const tagOnly = h.api.newLeaf(-2);
    tagOnly.tag = 'solo-tag';
    root.children.push(slot, tagOnly);
    h.api.maps.workspaces.set(2, root);
    h.api.setSlotsPending(2);

    assert.equal(h.api.claimSlot(5, null, 'wrong'), false);
    assert.equal(slot.id, -1);
    assert.equal(h.api.claimSlot(5, 'not-the-tag', 'tab-tag'), true);
    assert.equal(slot.id, 5);
    assert.equal(h.api.hasOwn(slot, 'tag'), false);
    assert.equal(h.api.getSlotsPending(), 1);

    assert.equal(h.api.claimSlot(6, null, 'solo-tag'), true);
    assert.equal(tagOnly.id, 6);
    assert.equal(h.api.hasOwn(tagOnly, 'tag'), false);
    assert.equal(h.api.getSlotsPending(), 0);
  });

  it('claimFloatSlot matches app and tag-only slots, splices them out and clamps the rect', () => {
    const h = makeShell();
    h.api.setFloatSlots([
      { app: 'term', workspace: 2, x: 1, y: 2, width: 100, height: 80 },
      { tag: 'ftag', workspace: 2, x: 3, y: 4, width: 50, height: 60 },
    ]);

    assert.equal(h.api.claimFloatSlot(1, null, null), null);
    assert.equal(h.api.claimFloatSlot(1, '', ''), null);
    assert.equal(h.api.getFloatSlots().length, 2);

    /* The app-only slot is claimed by app, ignoring the null tag. */
    const appSlot = h.api.getFloatSlots()[0];
    assert.equal(h.api.claimFloatSlot(1, 'term', null), appSlot);
    assert.equal(appSlot.app, 'term');
    assert.equal(h.api.getFloatSlots().length, 1);
    assert.equal(h.api.claimFloatSlot(2, 'term'), null);

    /* A tag-only slot ignores the app and matches tag only. */
    assert.equal(h.api.claimFloatSlot(3, 'ftag'), null);
    assert.equal(h.api.claimFloatSlot(3, null, 'ftag').tag, 'ftag');
    assert.equal(h.api.getFloatSlots().length, 0);
    assert.equal(h.api.claimFloatSlot(4, 'term'), null);
  });

  it('dropUnclaimedSlots prunes negative slots in one pass per tree, skips removeLeaf and is idempotent', () => {
    const h = makeShell();
    const root1 = h.api.newSplit('horizontal');
    const slot1 = h.api.newLeaf(-1);
    slot1.app = 'slot1';
    const live1 = h.api.newLeaf(1);
    const nested = h.api.newSplit('vertical');
    const slot2 = h.api.newLeaf(-2);
    slot2.app = 'slot2';
    const live2 = h.api.newLeaf(2);
    nested.children.push(slot2, live2);
    root1.children.push(slot1, live1, nested);

    const root2 = h.api.newSplit('horizontal');
    root2.children.push(h.api.newLeaf(3));

    const root3 = h.api.newSplit('horizontal');
    const slot3 = h.api.newLeaf(-3);
    slot3.app = 'slot3';
    root3.children.push(slot3);

    h.api.maps.workspaces.set(1, root1);
    h.api.maps.workspaces.set(2, root2);
    h.api.maps.workspaces.set(3, root3);
    h.api.setSlotsPending(3);
    h.api.setFloatSlots([{ app: 'f', workspace: 1, width: 10, height: 10 }]);
    h.api.setSlotTimeoutId(null);

    h.api.resetSpy();
    const genBefore = h.api.getTreeGeneration();
    const relayoutBefore = h.controls.relayoutCalls;
    h.api.dropUnclaimedSlots();

    assert.equal(h.api.getFloatSlots().length, 0);
    assert.equal(h.api.getSlotsPending(), 0);
    assert.equal(h.api.getSlotTimeoutId(), null);
    assert.equal(h.api.getTreeGeneration(), genBefore + 1);
    assert.equal(h.controls.relayoutCalls, relayoutBefore + 1);

    assert.deepStrictEqual([...root1.children].map((c) => c.id ?? c.type), [1, 'split']);
    assert.equal(root1.children[1], nested);
    assert.deepStrictEqual([...nested.children].map((c) => c.id), [2]);
    assert.equal(root2.children[0].id, 3);
    assert.equal(root3.children.length, 0);

    const spy = h.api.spy();
    assert.equal(spy.removeLeaf, 0);
    assert.equal(spy.collapse, 2);

    /* Second call with no pending slots returns before walking or relayouting. */
    h.api.resetSpy();
    h.api.dropUnclaimedSlots();
    assert.equal(h.api.getTreeGeneration(), genBefore + 1);
    assert.equal(h.controls.relayoutCalls, relayoutBefore + 1);
    assert.deepStrictEqual({ ...h.api.spy() }, { collapse: 0, removeLeaf: 0, dissolveSwallow: 0 });

    /* Dropping after a restore cancels the tracked slot timeout. */
    const restored = makeShell();
    restored.api.restoreSession(JSON.stringify({
      version: 1,
      workspaces: { 10: { type: 'leaf', app: 'a' } },
    }));
    const timerId = restored.api.getSlotTimeoutId();
    assert.ok(timerId !== null);
    restored.api.dropUnclaimedSlots();
    assert.ok(restored.timers.cleared.includes(timerId));
    assert.equal(restored.api.getSlotTimeoutId(), null);
  });

  it('clampRestoredFloatingRect clamps to the output area and leaves invalid fields alone', () => {
    const h = makeShell();
    addOutput(h, 'DP-1', 2, 1920, 1080);

    const big = { workspace: 2, x: 5000, y: 5000, width: 5000, height: 2000 };
    h.api.clampRestoredFloatingRect(big);
    assert.equal(big.width, 1920);
    assert.equal(big.height, 1080);
    assert.equal(big.x, 1880);
    assert.equal(big.y, 1040);

    const left = { workspace: 2, x: -5000, y: -5000, width: 500, height: 500 };
    h.api.clampRestoredFloatingRect(left);
    assert.equal(left.x, -460);
    assert.equal(left.y, 0);

    const noSize = { workspace: 2, x: 5000, y: 5000 };
    h.api.clampRestoredFloatingRect(noSize);
    assert.equal(noSize.x, 1880);
    assert.equal(noSize.y, 1040);
    assert.equal(h.api.hasOwn(noSize, 'width'), false);
    assert.equal(h.api.hasOwn(noSize, 'height'), false);

    const narrow = { workspace: 2, x: -100, y: 0, width: 1, height: 1 };
    h.api.clampRestoredFloatingRect(narrow);
    assert.equal(narrow.width, 1);
    assert.equal(narrow.height, 1);
    assert.equal(narrow.x, 0);

    const nonFinite = { workspace: 2, x: 5000, y: 5000, width: NaN, height: Infinity };
    h.api.clampRestoredFloatingRect(nonFinite);
    assert.ok(Number.isNaN(nonFinite.width));
    assert.equal(nonFinite.height, Infinity);
    assert.equal(nonFinite.x, 1880);
    assert.equal(nonFinite.y, 1040);

    /* Area dimensions that are not positive leave the rect alone. */
    addOutput(h, 'DP-2', 3, 0, -100);
    const untouched = { workspace: 3, x: 50, y: 60, width: 500, height: 500 };
    h.api.clampRestoredFloatingRect(untouched);
    assert.deepStrictEqual(toPlain(untouched), { workspace: 3, x: 50, y: 60, width: 500, height: 500 });

    /* Missing output falls back to the active output. */
    const fallback = { workspace: 9, x: 5000, y: 5000, width: 100, height: 100 };
    h.api.clampRestoredFloatingRect(fallback);
    assert.equal(fallback.x, 5000);
    h.controls.activeOutputName = 'DP-1';
    h.api.clampRestoredFloatingRect(fallback);
    assert.equal(fallback.x, 1880);
    assert.equal(fallback.y, 1040);

    /* No area at all is a no-op, and missing windowsEl does not throw. */
    h.api.maps.outputs.set('DP-4', { workspace: 4 });
    const missingEl = { workspace: 4, x: 5000, y: 5000, width: 500, height: 500 };
    h.api.clampRestoredFloatingRect(missingEl);
    assert.equal(missingEl.x, 5000);
  });

  it('moveViewToWorkspace guards unknown views, invalid destinations and same-workspace moves before dissolving', () => {
    const h = makeShell();
    assert.equal(h.api.moveViewToWorkspace(99, 20), false);
    assert.equal(h.api.maps.workspaceCatalog.has(20), false);

    const floating = { workspace: 2, x: 0, y: 0, width: 100, height: 80 };
    h.api.maps.views.set(1, { floating, swallowParent: 2, swallowWorkspace: 2 });
    for (const bad of [0, -1, 1.5, 'abc', null, undefined, NaN]) {
      assert.equal(h.api.moveViewToWorkspace(1, bad), false, `expected ${String(bad)} rejected`);
    }
    assert.equal(h.api.maps.views.get(1).floating.workspace, 2);
    assert.equal(h.api.maps.views.get(1).swallowParent, 2);

    /* Same workspace, numeric or string, refuses before dissolving. */
    assert.equal(h.api.moveViewToWorkspace(1, 2), false);
    assert.equal(h.api.moveViewToWorkspace(1, '2'), false);
    assert.equal(h.api.maps.views.get(1).floating.workspace, 2);
    assert.equal(h.api.maps.views.get(1).swallowParent, 2);
  });

  it('moveViewToWorkspace moves tiled and floating windows and carries fullscreen/maximised state', () => {
    const h = makeShell();
    const root1 = h.api.newSplit('horizontal');
    root1.children.push(h.api.newLeaf(1), h.api.newLeaf(2));
    h.api.maps.workspaces.set(1, root1);
    h.api.maps.views.set(1, { floating: null });
    h.api.maps.views.set(2, { floating: null });
    h.api.maps.fullscreens.set(1, 1);
    h.api.maps.maximized.set(1, 1);
    h.api.resetSpy();
    const gen = h.api.getTreeGeneration();

    assert.equal(h.api.moveViewToWorkspace(1, 3), true);
    assert.deepStrictEqual([...root1.children].map((c) => c.id), [2]);
    const root3 = h.api.maps.workspaces.get(3);
    assert.equal(root3.dir, 'horizontal');
    assert.equal(root3.children.length, 1);
    assert.equal(root3.children[0].id, 1);
    assert.equal(root3.children[0].width, h.api.constants.COLUMN_WIDTHS[1]);
    assert.equal(h.api.maps.fullscreens.has(1), false);
    assert.equal(h.api.maps.fullscreens.get(3), 1);
    assert.equal(h.api.maps.maximized.has(1), false);
    assert.equal(h.api.maps.maximized.get(3), 1);
    assert.equal(h.api.getTreeGeneration(), gen + 1);
    assert.equal(h.api.spy().dissolveSwallow, 1);

    const h2 = makeShell();
    const float = { workspace: 2, x: 10, y: 20, width: 100, height: 80 };
    h2.api.maps.views.set(4, { floating: float });
    h2.api.maps.fullscreens.set(2, 4);
    h2.api.maps.maximized.set(2, 4);
    const gen2 = h2.api.getTreeGeneration();
    assert.equal(h2.api.moveViewToWorkspace(4, 5), true);
    assert.equal(float.workspace, 5);
    assert.equal(h2.api.maps.workspaces.size, 0);
    assert.equal(h2.api.maps.fullscreens.has(2), false);
    assert.equal(h2.api.maps.fullscreens.get(5), 4);
    assert.equal(h2.api.maps.maximized.has(2), false);
    assert.equal(h2.api.maps.maximized.get(5), 4);
    assert.equal(h2.api.getTreeGeneration(), gen2 + 1);
  });

  it('gestureScroll rejects non-finite deltas, start offsets and overflowing sums', () => {
    const h = makeShell();
    h.api.maps.outputs.set('DP-1', { workspace: 1 });
    h.controls.activeOutputName = 'DP-1';
    h.api.maps.scrollOffsets.set(1, 100);
    h.api.gestureScroll(20);
    assert.equal(h.api.maps.scrollOffsets.get(1), 120);
    assert.equal(h.api.getGestureWorkspace(), 1);
    assert.equal(h.controls.gestureRelayoutCalls, 1);

    h.api.gestureScroll(30, null, 50);
    assert.equal(h.api.maps.scrollOffsets.get(1), 80);
    assert.equal(h.controls.gestureRelayoutCalls, 2);

    h.api.maps.scrollOffsets.set(1, 20);
    h.api.gestureScroll(-100);
    assert.equal(h.api.maps.scrollOffsets.get(1), 0);
    assert.equal(h.controls.gestureRelayoutCalls, 3);

    const bad = makeShell();
    bad.api.maps.outputs.set('DP-1', { workspace: 1 });
    bad.controls.activeOutputName = 'DP-1';
    bad.api.maps.scrollOffsets.set(1, 50);
    for (const dx of [Infinity, -Infinity, NaN]) {
      bad.api.gestureScroll(dx);
      assert.equal(bad.api.maps.scrollOffsets.get(1), 50);
      assert.equal(bad.api.getGestureWorkspace(), null);
      bad.api.gestureScroll(10, null, dx);
      assert.equal(bad.api.maps.scrollOffsets.get(1), 50);
    }
    assert.equal(bad.controls.gestureRelayoutCalls, 0);
    assert.equal(bad.api.getGestureWorkspace(), null);

    /* Two finite values whose sum overflows must not poison the stored offset. */
    bad.api.maps.scrollOffsets.set(1, Number.MAX_VALUE);
    bad.api.gestureScroll(Number.MAX_VALUE);
    assert.equal(bad.api.maps.scrollOffsets.get(1), Number.MAX_VALUE);
    assert.equal(bad.api.getGestureWorkspace(), null);
    bad.api.gestureScroll(Number.MAX_VALUE, null, Number.MAX_VALUE);
    assert.equal(bad.api.maps.scrollOffsets.get(1), Number.MAX_VALUE);
    assert.equal(bad.controls.gestureRelayoutCalls, 0);

    /* Missing output and non-scrolling layout are no-ops. */
    const missing = makeShell();
    missing.controls.activeOutputName = 'NONE';
    missing.api.gestureScroll(10);
    assert.equal(missing.api.maps.scrollOffsets.size, 0);
    assert.equal(missing.controls.gestureRelayoutCalls, 0);

    const notScrolling = makeShell();
    notScrolling.api.maps.outputs.set('DP-1', { workspace: 1 });
    notScrolling.controls.activeOutputName = 'DP-1';
    notScrolling.api.setLayoutMode('extension-layout');
    notScrolling.api.gestureScroll(10);
    assert.equal(notScrolling.api.maps.scrollOffsets.size, 0);
    assert.equal(notScrolling.api.getGestureWorkspace(), null);
    assert.equal(notScrolling.controls.gestureRelayoutCalls, 0);
  });

  it('gestureSettle falls back to a finite column width when width is NaN', () => {
    const h = makeShell();
    h.api.maps.workspaceRules.set(2, { gaps: { inner: 10 } });
    h.controls.areas.set(2, { left: 0, right: 1000 });
    const root = h.api.newSplit('horizontal');
    const col0 = h.api.newLeaf(11);
    col0.width = NaN;
    const col1 = h.api.newLeaf(12);
    col1.width = 0.5;
    const col2 = h.api.newLeaf(13);
    col2.width = 0.5;
    root.children.push(col0, col1, col2);
    h.api.maps.workspaces.set(2, root);
    for (const id of [11, 12, 13]) h.api.maps.views.set(id, { floating: null });
    h.api.maps.scrollOffsets.set(2, 0);
    h.api.setGestureWorkspace(2);
    const relayoutBefore = h.controls.relayoutCalls;

    h.api.gestureSettle();
    assert.equal(h.api.getGestureWorkspace(), null);
    assert.equal(h.controls.relayoutCalls, relayoutBefore + 1);
    assert.equal(h.sent.length, 1);
    assert.deepStrictEqual(h.sent[0], { type: 'view.focus', id: 12 });
  });

  it('gestureSettle only focuses an existing non-negative view id', () => {
    /* A column whose first leaf is an unclaimed negative slot must not focus it. */
    const h = makeShell();
    h.api.maps.workspaceRules.set(2, { gaps: { inner: 10 } });
    h.controls.areas.set(2, { left: 100, right: 1100 });
    const root = h.api.newSplit('horizontal');
    const column = h.api.newSplit('vertical');
    const slotLeaf = h.api.newLeaf(-1);
    slotLeaf.app = 'pending';
    const validLeaf = h.api.newLeaf(21);
    column.children.push(slotLeaf, validLeaf);
    root.children.push(column);
    h.api.maps.workspaces.set(2, root);
    h.api.maps.views.set(21, { floating: null });
    h.api.maps.scrollOffsets.set(2, 0);
    h.api.setGestureWorkspace(2);
    const relayoutBefore = h.controls.relayoutCalls;
    h.api.gestureSettle();
    assert.equal(h.api.getGestureWorkspace(), null);
    assert.equal(h.controls.relayoutCalls, relayoutBefore + 1);
    assert.equal(h.sent.length, 0);

    /* A removed positive id is not focused either; a live one is. */
    const removed = makeShell();
    removed.api.maps.workspaceRules.set(2, { gaps: { inner: 10 } });
    removed.controls.areas.set(2, { left: 0, right: 1000 });
    const removedRoot = removed.api.newSplit('horizontal');
    const removedColumn = removed.api.newSplit('vertical');
    const goneLeaf = removed.api.newLeaf(15);
    const liveLeaf = removed.api.newLeaf(32);
    removedColumn.children.push(goneLeaf, liveLeaf);
    removedRoot.children.push(removedColumn);
    removed.api.maps.workspaces.set(2, removedRoot);
    removed.api.maps.views.set(32, { floating: null });
    removed.api.maps.scrollOffsets.set(2, 0);
    removed.api.setGestureWorkspace(2);
    const removedRelayout = removed.controls.relayoutCalls;
    removed.api.gestureSettle();
    assert.equal(removed.controls.relayoutCalls, removedRelayout + 1);
    assert.equal(removed.sent.length, 0);

    const live = makeShell();
    live.api.maps.workspaceRules.set(2, { gaps: { inner: 10 } });
    live.controls.areas.set(2, { left: 0, right: 1000 });
    const liveRoot = live.api.newSplit('horizontal');
    const liveColumn = live.api.newSplit('vertical');
    liveColumn.children.push(live.api.newLeaf(31), live.api.newLeaf(32));
    liveRoot.children.push(liveColumn);
    live.api.maps.workspaces.set(2, liveRoot);
    live.api.maps.views.set(31, { floating: null });
    live.api.maps.views.set(32, { floating: null });
    live.api.maps.scrollOffsets.set(2, 0);
    live.api.setGestureWorkspace(2);
    live.api.gestureSettle();
    assert.equal(live.sent.length, 1);
    assert.deepStrictEqual(live.sent[0], { type: 'view.focus', id: 31 });

    /* Null gesture workspace, empty columns and missing area are no-ops. */
    const guard = makeShell();
    guard.api.setGestureWorkspace(null);
    guard.api.gestureSettle();
    assert.equal(guard.controls.relayoutCalls, 0);
    assert.equal(guard.sent.length, 0);

    guard.api.maps.workspaceRules.set(2, { gaps: { inner: 10 } });
    guard.controls.areas.set(2, { left: 0, right: 1000 });
    const guardRoot = guard.api.newSplit('horizontal');
    guardRoot.children.push(guard.api.newLeaf(50));
    guard.api.maps.workspaces.set(2, guardRoot);
    guard.api.setGestureWorkspace(2);
    const guardRelayout = guard.controls.relayoutCalls;
    guard.api.gestureSettle();
    assert.equal(guard.controls.relayoutCalls, guardRelayout);
    assert.equal(guard.sent.length, 0);

    guard.api.maps.views.set(50, { floating: null });
    guard.controls.areas.delete(2);
    guard.api.setGestureWorkspace(2);
    guard.api.gestureSettle();
    assert.equal(guard.controls.relayoutCalls, guardRelayout);
    assert.equal(guard.sent.length, 0);
  });
});
