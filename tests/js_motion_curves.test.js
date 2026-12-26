/* SPDX-License-Identifier: MIT
 *
 * Standalone Node unit tests for the pure motion math in data/shell/motion.js:
 * bezierOf, springOf, resolveMotionLeaf, easeValue, springAdvance,
 * leafDurationMs and runMotion's MOTION_FRAME_CAP cutoff.
 *
 * Evaluates the real motion.js in a node:vm context with a tiny gsap object stub
 * (so motionReady is true), a controllable reducedMotion() stub, and a manual
 * requestAnimationFrame queue driven synchronously by the test.
 *
 *   node tests/js_motion_curves.test.js
 *   node --test tests/js_motion_curves.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MOTION_PATH = path.join(__dirname, '..', 'data', 'shell', 'motion.js');
const MOTION_SOURCE = fs.readFileSync(MOTION_PATH, 'utf8');

const EXPORT_SNIPPET = `
;globalThis.__api = {
  bezierOf, springOf, resolveMotionLeaf, easeValue, springAdvance,
  leafDurationMs, runMotion, motionLeaf, leafCurve, motionSeconds,
  MOTION_FRAME_CAP,
};
`;

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function makeEnv() {
  const queue = [];
  const debug = [];
  const sandbox = {
    console,
    gsap: { config() {} }, // motionReady = true so hand-driven tweens can run
    __reducedMotion: false,
    reducedMotion: () => sandbox.__reducedMotion,
    document: {
      documentElement: {
        style: { setProperty() {}, removeProperty() {} },
        classList: { add() {}, remove() {} },
      },
    },
    vpdbg: (tag, info) => { debug.push({ tag, info: plain(info) }); },
    requestAnimationFrame: (cb) => {
      queue.push(cb);
      return queue.length;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(MOTION_SOURCE + EXPORT_SNIPPET, sandbox, {
    filename: MOTION_PATH,
  });
  return { ctx: sandbox, api: sandbox.__api, queue, debug };
}

test('bezierOf formats 4-tuples and rejects bad shapes and x1/x2 outside [0,1]', () => {
  const { api } = makeEnv();

  assert.equal(api.bezierOf([0.2, 0.8, 0.2, 1]), 'cubic-bezier(0.2, 0.8, 0.2, 1)');
  assert.equal(api.bezierOf([0, 0, 1, 1]), 'cubic-bezier(0, 0, 1, 1)');
  // 4-decimal rounding via toFixed(4) then Number() strips trailing zeros.
  assert.equal(api.bezierOf([0.123456, 0.5, 0.333333, 1]),
    'cubic-bezier(0.1235, 0.5, 0.3333, 1)');

  // y1/y2 are allowed outside [0,1] (overshoot curves); only x1 and x2 are clamped.
  assert.equal(api.bezierOf([0, -0.5, 1, 1.5]), 'cubic-bezier(0, -0.5, 1, 1.5)');
  assert.equal(api.bezierOf([1, 0, 0, 1]), 'cubic-bezier(1, 0, 0, 1)');

  // Out-of-range x1 or x2 rejected.
  assert.equal(api.bezierOf([-0.0001, 0, 0.5, 1]), null);
  assert.equal(api.bezierOf([1.0001, 0, 0.5, 1]), null);
  assert.equal(api.bezierOf([0, 0, -0.2, 1]), null);
  assert.equal(api.bezierOf([0, 0, 1.2, 1]), null);

  // Wrong length, non-array, non-finite, and non-number entries rejected.
  assert.equal(api.bezierOf([0, 0, 1]), null);
  assert.equal(api.bezierOf([0, 0, 0.5, 1, 1]), null);
  assert.equal(api.bezierOf(null), null);
  assert.equal(api.bezierOf('linear'), null);
  assert.equal(api.bezierOf([0, 0, NaN, 1]), null);
  assert.equal(api.bezierOf([0, 0, Infinity, 1]), null);
  assert.equal(api.bezierOf(['0.2', 0.8, 0.2, 1]), null);
});

test('springOf fills physics defaults and rejects invalid parameters', () => {
  const { api } = makeEnv();

  assert.deepEqual(plain(api.springOf({})), { mass: 1, stiffness: 400, damping: 40 });
  assert.deepEqual(plain(api.springOf({ stiffness: 200 })),
    { mass: 1, stiffness: 200, damping: 40 });
  // damping 0 is valid (undamped); non-finite fields default individually.
  assert.deepEqual(plain(api.springOf({ damping: 0, mass: NaN, stiffness: Infinity })),
    { mass: 1, stiffness: 400, damping: 0 });
  assert.deepEqual(plain(api.springOf({ mass: 2, stiffness: 100, damping: 5 })),
    { mass: 2, stiffness: 100, damping: 5 });

  for (const bad of [null, undefined, 42, 'spring', { mass: 0 }, { mass: -1 },
    { stiffness: 0 }, { stiffness: -10 }, { damping: -0.1 }]) {
    assert.equal(api.springOf(bad), null);
  }
});

test('resolveMotionLeaf inherits from umbrella and root with correct precedence', () => {
  const { api } = makeEnv();

  const root = {
    duration: 180, ease: 'ease-out',
    bezier: 'cubic-bezier(0.2, 0.8, 0.2, 1)', spring: null,
  };

  // No umbrella -> root values, and style never falls back to root/umbrella.
  const base = plain(api.resolveMotionLeaf('layers', {}, null, root));
  assert.deepEqual(base, {
    name: 'layers', style: null, duration: 180, ease: 'ease-out',
    bezier: 'cubic-bezier(0.2, 0.8, 0.2, 1)', spring: null, enabled: null,
  });

  const umbrella = {
    duration: 250, ease: 'ease-in', bezier: [0.1, 0.2, 0.3, 0.4],
    spring: { mass: 2, stiffness: 300, damping: 20 },
    enabled: false, style: 'slide',
  };

  // Inherits pace, ease, bezier (array formatted by bezierOf), spring, enabled —
  // but NOT style from the windows umbrella.
  const inherited = plain(api.resolveMotionLeaf('windows_in', {}, umbrella, root));
  assert.deepEqual(inherited, {
    name: 'windows_in', style: null, duration: 250, ease: 'ease-in',
    bezier: 'cubic-bezier(0.1, 0.2, 0.3, 0.4)',
    spring: { mass: 2, stiffness: 300, damping: 20 }, enabled: false,
  });

  // Leaf's own explicit values win; duration 0 is finite and kept.
  const own = plain(api.resolveMotionLeaf('windows_move', {
    duration: 0, ease: '  linear  ', bezier: [0.5, 0, 0.5, 1],
    spring: { damping: 10 }, enabled: true, style: ' popin ',
  }, umbrella, root));
  assert.deepEqual(own, {
    name: 'windows_move', style: 'popin', duration: 0, ease: 'linear',
    bezier: 'cubic-bezier(0.5, 0, 0.5, 1)',
    spring: { mass: 1, stiffness: 400, damping: 10 }, enabled: true,
  });

  // Invalid leaf values (including invalid bezier x1 and invalid spring) fall
  // through to umbrella values rather than clobbering them.
  const fallback = plain(api.resolveMotionLeaf('windows_out', {
    duration: 'fast', ease: '   ', bezier: [2, 0, 0.5, 1],
    spring: { mass: -1 }, enabled: 'yes',
  }, umbrella, root));
  assert.equal(fallback.duration, 250);
  assert.equal(fallback.ease, 'ease-in');
  assert.equal(fallback.bezier, 'cubic-bezier(0.1, 0.2, 0.3, 0.4)');
  assert.deepEqual(fallback.spring, { mass: 2, stiffness: 300, damping: 20 });
  assert.equal(fallback.enabled, false);
  assert.equal(fallback.style, null);

  // Null raw with null umbrella and explicit-null root yields null fields.
  const bare = plain(api.resolveMotionLeaf('border', null, null,
    { duration: null, ease: null, bezier: null }));
  assert.deepEqual(bare, {
    name: 'border', style: null, duration: null, ease: null,
    bezier: null, spring: null, enabled: null,
  });
});

test('easeValue endpoints, keywords, custom curves, and invalid curve fallback', () => {
  const { api } = makeEnv();

  const curves = ['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out',
    'cubic-bezier(0.2, 0.8, 0.2, 1)', 'unknown-curve', undefined];
  for (const c of curves) {
    assert.equal(api.easeValue(c, 0), 0);
    assert.equal(api.easeValue(c, -0.25), 0);
    assert.equal(api.easeValue(c, 1), 1);
    assert.equal(api.easeValue(c, 4), 1);
  }

  // Linear is exact within solver precision.
  for (const t of [0.1, 0.25, 0.5, 0.75, 0.9]) {
    assert.ok(Math.abs(api.easeValue('linear', t) - t) < 1e-5);
    assert.ok(Math.abs(api.easeValue('cubic-bezier(0, 0, 1, 1)', t) - t) < 1e-5);
    assert.ok(Math.abs(api.easeValue('  linear  ', t) - t) < 1e-5);
  }

  // Curve shape expectations at the midpoint.
  assert.ok(api.easeValue('ease-in', 0.5) < 0.45);
  assert.ok(api.easeValue('ease-out', 0.5) > 0.55);
  assert.ok(Math.abs(api.easeValue('ease-in-out', 0.5) - 0.5) < 1e-3);

  // Monotone non-decreasing for all keywords.
  for (const kw of ['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out']) {
    let prev = 0;
    for (let i = 1; i <= 20; i++) {
      const v = api.easeValue(kw, i / 20);
      assert.ok(v >= prev - 1e-6);
      prev = v;
    }
  }

  // Malformed or unrecognized curves fall back to the default 'ease' curve.
  for (const bad of ['not-a-curve', 'cubic-bezier(0.1, 0.2)',
    'cubic-bezier(a, b, c, d)', 123, null]) {
    assert.ok(Math.abs(api.easeValue(bad, 0.3) - api.easeValue('ease', 0.3)) < 1e-9);
  }
});

test('springAdvance converges for underdamped, critical and overdamped regimes', () => {
  const { api } = makeEnv();

  // dt <= 0 is a no-op returning the same state object.
  const noopState = { value: 0.4, velocity: 2 };
  assert.equal(api.springAdvance(noopState, { mass: 1, stiffness: 100, damping: 10 }, 0), noopState);
  assert.deepEqual(plain(noopState), { value: 0.4, velocity: 2 });
  assert.deepEqual(plain(api.springAdvance(noopState, { mass: 1, stiffness: 100, damping: 10 }, -0.5)),
    { value: 0.4, velocity: 2 });

  // Underdamped: damping/(2m) < sqrt(k/m) -> overshoots 1 then settles.
  const underSpring = { mass: 1, stiffness: 400, damping: 10 };
  const under = { value: 0, velocity: 0 };
  let underMax = -Infinity;
  for (let i = 0; i < 300; i++) {
    api.springAdvance(under, underSpring, 1 / 60);
    if (i < 60) underMax = Math.max(underMax, under.value);
  }
  assert.ok(underMax > 1.2, `expected overshoot, got max ${underMax}`);
  assert.ok(Math.abs(under.value - 1) < 1e-4);
  assert.ok(Math.abs(under.velocity) < 1e-5);

  // Closed-form integration is step-partition independent.
  const oneStep = { value: 0.2, velocity: 1 };
  const tenSteps = { value: 0.2, velocity: 1 };
  api.springAdvance(oneStep, underSpring, 0.1);
  for (let i = 0; i < 10; i++) api.springAdvance(tenSteps, underSpring, 0.01);
  assert.ok(Math.abs(oneStep.value - tenSteps.value) < 1e-9);
  assert.ok(Math.abs(oneStep.velocity - tenSteps.velocity) < 1e-9);

  // Critically damped: gamma == omega0 (damping 40 for m=1, k=400) -> approaches
  // 1 from below from rest with no overshoot.
  const critSpring = { mass: 1, stiffness: 400, damping: 40 };
  const crit = { value: 0, velocity: 0 };
  let prev = 0;
  for (let i = 0; i < 300; i++) {
    api.springAdvance(crit, critSpring, 1 / 60);
    assert.ok(crit.value <= 1 + 1e-12);
    assert.ok(crit.value >= prev - 1e-12);
    prev = crit.value;
  }
  assert.ok(Math.abs(crit.value - 1) < 1e-6);
  assert.ok(Math.abs(crit.velocity) < 1e-8);

  // Overdamped: gamma > omega0 (damping 50, m=1, k=100) -> monotonic rise, no
  // overshoot, converges to 1 (slightly slower tail than critical).
  const overSpring = { mass: 1, stiffness: 100, damping: 50 };
  const over = { value: 0, velocity: 0 };
  prev = 0;
  for (let i = 0; i < 300; i++) {
    api.springAdvance(over, overSpring, 1 / 60);
    assert.ok(over.value < 1);
    assert.ok(over.value >= prev - 1e-12);
    prev = over.value;
  }
  assert.ok(Math.abs(over.value - 1) < 1e-3);
  for (let i = 0; i < 300; i++) api.springAdvance(over, overSpring, 1 / 60);
  assert.ok(Math.abs(over.value - 1) < 1e-6);
  assert.ok(Math.abs(over.velocity) < 1e-6);
});

test('leafDurationMs honours configured leaf duration and zeroes under reduced motion', () => {
  const env = makeEnv();
  const { api, ctx } = env;

  assert.equal(api.leafDurationMs({ duration: 200 }), 200);
  assert.equal(api.leafDurationMs({ duration: -50 }), 0);
  assert.equal(api.leafDurationMs({ duration: 200, enabled: false }), 0);
  // Non-finite/non-number duration falls back to stylesheet --anim (default 0.18s).
  assert.equal(api.leafDurationMs({ duration: NaN }), 180);
  assert.equal(api.leafDurationMs(null), 180);

  // Stylesheet duration parsing: ms vs s via getComputedStyle (fresh env so the
  // motionSeconds cache is clean).
  const styled = makeEnv();
  styled.ctx.getComputedStyle = () => ({
    getPropertyValue: (p) => (p === '--anim' ? '250ms' : p === '--anim-slow' ? '0.4s' : ''),
  });
  assert.equal(styled.api.leafDurationMs({}, '--anim'), 250);
  assert.equal(styled.api.leafDurationMs({}, '--anim-slow'), 400);

  // Reduced motion zeroes configured duration and springs alike, live (not cached).
  ctx.__reducedMotion = true;
  assert.equal(api.leafDurationMs({ duration: 200 }), 0);
  assert.equal(api.leafDurationMs({ duration: 200, spring: { mass: 1, stiffness: 400, damping: 40 } }), 0);
  assert.equal(api.leafDurationMs({}, '--anim'), 0);

  // Toggling the setting back off restores the configured pace.
  ctx.__reducedMotion = false;
  assert.equal(api.leafDurationMs({ duration: 200 }), 200);
});

test('runMotion samples exactly sample(1) on natural finish and on MOTION_FRAME_CAP cutoff', () => {
  const { api, queue, debug } = makeEnv();

  function drain(maxSteps = 5000) {
    let count = 0;
    while (queue.length > 0) {
      if (count >= maxSteps) throw new Error('rAF loop never terminated');
      const cb = queue.shift();
      cb(count * 10); // advance clock 10ms per frame (240 * 10ms = 2.4s)
      count += 1;
    }
    return count;
  }

  // Slow 10,000s tween with linear curve cannot reach t=1 in 240 frames:
  // it hits MOTION_FRAME_CAP mid-flight and must emit a final sample(1).
  const samples = [];
  let doneCount = 0;
  const started = api.runMotion(
    { enabled: true, duration: 1e7, ease: 'linear' },
    (p) => samples.push(p),
    () => { doneCount += 1; });

  assert.equal(started, true);
  assert.equal(queue.length, 1);

  const steps = drain();
  assert.equal(steps, api.MOTION_FRAME_CAP);
  assert.equal(doneCount, 1);
  assert.equal(samples.length, api.MOTION_FRAME_CAP + 1);
  assert.equal(samples[0], 0);
  // The last per-frame sample was still mid-flight (< 1) ...
  assert.ok(samples[samples.length - 2] < 1);
  assert.ok(samples[samples.length - 2] > 0);
  // ... and the cutoff appended an exact terminal sample(1).
  assert.equal(samples[samples.length - 1], 1);

  const endLogs = debug.filter((d) => d.tag === 'motion-end');
  assert.equal(endLogs.length, 1);
  assert.equal(endLogs[0].info.capped, true);
  assert.equal(endLogs[0].info.frames, api.MOTION_FRAME_CAP);

  // Natural completion at t=1 does NOT emit a duplicate sample(1).
  const naturalSamples = [];
  let naturalDone = 0;
  debug.length = 0;
  const started2 = api.runMotion(
    { enabled: true, duration: 100, ease: 'linear' },
    (p) => naturalSamples.push(p),
    () => { naturalDone += 1; });
  assert.equal(started2, true);
  drain();
  assert.equal(naturalDone, 1);
  assert.equal(naturalSamples[naturalSamples.length - 1], 1);
  assert.equal(naturalSamples.filter((v) => v === 1).length, 1);
  assert.ok(naturalSamples[naturalSamples.length - 2] < 1);
  assert.equal(debug.filter((d) => d.tag === 'motion-end')[0].info.capped, false);
});

test('runMotion falls back to immediate sample(1) when motion cannot animate', () => {
  const { api, ctx, queue } = makeEnv();

  const cases = [
    ['reduced motion', { duration: 200 }, () => { ctx.__reducedMotion = true; }],
    ['disabled leaf', { enabled: false, duration: 200 }, () => { ctx.__reducedMotion = false; }],
    ['zero duration', { duration: 0 }, () => {}],
  ];

  for (const [, leaf, setup] of cases) {
    setup();
    const samples = [];
    let done = 0;
    const started = api.runMotion(leaf, (p) => samples.push(p), () => { done += 1; });
    assert.equal(started, false);
    assert.deepEqual(samples, [1]);
    assert.equal(done, 1);
    assert.equal(queue.length, 0);
  }

  // Missing requestAnimationFrame engine also lands immediately on sample(1).
  ctx.__reducedMotion = false;
  ctx.requestAnimationFrame = undefined;
  const samples = [];
  let done = 0;
  assert.equal(api.runMotion({ duration: 200 }, (p) => samples.push(p), () => { done += 1; }), false);
  assert.deepEqual(samples, [1]);
  assert.equal(done, 1);
});
