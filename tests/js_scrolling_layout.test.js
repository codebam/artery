/* SPDX-License-Identifier: MIT
 *
 * Standalone Node unit tests for the scrolling strip layout in
 * data/shell/scrolling.js (no browser, compositor, or external packages).
 *
 * Loads the real scrolling.js into an isolated node:vm context with a minimal
 * fake DOM and state maps, then exercises gap resolution (computed, inline
 * fallback, rules, smart gaps), singleWindowOn, renderStrip column widths and
 * scroll clamping/preservation, scrollFocus navigation, consume/expel tree
 * reshaping, and width/height preset cycling out of maximize.
 *
 *   node tests/js_scrolling_layout.test.js
 *   node --test tests/js_scrolling_layout.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SCROLLING_PATH = path.join(__dirname, '..', 'data', 'shell', 'scrolling.js');
const SCROLLING_SOURCE = fs.readFileSync(SCROLLING_PATH, 'utf8');

const EXPORT_SNIPPET = `
;globalThis.__api = {
  COLUMN_WIDTHS, COLUMN_HEIGHTS,
  gapPx, gapOuterPx, edgeGapPx, singleWindowOn, renderStrip,
  scrollFocus, consumeWindow, expelWindow, cycleColumnWidth, cycleWindowHeight,
  workspaceRoot, findLeaf, isMaximized, isMinimized,
  getGapsSmart() { return gapsSmart; },
  setGapsSmart(v) { gapsSmart = v; },
};
`;

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function makeStyle() {
  return {
    setProperty(name, value) { this[name] = String(value); },
    getPropertyValue(name) { return this[name] ?? ''; },
    removeProperty(name) { delete this[name]; },
  };
}

function makeEl(tag = 'div', rect = { left: 0, top: 0, width: 1000, height: 800 }) {
  const classes = new Set();
  const el = {
    tagName: String(tag).toUpperCase(),
    className: '',
    style: makeStyle(),
    dataset: {},
    children: [],
    hidden: false,
    _rect: rect,
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      contains: (n) => classes.has(n),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
    },
    append(...nodes) { this.children.push(...nodes); },
    addEventListener() {},
    getBoundingClientRect() { return el._rect; },
  };
  return el;
}

function leafNode(id, extra = {}) {
  return { type: 'leaf', id, weight: 1, ...extra };
}

function stackNode(children, width, extra = {}) {
  const node = {
    type: 'split', dir: 'vertical', layout: 'split',
    weight: 1, active: 0, children, ...extra,
  };
  if (width !== undefined) node.width = width;
  return node;
}

function stripRoot(columns) {
  return {
    type: 'split', dir: 'horizontal', layout: 'split',
    weight: 1, active: 0, children: columns,
  };
}

function makeEnv() {
  const sent = [];
  const crossed = [];
  const maxCalls = [];
  const floats = new Map();
  const rules = {};
  const modes = {};
  const relayouts = { count: 0 };

  const documentEl = makeEl('html');
  const sandbox = {
    console,
    document: {
      documentElement: documentEl,
      createElement: (tag) => makeEl(tag),
    },
    workspaces: new Map(),
    views: new Map(),
    outputs: new Map(),
    fullscreens: new Map(),
    maximized: new Map(),
    scrollOffsets: new Map(),
    selectedIds: new Set(),
    renderedIds: new Set(),
    focusedId: null,
    renderingWorkspace: null,
    gestureWorkspace: null,
    columnDragWorkspace: null,
    focusCrossesOutputs: false,
    treeGeneration: 1,
    __rules: rules,
    __modes: modes,
    __activeWorkspace: 1,
    ensureWorkspace: (n) => n,
    floatingOf: (id) => floats.get(id) ?? null,
    workspaceRule: (ws) => rules[ws] ?? {},
    layoutModeOf: (ws) => modes[ws] ?? 'scrolling',
    activeWorkspace: () => sandbox.__activeWorkspace,
    vpdbg: () => {},
    dissolveSwallow: () => {},
    relayoutAll: () => { relayouts.count += 1; },
    send: (msg) => {
      sent.push(plain(msg));
      // Model the compositor applying view.focus to the focused view.
      if (msg.type === 'view.focus') sandbox.focusedId = msg.id;
    },
    focusOutputDirection: (dir) => { crossed.push(dir); },
    setMaximized: (id, on) => {
      maxCalls.push([id, on]);
      const ws = sandbox.workspaces.has(wsOf(id)) ? wsOf(id) : 1;
      if (on) sandbox.maximized.set(ws, id); else sandbox.maximized.delete(ws);
    },
  };
  function wsOf(id) {
    for (const [ws, root] of sandbox.workspaces) {
      if (JSON.stringify(root).includes('"id":' + id)) return ws;
    }
    return 1;
  }

  vm.createContext(sandbox);
  vm.runInContext(SCROLLING_SOURCE + EXPORT_SNIPPET, sandbox, {
    filename: SCROLLING_PATH,
  });

  const api = sandbox.__api;
  const setTree = (ws, root) => {
    sandbox.workspaces.set(ws, root);
    sandbox.treeGeneration += 1;
  };
  const addView = (id, extra = {}) => {
    const view = { id, el: makeEl('div'), minimized: false, ...extra };
    sandbox.views.set(id, view);
    return view;
  };
  const focusIds = () => sent.filter((m) => m.type === 'view.focus').map((m) => m.id);

  return {
    ctx: sandbox, api, sent, crossed, maxCalls, floats, rules, modes,
    relayouts, setTree, addView, focusIds, documentEl,
  };
}

test('gapPx/gapOuterPx defaults, inline fallback, computed precedence and rule override', () => {
  const env = makeEnv();
  const { api, ctx, documentEl, rules } = env;

  // Defaults with neither computed nor inline styles set.
  assert.equal(api.gapPx(1), 8);
  assert.equal(api.gapOuterPx(1), 0);
  assert.equal(api.edgeGapPx(1), 8);

  // Inline fallback (including fractional pixel values).
  documentEl.style.setProperty('--gap', '14.5px');
  documentEl.style.setProperty('--gap-outer', '6px');
  assert.equal(api.gapPx(1), 14.5);
  assert.equal(api.gapOuterPx(1), 6);
  assert.equal(api.edgeGapPx(1), 20.5);

  // Non-numeric inline values fall back to defaults.
  documentEl.style.setProperty('--gap', 'wide');
  assert.equal(api.gapPx(1), 8);

  // Computed style wins over inline when present; empty computed falls through.
  const computed = { '--gap': '20px', '--gap-outer': '' };
  ctx.getComputedStyle = () => ({ getPropertyValue: (p) => computed[p] ?? '' });
  assert.equal(api.gapPx(1), 20);
  assert.equal(api.gapOuterPx(1), 6); // inline fallback when computed is empty

  // Explicit per-workspace rule beats both styles; 0 is finite and honoured.
  rules[1] = { gaps: { inner: 0, outer: 12 } };
  assert.equal(api.gapPx(1), 0);
  assert.equal(api.gapOuterPx(1), 12);
  assert.equal(api.gapPx(2), 20); // other workspace still uses stylesheet
});

test('edgeGapPx smart gaps collapse to outer gap only for a lone full-area window', () => {
  const env = makeEnv();
  const { api, ctx, rules, setTree, addView } = env;

  setTree(1, stripRoot([leafNode(1, { width: 1 })]));
  addView(1);
  rules[1] = { gaps: { inner: 16, outer: 4, smart: false } };
  assert.equal(api.edgeGapPx(1), 20);

  rules[1].gaps.smart = true;
  assert.equal(api.singleWindowOn(1), true);
  assert.equal(api.edgeGapPx(1), 4);

  // Zero outer gap -> zero edge padding under smart gaps.
  rules[1].gaps.outer = 0;
  assert.equal(api.edgeGapPx(1), 0);

  // Global gapsSmart flag is honoured when the rule leaves smart unset.
  rules[1] = { gaps: { inner: 10, outer: 3 } };
  api.setGapsSmart(true);
  assert.equal(api.getGapsSmart(), true);
  assert.equal(api.edgeGapPx(1), 3);
  // Negative outer gap clamps edge padding to >= 0.
  rules[1].gaps.outer = -5;
  assert.equal(api.edgeGapPx(1), 0);
  api.setGapsSmart(false);
  ctx.__rules[1].gaps.smart = false;
  assert.equal(api.edgeGapPx(1), 5); // inner 10 + outer -5 -> 5
});

test('singleWindowOn distinguishes full-width from half-width lone strip columns', () => {
  const env = makeEnv();
  const { api, ctx, rules, setTree, addView } = env;

  assert.equal(api.singleWindowOn(null), false);

  setTree(1, stripRoot([leafNode(1, { width: 1 })]));
  addView(1);
  assert.equal(api.singleWindowOn(1), true);

  // A lone half-width strip column does not fill the tiling area.
  ctx.workspaces.get(1).children[0].width = 0.5;
  assert.equal(api.singleWindowOn(1), false);

  // Missing width is treated as width 0 for the >= 1 check.
  delete ctx.workspaces.get(1).children[0].width;
  assert.equal(api.singleWindowOn(1), false);

  // Non-scrolling layouts give a lone window the whole area on count alone.
  ctx.__modes[1] = 'tiling';
  assert.equal(api.singleWindowOn(1), true);
  ctx.__modes[1] = 'scrolling';

  // Two stacked windows in one column is still two windows.
  ctx.workspaces.get(1).children[0] = stackNode(
    [leafNode(1), leafNode(2)], 1);
  addView(2);
  assert.equal(api.singleWindowOn(1), false);

  // Unclaimed slots without a view and minimized windows do not count as shown.
  ctx.workspaces.get(1).children = [
    leafNode(1, { width: 1 }),
    leafNode(99, { width: 0.5 }), // no view in `views` for 99
  ];
  ctx.treeGeneration += 1;
  assert.equal(api.singleWindowOn(1), true);
  ctx.views.get(1).minimized = true;
  assert.equal(api.singleWindowOn(1), false);

  rules[1] = { gaps: { smart: true } };
  assert.equal(api.singleWindowOn(1), false);
});

test('renderStrip column width formula, dividers, and view filtering', () => {
  const env = makeEnv();
  const { api, ctx, setTree, addView } = env;
  env.rules[1] = { gaps: { inner: 10, outer: 0 } };

  setTree(1, stripRoot([
    leafNode(1, { width: 0.5 }),
    leafNode(2, { width: 0.25 }),
    leafNode(3, { width: 1 }),
    leafNode(4, { width: 0.75 }), // unclaimed (no view) -> skipped
  ]));
  addView(1); addView(2); addView(3);
  ctx.focusedId = 1;

  const output = { workspace: 1, windowsEl: makeEl('div', { left: 0, top: 0, width: 1000, height: 800 }) };
  const strip = api.renderStrip(ctx.workspaces.get(1), output);
  assert.ok(strip);
  assert.equal(strip.className, 'strip');

  const areaWidth = 1000 - 2 * api.edgeGapPx(1); // 980
  const gap = 10;
  const expectedWidths = [0.5, 0.25, 1].map(
    (w) => Math.round((areaWidth + gap) * w - gap));
  assert.deepEqual(expectedWidths, [485, 238, 980]);

  const colEls = strip.children.filter((el) => el.className === 'column');
  const dividers = strip.children.filter((el) => el.className === 'divider');
  assert.equal(colEls.length, 3);
  assert.equal(dividers.length, 2);
  assert.deepEqual(colEls.map((el) => el.style.width), ['485px', '238px', '980px']);
  // Full-width column fills the padded area; two halves + divider fill it too.
  assert.equal(Number(colEls[2].style.width.replace('px', '')), areaWidth);
  assert.equal(485 + 10 + 485, areaWidth);
  // Interleaved order: col, divider, col, divider, col.
  assert.deepEqual(strip.children.map((el) => el.className),
    ['column', 'divider', 'column', 'divider', 'column']);

  // Non-finite container rect returns a bare strip without writing scroll state.
  const savedOffset = ctx.scrollOffsets.get(1);
  output.windowsEl._rect = { left: 0, top: 0, width: NaN, height: 800 };
  const early = api.renderStrip(ctx.workspaces.get(1), output);
  assert.equal(early.className, 'strip');
  assert.equal(early.dataset.scroll, undefined);
  assert.equal(ctx.scrollOffsets.get(1), savedOffset);

  // Zero drawable columns returns null.
  output.windowsEl._rect = { left: 0, top: 0, width: 1000, height: 800 };
  setTree(1, stripRoot([]));
  assert.equal(api.renderStrip(ctx.workspaces.get(1), output), null);
});

test('renderStrip scroll offset clamping, minimal adjustment, and zero-width preserve', () => {
  const env = makeEnv();
  const { api, ctx, setTree, addView } = env;
  env.rules[1] = { gaps: { inner: 10, outer: 0 } };

  setTree(1, stripRoot([
    leafNode(1, { width: 0.5 }),  // width 485, start 0
    leafNode(2, { width: 0.25 }), // width 238, start 495
    leafNode(3, { width: 1 }),    // width 980, start 743
  ]));
  addView(1); addView(2); addView(3);

  const output = { workspace: 1, windowsEl: makeEl('div', { left: 0, top: 0, width: 1000, height: 800 }) };
  const root = ctx.workspaces.get(1);
  // Total strip extent = 485 + 10 + 238 + 10 + 980 = 1723; area = 980; max scroll = 743.

  // Focusing a column wider than (or equal to) the area aligns it to its start.
  ctx.focusedId = 3;
  let strip = api.renderStrip(root, output);
  assert.equal(strip.dataset.scroll, '743');
  assert.equal(strip.style.transform, 'translateX(-743px)');
  assert.equal(ctx.scrollOffsets.get(1), 743);

  // Minimal scroll: a visible focused column leaves an existing offset alone.
  ctx.focusedId = 2; // spans 495..733
  ctx.scrollOffsets.set(1, 100);
  strip = api.renderStrip(root, output);
  assert.equal(strip.dataset.scroll, '100');
  assert.equal(strip.style.transform, 'translateX(-100px)');

  // Off-screen to the right: new scroll target is recorded in dataset/map while
  // transform starts from the previous offset so the animation slides it over.
  ctx.focusedId = 3;
  strip = api.renderStrip(root, output);
  assert.equal(strip.dataset.scroll, '743');
  assert.equal(strip.style.transform, 'translateX(-100px)');

  // Unfocused strip clamps extreme saved offsets to [0, maxScroll].
  ctx.focusedId = 999;
  ctx.scrollOffsets.set(1, 99999);
  strip = api.renderStrip(root, output);
  assert.equal(strip.dataset.scroll, '743');
  assert.equal(ctx.scrollOffsets.get(1), 743);

  ctx.scrollOffsets.set(1, -500);
  strip = api.renderStrip(root, output);
  assert.equal(strip.dataset.scroll, '0');

  // Zero-width (and negative-width) area must not clobber the saved offset.
  ctx.scrollOffsets.set(1, 321);
  output.windowsEl._rect = { left: 0, top: 0, width: 20, height: 800 }; // 20 - 2*10 = 0
  api.renderStrip(root, output);
  assert.equal(ctx.scrollOffsets.get(1), 321);

  output.windowsEl._rect = { left: 0, top: 0, width: 10, height: 800 }; // negative area width
  api.renderStrip(root, output);
  assert.equal(ctx.scrollOffsets.get(1), 321);

  // Mid-drag: auto-scroll to focus is suppressed and .dragging is set.
  output.windowsEl._rect = { left: 0, top: 0, width: 1000, height: 800 };
  ctx.focusedId = 3;
  ctx.scrollOffsets.set(1, 50);
  ctx.columnDragWorkspace = 1;
  strip = api.renderStrip(root, output);
  assert.equal(strip.dataset.scroll, '50');
  assert.equal(strip.style.transform, 'translateX(-50px)');
  assert.equal(strip.classList.contains('dragging'), true);
});

test('scrollFocus left/right/up/down/next/prev/first/last skip empty slots', () => {
  const env = makeEnv();
  const { api, ctx, sent, crossed, setTree, focusIds } = env;
  ctx.focusCrossesOutputs = true;

  // Columns: [empty, stack(10,11), empty, leaf 20, empty, leaf 30].
  setTree(1, stripRoot([
    stackNode([], 0.5),
    stackNode([leafNode(10), leafNode(11)], 0.5),
    stackNode([], 0.25),
    leafNode(20, { width: 0.25 }),
    stackNode([], 0.25),
    leafNode(30, { width: 0.25 }),
  ]));

  // Horizontal skips empty columns in both directions (send() updates focusedId).
  ctx.focusedId = 10;
  api.scrollFocus('right'); // -> 20
  api.scrollFocus('right'); // 20 -> skips empty col 4 -> 30
  api.scrollFocus('left');  // 30 -> 20
  api.scrollFocus('left');  // 20 -> skips empty col 2 -> 10
  assert.deepEqual(focusIds(), [20, 30, 20, 10]);

  // Left from first non-empty column falls off the edge -> crossToOutput('left').
  api.scrollFocus('left');
  assert.deepEqual(crossed, ['left']);
  assert.deepEqual(focusIds(), [20, 30, 20, 10]);

  // Up/down stay inside the column stack and cross the monitor at its ends.
  sent.length = 0; crossed.length = 0;
  ctx.focusedId = 10;
  api.scrollFocus('down'); // 10 -> 11
  api.scrollFocus('up');   // 11 -> 10
  assert.deepEqual(focusIds(), [11, 10]);

  api.scrollFocus('up');   // above first window in column -> output above
  assert.deepEqual(crossed, ['up']);
  api.scrollFocus('down'); // still 10 -> 11
  api.scrollFocus('down'); // below last window in column -> output below
  assert.deepEqual(crossed, ['up', 'down']);

  // Single-leaf column has no vertical siblings -> crosses monitor vertically.
  crossed.length = 0;
  ctx.focusedId = 20;
  api.scrollFocus('up');
  assert.deepEqual(crossed, ['up']);

  // next/prev walk every leaf in strip order and wrap without crossing outputs.
  crossed.length = 0; sent.length = 0;
  ctx.focusCrossesOutputs = true;
  ctx.focusedId = 11;
  api.scrollFocus('next'); // skips empty col 2 -> 20
  assert.deepEqual(focusIds(), [20]);
  ctx.focusedId = 30;
  api.scrollFocus('next'); // wraps to first leaf 10
  assert.deepEqual(focusIds(), [20, 10]);
  ctx.focusedId = 10;
  api.scrollFocus('prev'); // wraps backward to last leaf 30
  assert.deepEqual(focusIds(), [20, 10, 30]);
  assert.deepEqual(crossed, []);

  // first/last skip leading/trailing empty columns.
  sent.length = 0;
  ctx.focusedId = 20;
  api.scrollFocus('first');
  api.scrollFocus('last');
  assert.deepEqual(focusIds(), [10, 30]);

  // With crossToOutput disabled, falling off the strip edge is a no-op.
  crossed.length = 0; sent.length = 0;
  ctx.focusCrossesOutputs = false;
  ctx.focusedId = 10;
  api.scrollFocus('up');
  assert.deepEqual(sent, []);
  assert.deepEqual(crossed, []);

  // All-empty columns never emit view.focus and do not throw.
  setTree(1, stripRoot([stackNode([], 0.5), stackNode([], 0.5)]));
  ctx.focusCrossesOutputs = true;
  env.floats.set(50, { workspace: 1, x: 0, y: 0, width: 10, height: 10 });
  ctx.focusedId = 50; // floating on ws 1 -> focusedWorkspace() === 1
  sent.length = 0; crossed.length = 0;
  api.scrollFocus('first');
  api.scrollFocus('last');
  api.scrollFocus('next');
  api.scrollFocus('prev');
  api.scrollFocus('left');
  api.scrollFocus('right');
  assert.deepEqual(focusIds(), []);
});

test('consumeWindow and expelWindow round-trip and 1-child stack collapse', () => {
  const env = makeEnv();
  const { api, ctx, setTree, relayouts } = env;

  // Start: [leaf 1 (0.5), stack(2,3) (1/3), leaf 4 (0.25)].
  setTree(1, stripRoot([
    leafNode(1, { width: 0.5 }),
    stackNode([leafNode(2), leafNode(3)], 1 / 3),
    leafNode(4, { width: 0.25 }),
  ]));
  ctx.focusedId = 1;
  const before = relayouts.count;

  api.consumeWindow();
  let root = ctx.workspaces.get(1);
  // Stack(2,3) lost its first child and dropped to 1 child -> collapsed to leaf 3
  // inheriting the stack's width (1/3).
  assert.equal(root.children.length, 3);
  assert.equal(root.children[0].type, 'split');
  assert.equal(root.children[0].dir, 'vertical');
  assert.equal(root.children[0].width, 0.5);
  assert.deepEqual(plain(root.children[0].children.map((n) => n.id)), [1, 2]);
  assert.equal(root.children[1].type, 'leaf');
  assert.equal(root.children[1].id, 3);
  assert.equal(root.children[1].width, 1 / 3);
  assert.equal(relayouts.count, before + 1);

  // Expel the consumed window 2 back out: the remaining 1-child stack [1]
  // collapses back into a plain leaf column.
  ctx.focusedId = 2;
  api.expelWindow();
  root = ctx.workspaces.get(1);
  assert.equal(root.children.length, 4);
  assert.deepEqual(plain(root.children.map((n) => n.id)), [1, 2, 3, 4]);
  assert.ok(root.children.every((n) => n.type === 'leaf'));
  assert.equal(root.children[0].width, 0.5);
  assert.equal(root.children[1].width, 0.5); // inherits source stack width

  // Pure leaf consume -> expel round-trip restores two plain columns.
  setTree(1, stripRoot([
    leafNode(10, { width: 1 / 3 }),
    leafNode(11, { width: 1 / 2 }),
  ]));
  ctx.focusedId = 10;
  api.consumeWindow();
  root = ctx.workspaces.get(1);
  assert.equal(root.children.length, 1);
  assert.equal(root.children[0].type, 'split');
  assert.equal(root.children[0].width, 1 / 3);

  ctx.focusedId = 11;
  api.expelWindow();
  root = ctx.workspaces.get(1);
  assert.equal(root.children.length, 2);
  assert.deepEqual(plain(root.children.map((n) => n.id)), [10, 11]);
  assert.ok(root.children.every((n) => n.type === 'leaf'));

  // A 3-child next stack keeps its split shape when 2 children remain.
  setTree(1, stripRoot([
    leafNode(1, { width: 0.5 }),
    stackNode([leafNode(2), leafNode(3), leafNode(4)], 0.5),
  ]));
  ctx.focusedId = 1;
  api.consumeWindow();
  root = ctx.workspaces.get(1);
  assert.equal(root.children.length, 2);
  assert.equal(root.children[1].type, 'split');
  assert.deepEqual(plain(root.children[1].children.map((n) => n.id)), [3, 4]);

  // No-ops: expel on lone leaf column, consume on last column, no focus.
  const snapshot = JSON.stringify(root);
  ctx.focusedId = 3;
  api.expelWindow(); // focused 3 is a lone leaf? No: 3 is inside stack -> expels fine
  assert.notEqual(JSON.stringify(root), snapshot);

  const loneRoot = stripRoot([leafNode(7, { width: 0.5 })]);
  setTree(1, loneRoot);
  ctx.focusedId = 7;
  api.expelWindow(); // already alone
  api.consumeWindow(); // no next column
  assert.equal(ctx.workspaces.get(1).children.length, 1);
  assert.equal(ctx.workspaces.get(1).children[0].type, 'leaf');

  ctx.focusedId = null;
  api.consumeWindow();
  api.expelWindow();
  assert.equal(ctx.workspaces.get(1).children.length, 1);
});

test('cycleColumnWidth and cycleWindowHeight exit maximize first then step presets', () => {
  const env = makeEnv();
  const { api, ctx, maxCalls, setTree, addView, relayouts } = env;

  setTree(1, stripRoot([
    leafNode(1, { width: 1 / 3 }),
    stackNode([leafNode(2, { weight: 1 / 3 }), leafNode(3, { weight: 1 / 3 })], 0.5),
  ]));
  addView(1); addView(2); addView(3);

  // cycleColumnWidth leaves maximize first, then steps 1/3 -> 1/2.
  ctx.focusedId = 1;
  ctx.maximized.set(1, 1);
  assert.equal(api.isMaximized(1), true);
  api.cycleColumnWidth();
  assert.equal(api.isMaximized(1), false);
  assert.deepEqual(maxCalls, [[1, false]]);
  assert.equal(ctx.workspaces.get(1).children[0].width, 1 / 2);

  // Subsequent cycles do not touch maximize and walk the preset list wrapping.
  api.cycleColumnWidth();
  assert.equal(ctx.workspaces.get(1).children[0].width, 2 / 3);
  api.cycleColumnWidth();
  assert.equal(ctx.workspaces.get(1).children[0].width, 1);
  api.cycleColumnWidth();
  assert.equal(ctx.workspaces.get(1).children[0].width, 1 / 3);
  assert.equal(maxCalls.length, 1);

  // cycleWindowHeight on a stacked maximized window clears maximize then cycles
  // COLUMN_HEIGHTS (1/3 -> 1/2, scaled by child count 2 -> weight 1).
  ctx.focusedId = 2;
  ctx.maximized.set(1, 2);
  api.cycleWindowHeight();
  assert.equal(api.isMaximized(2), false);
  assert.ok(maxCalls.some((c) => c[0] === 2 && c[1] === false));
  const leaf2 = api.findLeaf(2).leaf;
  assert.equal(leaf2.weight, 1);

  // Height cycling wraps 1 -> 1/3 (scaled by 2 children).
  api.cycleWindowHeight();
  assert.ok(Math.abs(leaf2.weight - (2 / 3)) < 1e-12);

  // Single-column root: maximize still cleared even though height share is a no-op.
  setTree(1, stripRoot([leafNode(9, { width: 0.5, weight: 1 })]));
  ctx.focusedId = 9;
  ctx.maximized.set(1, 9);
  const relayoutsBefore = relayouts.count;
  api.cycleWindowHeight();
  assert.equal(api.isMaximized(9), false);
  assert.equal(api.findLeaf(9).leaf.weight, 1);
  assert.equal(relayouts.count, relayoutsBefore); // early return before relayout
});
