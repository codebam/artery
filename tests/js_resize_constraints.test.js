/* SPDX-License-Identifier: MIT
 *
 * Standalone Node unit tests for resize constraints in data/shell/resize.js
 * (scrolling columns + floating windows), with no browser or compositor.
 *
 * Evaluates the real scrolling.js and resize.js into one node:vm context so
 * isFullscreen/isMaximized/workspaceOf/columnIndexOf are the real functions.
 * shiftWeightBetween was removed from resize.js when tiling weights were slimmed
 * away (t_5169a451); its subtests run in full wherever resize.js exports it and
 * skip cleanly on trees where it no longer exists.
 *
 *   node tests/js_resize_constraints.test.js
 *   node --test tests/js_resize_constraints.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SHELL_DIR = path.join(__dirname, '..', 'data', 'shell');
const SCROLLING_SOURCE = fs.readFileSync(path.join(SHELL_DIR, 'scrolling.js'), 'utf8');
const RESIZE_SOURCE = fs.readFileSync(path.join(SHELL_DIR, 'resize.js'), 'utf8');

const EXPORT_SNIPPET = `
;globalThis.__api = {
  edgesOf, resizeColumn, resizeByDelta, RESIZE_EDGES,
  shiftWeightBetween: (typeof shiftWeightBetween === 'undefined'
    ? null : shiftWeightBetween),
  workspaceRoot, findLeaf, isFullscreen, isMaximized,
};
`;

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function snapI32(value) {
  if (!Number.isFinite(value)) return null;
  const clamped = Math.max(-2147483648, Math.min(2147483647, Math.round(value)));
  return clamped === 0 ? 0 : clamped;
}

function makeStyle() {
  return {
    setProperty(name, value) { this[name] = String(value); },
    getPropertyValue(name) { return this[name] ?? ''; },
    removeProperty(name) { delete this[name]; },
  };
}

function makeEl() {
  const classes = new Set();
  return {
    style: makeStyle(),
    dataset: {},
    children: [],
    hidden: false,
    classList: {
      add: (...ns) => ns.forEach((n) => classes.add(n)),
      remove: (...ns) => ns.forEach((n) => classes.delete(n)),
      contains: (n) => classes.has(n),
      toggle: (n, force) => {
        const on = force === undefined ? !classes.has(n) : Boolean(force);
        if (on) classes.add(n); else classes.delete(n);
        return on;
      },
    },
    append() {},
    addEventListener() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: 1000, height: 800 }; },
  };
}

function leafNode(id, extra = {}) {
  return { type: 'leaf', id, weight: 1, ...extra };
}

function makeEnv() {
  const floats = new Map();
  const relayouts = { gesture: 0, full: 0 };
  const sandbox = {
    console,
    document: {
      documentElement: makeEl(),
      createElement: () => makeEl(),
    },
    windowsElRect: { left: 0, top: 0, width: 1000, height: 800 },
    __area: { left: 0, top: 0, right: 1000, bottom: 800 },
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
    snapI32,
    ensureWorkspace: (n) => n,
    floatingOf: (id) => floats.get(id) ?? null,
    workspaceRule: () => ({}),
    layoutModeOf: () => 'scrolling',
    activeWorkspace: () => 1,
    windowsAreaOf: (ws) => sandbox.__area,
    vpdbg: () => {},
    dissolveSwallow: () => {},
    relayoutAll: () => { relayouts.full += 1; },
    gestureRelayout: () => { relayouts.gesture += 1; },
    isGesturing: () => false,
    endGesture: () => {},
    send: () => {},
    focusOutputDirection: () => {},
    setMaximized: () => {},
  };

  vm.createContext(sandbox);
  vm.runInContext(SCROLLING_SOURCE, sandbox, { filename: 'scrolling.js' });
  vm.runInContext(RESIZE_SOURCE + EXPORT_SNIPPET, sandbox, { filename: 'resize.js' });

  const root = { type: 'split', dir: 'horizontal', children: [] };
  sandbox.workspaces.set(1, root);
  sandbox.treeGeneration += 1;

  const setColumns = (columns) => {
    root.children = columns;
    sandbox.treeGeneration += 1;
  };
  const addFloat = (id, rect, viewExtra = {}, styleExtra = {}) => {
    const rec = { workspace: 1, x: 100, y: 100, width: 300, height: 200, ...rect };
    floats.set(id, rec);
    const el = makeEl();
    Object.assign(el.style, styleExtra);
    sandbox.views.set(id, { id, el, ...viewExtra });
    return rec;
  };

  return {
    ctx: sandbox, api: sandbox.__api, root, floats, relayouts,
    setColumns, addFloat,
  };
}

test('shiftWeightBetween: zero-delta no-op, non-finite healing, tiny-total floor', (t) => {
  const env = makeEnv();
  const fn = env.api.shiftWeightBetween;
  if (typeof fn !== 'function') {
    t.skip('shiftWeightBetween removed from slimmed resize.js (t_5169a451)');
    return;
  }

  // Zero delta never even repairs a below-floor weight.
  let a = { weight: 0.05 }, b = { weight: 1 };
  assert.equal(fn(a, b, 0), false);
  assert.equal(a.weight, 0.05);
  assert.equal(b.weight, 1);

  // Non-finite fraction or missing node is rejected without mutation.
  for (const frac of [NaN, Infinity, -Infinity]) {
    assert.equal(fn(a, b, frac), false);
  }
  assert.equal(fn(null, b, 0.1), false);
  assert.equal(fn(a, null, 0.1), false);
  assert.equal(a.weight, 0.05);

  // Non-finite / non-positive weights are healed to 1 before sharing total.
  a = { weight: NaN }; b = { weight: 2 };
  assert.equal(fn(a, b, 0.5), true);
  assert.equal(a.weight, 2.5); // total 3, 1 + 0.5*3 = 2.5
  assert.equal(b.weight, 0.5);

  a = { weight: 0 }; b = { weight: Infinity };
  assert.equal(fn(a, b, -0.5), true); // both healed to 1, total 2
  assert.equal(a.weight, 0.15); // 1 - 0.5*2 = 0 clamped to MIN_WEIGHT 0.15
  assert.equal(b.weight, 1.85);

  // Tiny total uses total/2 as floor instead of MIN_WEIGHT (0.15) so neither
  // side ever goes negative and their sum stays exact.
  a = { weight: 0.02 }; b = { weight: 0.04 };
  assert.equal(fn(a, b, 10), true);
  assert.equal(a.weight, 0.03);
  assert.equal(b.weight, 0.03);
  assert.ok(b.weight >= 0);

  // Ordinary MIN_WEIGHT floor at normal totals.
  a = { weight: 1 }; b = { weight: 1 };
  fn(a, b, -10);
  assert.equal(a.weight, 0.15);
  assert.equal(b.weight, 1.85);
});

test('edgesOf maps named edges and falls back to bottom-right', () => {
  const { api } = makeEnv();
  assert.deepEqual(plain(api.edgesOf('top-left')),
    { west: true, north: true, horizontal: true, vertical: true });
  assert.deepEqual(plain(api.edgesOf('bottom-right')),
    { west: false, north: false, horizontal: true, vertical: true });
  assert.deepEqual(plain(api.edgesOf('top')),
    { west: false, north: true, horizontal: false, vertical: true });
  assert.deepEqual(plain(api.edgesOf('left')),
    { west: true, north: false, horizontal: true, vertical: false });

  for (const bad of [undefined, null, '', 'middle', 'top_left', 42]) {
    assert.deepEqual(plain(api.edgesOf(bad)), plain(api.edgesOf('bottom-right')));
  }
  assert.equal(api.edgesOf('bogus'), api.RESIZE_EDGES['bottom-right']);
});

test('resizeColumn clamps to [0.1, 1], west sign, and leaves neighbours alone', () => {
  const env = makeEnv();
  const { api, root, setColumns, ctx } = env;
  setColumns([leafNode(1, { width: 0.5 }), leafNode(2, { width: 0.4 })]);
  ctx.__area = { left: 0, top: 0, right: 1000, bottom: 800 }; // extent 1000

  assert.equal(api.resizeColumn(1, 1, 250, false), true);
  assert.equal(root.children[0].width, 0.75);
  assert.equal(root.children[1].width, 0.4); // neighbour keeps its width

  assert.equal(api.resizeColumn(1, 1, 5000, false), true);
  assert.equal(root.children[0].width, 1); // capped at 1

  assert.equal(api.resizeColumn(1, 1, -5000, false), true);
  assert.equal(root.children[0].width, 0.1); // floored at 0.1

  // West edge: leftward pointer (negative dx) widens; rightward shrinks.
  root.children[0].width = 0.5;
  assert.equal(api.resizeColumn(1, 1, -200, true), true);
  assert.ok(Math.abs(root.children[0].width - 0.7) < 1e-12);
  assert.equal(api.resizeColumn(1, 1, 200, true), true);
  assert.ok(Math.abs(root.children[0].width - 0.5) < 1e-12);

  // Invalid deltas, unknown column, and zero extent are rejected.
  assert.equal(api.resizeColumn(1, 1, NaN, false), false);
  assert.equal(api.resizeColumn(1, 1, Infinity, false), false);
  assert.equal(api.resizeColumn(1, 999, 100, false), false);
  ctx.__area = { left: 100, top: 0, right: 100, bottom: 800 };
  assert.equal(api.resizeColumn(1, 1, 100, false), false);
  assert.ok(Math.abs(root.children[0].width - 0.5) < 1e-12);

  // Undefined column width defaults to COLUMN_WIDTHS[1] = 1/2.
  ctx.__area = { left: 0, top: 0, right: 1000, bottom: 800 };
  delete root.children[0].width;
  assert.equal(api.resizeColumn(1, 1, 100, false), true);
  assert.ok(Math.abs(root.children[0].width - 0.6) < 1e-12);
});

test('resizeByDelta floating min and max bounds and non-finite guards', () => {
  const env = makeEnv();
  const { api, relayouts, addFloat } = env;

  const rec = addFloat(1, { x: 100, y: 100, width: 300, height: 200 });
  api.resizeByDelta(1, 50, 30, 'bottom-right');
  assert.deepEqual(plain(rec), { workspace: 1, x: 100, y: 100, width: 350, height: 230 });
  assert.equal(relayouts.gesture, 1);

  // Shrinks clamp to default minWidth 80 / minHeight 60 (position pinned on east/south).
  api.resizeByDelta(1, -900, -900, 'bottom-right');
  assert.equal(rec.width, 80);
  assert.equal(rec.height, 60);
  assert.equal(rec.x, 100);
  assert.equal(rec.y, 100);

  // Inline style min bounds win over defaults.
  const view = env.ctx.views.get(1);
  view.el.style.minWidth = '120px';
  view.el.style.minHeight = '100px';
  api.resizeByDelta(1, -100, -100, 'bottom-right');
  assert.equal(rec.width, 120);
  assert.equal(rec.height, 100);

  // Positive finite max bounds cap growth.
  rec.width = 300; rec.height = 200;
  view.maxWidth = 350;
  view.maxHeight = 260;
  api.resizeByDelta(1, 500, 500, 'bottom-right');
  assert.equal(rec.width, 350);
  assert.equal(rec.height, 260);

  // Non-positive or non-finite max bounds mean "no maximum".
  view.maxWidth = 0; view.maxHeight = NaN;
  api.resizeByDelta(1, 2000, 2000, 'bottom-right');
  assert.equal(rec.width, 2350);
  assert.equal(rec.height, 2260);

  // A max smaller than min still honours min.
  view.maxWidth = 40; view.maxHeight = 30; // max clamped up to min 120/100
  rec.width = 130; rec.height = 110;
  api.resizeByDelta(1, -500, -500, 'bottom-right');
  assert.equal(rec.width, 120);
  assert.equal(rec.height, 100);

  // Axis filtering by edge: 'left' is horizontal only (dy forced to 0). West
  // edge growth needs negative dx (moving the left edge left).
  view.maxWidth = undefined; view.maxHeight = undefined;
  const hBefore = rec.height;
  api.resizeByDelta(1, -25, 999, 'left');
  assert.equal(rec.height, hBefore);
  assert.equal(rec.width, 145);

  // Non-finite dx/dy are rejected wholesale with no gesture relayout.
  const gBefore = relayouts.gesture;
  const snap = JSON.stringify(rec);
  api.resizeByDelta(1, NaN, 10, 'right');
  api.resizeByDelta(1, 10, Infinity, 'top');
  assert.equal(JSON.stringify(rec), snap);
  assert.equal(relayouts.gesture, gBefore);
});

test('resizeByDelta floating west/north anchor compensation and clamps pin far edge', () => {
  const env = makeEnv();
  const { api, addFloat } = env;

  const rec = addFloat(1, { x: 200, y: 150, width: 300, height: 200 });
  // West/north shrink (positive dx moves left edge right; positive dy moves top
  // edge down): width/height shrink 40/30 while east/bottom edges stay pinned.
  api.resizeByDelta(1, 40, 30, 'top-left');
  assert.equal(rec.width, 260);
  assert.equal(rec.height, 170);
  assert.equal(rec.x, 240); // 200 + (300 - 260)
  assert.equal(rec.y, 180); // 150 + (200 - 170)
  assert.equal(rec.x + rec.width, 500); // right edge unmoved (200 + 300)
  assert.equal(rec.y + rec.height, 350); // bottom edge unmoved (150 + 200)

  // West edge pulled outward (negative dx, leftward) grows leftwards without
  // moving y.
  api.resizeByDelta(1, -50, 0, 'left');
  assert.equal(rec.x, 190); // 240 + (260 - 310)
  assert.equal(rec.width, 310);
  assert.equal(rec.x + rec.width, 500);
  assert.equal(rec.y, 180);
  assert.equal(rec.height, 170);

  // West edge clamped at min stops moving rather than dragging the window across
  // the screen: right edge stays fixed.
  const rec2 = addFloat(2, { x: 100, y: 100, width: 90, height: 100 });
  api.resizeByDelta(2, 50, 0, 'left'); // shrink by 50 -> clamped to minWidth 80
  assert.equal(rec2.width, 80);
  assert.equal(rec2.x, 110); // 100 + (90 - 80)
  assert.equal(rec2.x + rec2.width, 190); // 100 + 90

  // North edge clamped at max also keeps far (bottom) edge fixed.
  const view2 = env.ctx.views.get(2);
  view2.maxHeight = 120;
  api.resizeByDelta(2, 0, -500, 'top'); // grow by 500 -> capped at 120
  assert.equal(rec2.height, 120);
  assert.equal(rec2.y, 80); // 100 + (100 - 120)
  assert.equal(rec2.y + rec2.height, 200); // 100 + 100
});

test('resizeByDelta keepAspectRatio locks ratio and keeps min/max bounds in width space', () => {
  const env = makeEnv();
  const { api, addFloat } = env;

  const rec = addFloat(1, { x: 100, y: 100, width: 400, height: 200 },
    { keepAspectRatio: true });

  // Width-driven change drives height from the 2:1 ratio.
  api.resizeByDelta(1, 100, 0, 'right');
  assert.equal(rec.width, 500);
  assert.equal(rec.height, 250);

  // Height-driven change ('top' zeroes dx even when a large dx is passed).
  api.resizeByDelta(1, 9999, -100, 'top'); // top pulled up 100 -> height 250+100=350
  assert.equal(rec.height, 350);
  assert.equal(rec.width, 700); // 2:1 preserved
  assert.equal(rec.y, 0); // 100 + (250 - 350)
  assert.equal(rec.y + rec.height, 350); // bottom edge unchanged (100 + 250)
});

test('resizeByDelta keepAspectRatio north anchor and min/max clamp interplay', () => {
  const env = makeEnv();
  const { api, addFloat } = env;

  // Re-check exact north anchor from a clean rectangle.
  const r1 = addFloat(11, { x: 100, y: 100, width: 400, height: 200 },
    { keepAspectRatio: true });
  api.resizeByDelta(11, 0, -100, 'top'); // height -> 300, width -> 600
  assert.equal(r1.width, 600);
  assert.equal(r1.height, 300);
  assert.equal(r1.y, 0); // 100 + (200 - 300)
  assert.equal(r1.y + r1.height, 300); // bottom edge unchanged (100 + 200)

  // Min bounds applied together in width-space so ratio survives the clamp:
  // 100x50 (ratio 2), minWidth 80 / minHeight 60 -> lo = max(80, 120) = 120.
  const r2 = addFloat(12, { x: 200, y: 50, width: 100, height: 50 },
    { keepAspectRatio: true });
  api.resizeByDelta(12, 50, 0, 'left'); // west shrink toward 50 -> clamped to 120x60
  assert.equal(r2.width, 120);
  assert.equal(r2.height, 60);
  assert.equal(r2.x, 180); // 200 + (100 - 120)
  assert.equal(r2.x + r2.width, 300); // right edge pinned

  // Max bounds in width-space: min(maxWidth, maxHeight * ratio) = min(500, 400) = 400.
  const r3 = addFloat(13, { x: 0, y: 0, width: 200, height: 100 },
    { keepAspectRatio: true, maxWidth: 500, maxHeight: 200 });
  api.resizeByDelta(13, 1000, 0, 'right');
  assert.equal(r3.width, 400);
  assert.equal(r3.height, 200);
});

test('resizeByDelta ignores fullscreen and maximized windows (floating and strip)', () => {
  const env = makeEnv();
  const { api, ctx, root, relayouts, addFloat, setColumns } = env;

  const rec = addFloat(1, { x: 100, y: 100, width: 300, height: 200 });
  setColumns([leafNode(2, { width: 0.5 })]);

  // Fullscreen floating view: untouched, no relayout.
  ctx.fullscreens.set(1, 1);
  api.resizeByDelta(1, 100, 100, 'bottom-right');
  assert.equal(rec.width, 300);
  assert.equal(rec.height, 200);
  assert.equal(rec.x, 100);
  assert.equal(relayouts.gesture, 0);

  // Maximized floating view: untouched.
  ctx.fullscreens.delete(1);
  ctx.maximized.set(1, 1);
  api.resizeByDelta(1, -50, -50, 'top-left');
  assert.equal(rec.width, 300);
  assert.equal(rec.height, 200);
  assert.equal(relayouts.gesture, 0);
  ctx.maximized.delete(1);

  // Sanitize: guard gone -> same resize applies again.
  api.resizeByDelta(1, 50, 20, 'bottom-right');
  assert.equal(rec.width, 350);
  assert.equal(rec.height, 220);
  assert.equal(relayouts.gesture, 1);

  // Strip column maximized/fullscreen guard also short-circuits resizeColumn.
  ctx.maximized.set(1, 2);
  api.resizeByDelta(2, 200, 0, 'right');
  assert.equal(root.children[0].width, 0.5);
  ctx.maximized.delete(1);

  // Ordinary scrolling strip column resizes through resizeColumn on dx only.
  api.resizeByDelta(2, 100, 0, 'right'); // extent 1000 -> +0.1
  assert.ok(Math.abs(root.children[0].width - 0.6) < 1e-12);
  assert.equal(relayouts.gesture, 2);

  // dy-only on a strip window in slimmed resize does not trigger gestureRelayout.
  api.resizeByDelta(2, 0, 50, 'bottom');
  assert.equal(relayouts.gesture, 2);
});
