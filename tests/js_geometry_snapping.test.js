/* SPDX-License-Identifier: MIT
 *
 * Standalone Node unit tests for pure measurement/snapping helpers in
 * data/shell/geometry.js (no browser or compositor).
 *
 * Runs the real geometry.js inside a node:vm context with minimal DOM stubs and
 * exact copies of state.js's snapI32/edgeSnapRect (the shell's integer-edge
 * primitives).
 *
 *   node tests/js_geometry_snapping.test.js
 *   node --test tests/js_geometry_snapping.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const GEOMETRY_PATH = path.join(__dirname, '..', 'data', 'shell', 'geometry.js');
const GEOMETRY_SOURCE = fs.readFileSync(GEOMETRY_PATH, 'utf8');

const EXPORT_SNIPPET = `
;globalThis.__api = {
  measureOf, beginMeasurePass, endMeasurePass,
  snapHoleAxis, intersectClipRect, liftedFrameRect,
  sameReportedGeometry, retractVisibleOnce,
};
`;

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// Exact copies from data/shell/state.js.
function snapI32(value) {
  if (!Number.isFinite(value)) return null;
  const clamped = Math.max(-2147483648, Math.min(2147483647, Math.round(value)));
  return clamped === 0 ? 0 : clamped;
}

function edgeSnapRect(left, top, width, height) {
  if (!Number.isFinite(left) || !Number.isFinite(top)
      || !Number.isFinite(width) || !Number.isFinite(height)) {
    return null;
  }
  if (Math.round(left) < -2147483648 || Math.round(left) > 2147483647
      || Math.round(top) < -2147483648 || Math.round(top) > 2147483647) {
    return null;
  }
  const x = snapI32(left);
  const y = snapI32(top);
  const right = snapI32(left + width);
  const bottom = snapI32(top + height);
  if (x === null || y === null || right === null || bottom === null) return null;
  const w = snapI32(right - x);
  const h = snapI32(bottom - y);
  if (w === null || h === null) return null;
  return { x, y, width: w, height: h };
}

function makeEnv() {
  const sent = [];
  const debug = [];
  const sandbox = {
    console,
    snapI32,
    edgeSnapRect,
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    registerBuiltinLayout: () => {},
    document: {
      createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} } }),
      documentElement: { style: {} },
      getAnimations: () => [],
    },
    window: { addEventListener() {}, removeEventListener() {} },
    views: new Map(),
    outputs: new Map(),
    workspaces: new Map(),
    renderedIds: new Set(),
    overviewActive: false,
    send: (msg) => { sent.push(plain(msg)); },
    vpdbg: (tag, info) => { debug.push({ tag, info: plain(info) }); },
  };
  vm.createContext(sandbox);
  vm.runInContext(GEOMETRY_SOURCE + EXPORT_SNIPPET, sandbox, {
    filename: GEOMETRY_PATH,
  });
  return { ctx: sandbox, api: sandbox.__api, sent, debug };
}

test('snapHoleAxis preserves exact integer extents across fractional translations', () => {
  const { api } = makeEnv();

  // A 1260px strip column translating to left=17.34 must keep width 1260
  // (ceil/floor inward rounding would shave it to 18..1277 = 1259px).
  const r1 = api.snapHoleAxis(17.34, 1260, 1, null, null, false);
  assert.deepEqual(plain(r1), { start: 17, end: 1277 });
  assert.equal(r1.end - r1.start, 1260);

  // Rounding origin up also preserves width exactly, even mid-flight.
  const r2 = api.snapHoleAxis(17.8, 1260, 1, 1259, 1260, true);
  assert.deepEqual(plain(r2), { start: 18, end: 1278 });
  assert.equal(r2.end - r2.start, 1260);

  // Within SUBPIXEL_EPS (1e-3) still counts as integer extent.
  const r3 = api.snapHoleAxis(50.49, 400.0005, 1, null, null, false);
  assert.equal(r3.end - r3.start, 400);
});

test('snapHoleAxis keeps settled size for in-flight fractional extents', () => {
  const { api } = makeEnv();

  // Fractional extent 500.4 at origin 100.2, size unchanged (unscaled 500.4
  // matches prevMeasured 500.4 within 0.01), animation in flight:
  // uses prevSize (500) with rounded origin (100) -> width stays 500.
  const inflight = api.snapHoleAxis(100.2, 500.4, 1, 500, 500.4, true);
  assert.deepEqual(plain(inflight), { start: 100, end: 600 });
  assert.equal(inflight.end - inflight.start, 500);

  // Same geometry when static instead rounds inward -> 101..600 = 499px.
  const settled = api.snapHoleAxis(100.2, 500.4, 1, 500, 500.4, false);
  assert.deepEqual(plain(settled), { start: 101, end: 600 });

  // Scale > 1: prevSize is unscaled client size, converted via prevSize * scale.
  const scaled = api.snapHoleAxis(200.3, 1000.8, 2, 500, 500.4, true);
  assert.deepEqual(plain(scaled), { start: 200, end: 1200 });
  assert.equal(scaled.end - scaled.start, 1000);

  // If the unscaled size genuinely changed (> 0.01), in-flight reuse is skipped.
  const resized = api.snapHoleAxis(100.2, 500.4, 1, 500, 490, true);
  assert.deepEqual(plain(resized), { start: 101, end: 600 });

  // Missing previous measurements fall back to inward rounding too.
  assert.deepEqual(plain(api.snapHoleAxis(100.2, 500.4, 1, null, 500.4, true)),
    { start: 101, end: 600 });
  assert.deepEqual(plain(api.snapHoleAxis(100.2, 500.4, 1, 500, null, true)),
    { start: 101, end: 600 });
});

test('snapHoleAxis static fractional extents round inward and handle non-finite origins', () => {
  const { api } = makeEnv();

  // 100.4 .. 901.3 -> ceil/floor inward to 101 .. 901 (never overdraws border).
  const r = api.snapHoleAxis(100.4, 800.9, 1, null, null, false);
  assert.deepEqual(plain(r), { start: 101, end: 901 });
  assert.ok(r.start >= 100.4 && r.end <= 100.4 + 800.9);

  // NaN / Infinity origins snapI32 to null so callers retract the view.
  assert.deepEqual(plain(api.snapHoleAxis(NaN, 100, 1, null, null, false)),
    { start: null, end: null });
  assert.deepEqual(plain(api.snapHoleAxis(Infinity, 100, 1, null, null, false)),
    { start: null, end: null });
});

test('intersectClipRect converts screen clip into scaled window coordinates', () => {
  const { api } = makeEnv();

  // Scale 0.5: 150 screen px of clip corresponds to 300 client px.
  const c1 = api.intersectClipRect(
    { left: 0, top: 0, right: 200, bottom: 100 },
    { x: 0, y: 0, width: 400, height: 200 },
    0.5,
    { left: -50, top: -20, right: 150.7, bottom: 80.3 });
  assert.deepEqual(plain(c1), { x: 0, y: 0, width: 300, height: 160 });

  // Non-zero box origin and fractional screen offsets (area inward ceil/floor).
  const c2 = api.intersectClipRect(
    { left: 100.4, top: 50.6, right: 300.4, bottom: 150.6 },
    { x: 200, y: 40, width: 400, height: 200 },
    2,
    { left: 120.2, top: 60.4, right: 280.6, bottom: 140.8 });
  assert.deepEqual(plain(c2), { x: 210, y: 45, width: 80, height: 40 });

  // Area larger than the window clamps to the window (never hands back overhang).
  const c3 = api.intersectClipRect(
    { left: 0, top: 0, right: 100, bottom: 50 },
    { x: 10, y: 20, width: 100, height: 50 },
    1,
    { left: -500, top: -500, right: 500, bottom: 500 });
  assert.deepEqual(plain(c3), { x: 10, y: 20, width: 100, height: 50 });
});

test('intersectClipRect handles disjoint areas and invalid inputs', () => {
  const { api } = makeEnv();
  const inset = { left: 0, top: 0, right: 200, bottom: 100 };
  const box = { x: 0, y: 0, width: 400, height: 200 };

  // Completely outside inset: width/height clamp to >= 0, never negative.
  const empty = api.intersectClipRect(inset, box, 1,
    { left: 500, top: 500, right: 600, bottom: 600 });
  assert.equal(empty.width, 0);
  assert.equal(empty.height, 0);

  assert.equal(api.intersectClipRect(inset, box, 1, null), null);
  assert.equal(api.intersectClipRect(inset, box, 1,
    { left: 0, top: 0, right: NaN, bottom: 50 }), null);
  for (const scale of [0, -1, NaN, Infinity]) {
    assert.equal(api.intersectClipRect(inset, box, scale,
      { left: 0, top: 0, right: 100, bottom: 100 }), null);
  }
});

test('liftedFrameRect snaps frame edges and clips to output area', () => {
  const { api } = makeEnv();

  const view = {
    el: { getBoundingClientRect: () => ({ left: -20, top: -10, width: 300, height: 200 }) },
  };

  // Clipped on all four sides against the output area (monitor boundary).
  const clipped = api.liftedFrameRect(view, { left: 0, top: 0, right: 250, bottom: 180 });
  assert.deepEqual(plain(clipped), { x: 0, y: 0, width: 250, height: 180 });

  // Unbounded (area null) reports the snapped frame itself.
  const unbounded = api.liftedFrameRect(view, null);
  assert.deepEqual(plain(unbounded), { x: -20, y: -10, width: 300, height: 200 });

  // Output area that does not overlap the frame returns null (not a negative rect).
  assert.equal(api.liftedFrameRect(view,
    { left: 500, top: 500, right: 600, bottom: 600 }), null);

  // Non-finite / missing element returns null.
  assert.equal(api.liftedFrameRect({ el: null }, null), null);
  assert.equal(api.liftedFrameRect({
    el: { getBoundingClientRect: () => ({ left: 0, top: 0, width: NaN, height: 50 }) },
  }, null), null);

  // Fractional frame rect snaps to integer edges before clipping.
  const frac = api.liftedFrameRect({
    el: { getBoundingClientRect: () => ({ left: 10.4, top: 10.6, width: 50.2, height: 40.1 }) },
  }, null);
  assert.deepEqual(plain(frac), { x: 10, y: 11, width: 51, height: 40 });
});

test('sameReportedGeometry dedups only when every reported field matches', () => {
  const { api } = makeEnv();
  const view = {
    box: { x: 10, y: 20, width: 300, height: 200, scale: 1 },
    clip: { x: 10, y: 20, width: 280, height: 190 },
    frame: null,
    reportedFloating: false,
    reportedSquare: false,
  };
  const baseArgs = () => [
    { x: 10, y: 20, width: 300, height: 200 }, // box
    1,                                          // scale
    { x: 10, y: 20, width: 280, height: 190 }, // clip (fresh object, equal value)
    null,                                       // frame
    false,                                      // floating
    false,                                      // square
  ];

  assert.equal(api.sameReportedGeometry(view, ...baseArgs()), true);

  // Each individual field change defeats dedup.
  const tweaks = [
    (a) => { a[0].x = 11; },
    (a) => { a[0].y = 21; },
    (a) => { a[0].width = 301; },
    (a) => { a[0].height = 201; },
    (a) => { a[1] = 2; },                        // scale changed even with same box
    (a) => { a[2].width = 250; },                // clip changed
    (a) => { a[2] = null; },                     // clip removed
    (a) => { a[3] = { x: 1, y: 1, width: 10, height: 10 }; }, // frame added
    (a) => { a[4] = true; },                     // floating changed
    (a) => { a[5] = true; },                     // square changed
  ];
  for (const tweak of tweaks) {
    const args = baseArgs();
    tweak(args);
    assert.equal(api.sameReportedGeometry(view, ...args), false);
  }

  // Frame equality by value when both are non-null.
  view.frame = { x: 5, y: 6, width: 310, height: 210 };
  const withFrame = baseArgs();
  withFrame[3] = { x: 5, y: 6, width: 310, height: 210 };
  assert.equal(api.sameReportedGeometry(view, ...withFrame), true);
  withFrame[3].x = 6;
  assert.equal(api.sameReportedGeometry(view, ...withFrame), false);

  // Never reported before (box null) -> always false.
  view.box = null;
  assert.equal(api.sameReportedGeometry(view, ...baseArgs()), false);
});

test('retractVisibleOnce sends one visible:false on edge and clears box and measuredSize', () => {
  const { api, sent, debug } = makeEnv();

  const view = {
    box: { x: 0, y: 0, width: 100, height: 100, scale: 1 },
    measuredSize: { width: 100, height: 100 },
  };

  assert.equal(api.retractVisibleOnce(7, view, 'zero-rect'), false);
  assert.equal(view.box, null);
  assert.equal(view.measuredSize, null);
  assert.deepEqual(sent, [{ type: 'view.visible', id: 7, visible: false }]);
  assert.equal(debug.length, 1);
  assert.equal(debug[0].info.why, 'zero-rect');

  // Subsequent frames while still invisible do NOT re-send the retraction.
  assert.equal(api.retractVisibleOnce(7, view, 'zero-rect'), false);
  assert.equal(api.retractVisibleOnce(7, view, 'hidden'), false);
  assert.equal(sent.length, 1);
  assert.equal(debug.length, 1);

  // Already invisible (box null) with measuredSize set: no IPC edge emitted.
  const view2 = { box: null, measuredSize: { width: 50, height: 40 } };
  assert.equal(api.retractVisibleOnce(8, view2, 'off-screen'), false);
  assert.equal(sent.length, 1);
});

test('beginMeasurePass/endMeasurePass cache getBoundingClientRect per pass', () => {
  const { api } = makeEnv();

  let readsA = 0, readsB = 0;
  const elA = {
    getBoundingClientRect() {
      readsA += 1;
      return { left: readsA * 10, top: 0, width: 100, height: 50 };
    },
  };
  const elB = {
    getBoundingClientRect() {
      readsB += 1;
      return { left: 5, top: readsB * 7, width: 80, height: 40 };
    },
  };

  // Outside a pass every measureOf call reads the DOM live.
  api.measureOf(elA);
  api.measureOf(elA);
  assert.equal(readsA, 2);

  // Inside a pass: repeated and interleaved reads hit the cache once per element.
  api.beginMeasurePass();
  const r1 = api.measureOf(elA);
  const r2 = api.measureOf(elB);
  const r3 = api.measureOf(elA);
  assert.equal(readsA, 3); // exactly one more DOM read for elA
  assert.equal(readsB, 1);
  assert.equal(r1, r3); // exact same cached rect object
  assert.notEqual(r1, r2);

  // Starting a fresh pass resets the cache.
  api.beginMeasurePass();
  api.measureOf(elA);
  assert.equal(readsA, 4);
  api.measureOf(elA);
  assert.equal(readsA, 4);
  api.endMeasurePass();

  // After endMeasurePass, measureOf reads live again.
  api.measureOf(elA);
  assert.equal(readsA, 5);
});
