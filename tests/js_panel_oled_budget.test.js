/* SPDX-License-Identifier: MIT
 *
 * The panel-drive measurement maths and sparkline ring, without a browser.
 *
 * Loads the real data/shell/panel.js and drives its pure functions: the sRGB
 * transfer function around the 0.04045 knee, the four metrics from synthetic
 * RGBA frames (including an empty 0x0 buffer), the OLED budget boundaries and
 * fail-closed handling of non-finite metrics, and the per-output sparkline
 * ring's size cap, reset, clamping and non-finite filtering.
 *
 *   node tests/js_panel_oled_budget.test.js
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
 * Load the real script and expose its top-level functions/state
 * ------------------------------------------------------------------------ */

const panelSource = fs.readFileSync(
  path.join(__dirname, '..', 'data', 'shell', 'panel.js'), 'utf8');

const EXPORTS = `
;globalThis.__panel = {
  srgbToLinear, measureImageData, oledBudgetViolations,
  OLED_BUDGETS, OLED_SAMPLE_MAX,
  panelSparklinePush, panelSparklinePoints, panelSparklineSamples,
  resetPanelSparkline, panelSparklineByOutput,
  PANEL_SPARKLINE_MAX, PANEL_SPARKLINE_WIDTH, PANEL_SPARKLINE_HEIGHT,
  PANEL_SPARKLINE_FULL
};
`;

vm.runInThisContext(`${panelSource}\n${EXPORTS}\n`, {
  filename: 'data/shell/panel.js',
});
const P = globalThis.__panel;

const {
  srgbToLinear,
  measureImageData,
  oledBudgetViolations,
  OLED_BUDGETS,
  PANEL_SPARKLINE_MAX,
  PANEL_SPARKLINE_WIDTH,
  PANEL_SPARKLINE_HEIGHT,
  PANEL_SPARKLINE_FULL,
  panelSparklinePush,
  panelSparklinePoints,
  panelSparklineSamples,
  resetPanelSparkline,
} = P;

/* ------------------------------------------------------------------------ *
 * srgbToLinear: the 0.04045 knee
 * ------------------------------------------------------------------------ */

{
  check('the OLED budgets are the documented values',
    JSON.stringify(OLED_BUDGETS)
      === JSON.stringify({ apl: 0.08, drive50: 0.008, max: 0.95, over25: 0.62 }));

  check('srgbToLinear maps black to zero and white to one',
    srgbToLinear(0) === 0 && srgbToLinear(255) === 1);

  const belowKnee = 0.04045 * 255 - 1e-6;
  check('below the 0.04045 knee srgbToLinear is the linear segment',
    belowKnee / 255 < 0.04045
    && srgbToLinear(belowKnee) === (belowKnee / 255) / 12.92);

  const aboveKnee = 0.04045 * 255 + 1e-6;
  check('above the 0.04045 knee srgbToLinear uses the 2.4 power curve',
    aboveKnee / 255 > 0.04045
    && srgbToLinear(aboveKnee)
      === Math.pow((aboveKnee / 255 + 0.055) / 1.055, 2.4));

  const atKnee = 0.04045 * 255;
  const kneeLinear = 0.04045 / 12.92;
  check('srgbToLinear is continuous across the knee',
    Math.abs(srgbToLinear(atKnee) - kneeLinear) < 1e-6);

  const mid = srgbToLinear(128);
  check('sRGB 0.5 is roughly 0.216 linear, not 0.5',
    mid > 0.2 && mid < 0.23 && mid < 0.5);
}

/* ------------------------------------------------------------------------ *
 * measureImageData: black, mid-grey, bright, mixed, 0x0
 * ------------------------------------------------------------------------ */

function pixels(count, r, g, b, a = 255) {
  const data = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  return data;
}

function linearChannel(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

const emptyMetrics = measureImageData(new Uint8ClampedArray(0), 0, 0);
/* The hardened shell flags an invalid buffer explicitly; the base shell only
 * returned NaN fractions. Use the flag as the capability probe for the
 * fail-closed checks below so this suite runs on either base. */
const hardenedPanel = emptyMetrics.invalid === true;

{
  const black = measureImageData(pixels(100, 0, 0, 0), 10, 10);
  check('a black frame has zero drive, sweep and peak',
    black.apl === 0 && black.drive50 === 0
    && black.over25 === 0 && black.max === 0);

  const white = measureImageData(pixels(100, 255, 255, 255), 10, 10);
  check('a white frame is full linear drive',
    Math.abs(white.apl - 1) < 1e-12
    && white.drive50 === 1 && white.over25 === 1 && white.max === 1);

  const grey = measureImageData(pixels(100, 128, 128, 128), 10, 10);
  const greyLinear = linearChannel(128);
  check('a mid-grey frame is measured in linear light',
    Math.abs(grey.apl - greyLinear) < 1e-12
    && grey.drive50 === 0
    && grey.over25 === 1
    && Math.abs(grey.max - 128 / 255) < 1e-12);

  /* 2x2: black, white, mid-grey, and a red-only pixel. Each metric exercises
     its own edge: mean linear drive, >half-drive count, >25% sRGB average
     count, and the brightest channel in sRGB. */
  const mixedData = new Uint8ClampedArray([
    0, 0, 0, 255,
    255, 255, 255, 255,
    128, 128, 128, 255,
    64, 0, 0, 255,
  ]);
  const mixed = measureImageData(mixedData, 2, 2);
  const redL = 0.2126 * linearChannel(64);
  const expectedApl = (0 + 1 + greyLinear + redL) / 4;
  check('a mixed frame averages linear drive across every pixel',
    Math.abs(mixed.apl - expectedApl) < 1e-12);
  check('a mixed frame counts pixels over half drive',
    mixed.drive50 === 0.25);
  check('a mixed frame counts pixels over 25% sRGB wash',
    mixed.over25 === 0.5);
  check('a mixed frame reports the brightest sRGB channel',
    mixed.max === 1);

  check('a 0x0 frame yields non-finite mean/offender fractions rather than finite zero',
    Number.isNaN(emptyMetrics.apl)
    && Number.isNaN(emptyMetrics.drive50)
    && Number.isNaN(emptyMetrics.over25));
  check('a 0x0 frame reports no positive peak', !(emptyMetrics.max > 0));

  if (hardenedPanel) {
    check('the hardened shell flags a 0x0 frame as invalid',
      emptyMetrics.invalid === true && Number.isNaN(emptyMetrics.max));
    const short = measureImageData(new Uint8ClampedArray(4), 2, 2);
    check('a buffer shorter than width*height*4 is also flagged invalid',
      short.invalid === true && Number.isNaN(short.apl));
  }
}

/* ------------------------------------------------------------------------ *
 * oledBudgetViolations: boundaries, messages, NaN fail-closed
 * ------------------------------------------------------------------------ */

{
  const within = { apl: 0.01, drive50: 0, max: 0.5, over25: 0.05 };
  check('a frame within every budget has no violations',
    oledBudgetViolations(within).length === 0);

  const aplAt = oledBudgetViolations({ apl: 0.08, drive50: 0, max: 0, over25: 0 });
  check('mean drive at the 8% boundary is flagged',
    aplAt.length === 1 && aplAt[0] === 'mean drive 8.0% >= 8%');
  const aplBelow = oledBudgetViolations({ apl: 0.079, drive50: 0, max: 0, over25: 0 });
  check('mean drive just below the 8% boundary is not flagged',
    aplBelow.length === 0);

  const driveAt = oledBudgetViolations({ apl: 0, drive50: 0.008, max: 0, over25: 0 });
  check('pixels over half drive at the 0.8% boundary are flagged',
    driveAt.length === 1
    && driveAt[0] === 'pixels over half drive 0.80% >= 0.8%');
  const driveBelow = oledBudgetViolations({ apl: 0, drive50: 0.007, max: 0, over25: 0 });
  check('pixels over half drive just below the boundary are not flagged',
    driveBelow.length === 0);

  const maxAt = oledBudgetViolations({ apl: 0, drive50: 0, max: 0.95, over25: 0 });
  check('a peak exactly at 0.95 is allowed (the ceiling is strict >)',
    maxAt.length === 0);
  const maxOver = oledBudgetViolations({ apl: 0, drive50: 0, max: 0.96, over25: 0 });
  check('a peak above 0.95 is flagged',
    maxOver.length === 1 && maxOver[0] === 'peak 0.96 > 0.95');

  const washAt = oledBudgetViolations({ apl: 0, drive50: 0, max: 0, over25: 0.62 });
  check('wash at the 62% boundary is flagged',
    washAt.length === 1 && washAt[0] === 'wash 62% >= 62%');
  const washBelow = oledBudgetViolations({ apl: 0, drive50: 0, max: 0, over25: 0.619 });
  check('wash just below the boundary is not flagged',
    washBelow.length === 0);

  const budgetPct = (value, digits) => `${+(value * 100).toFixed(digits)}%`;
  const aplBudget = budgetPct(OLED_BUDGETS.apl, 1);
  const drive50Budget = budgetPct(OLED_BUDGETS.drive50, 2);
  const maxBudget = `${+OLED_BUDGETS.max.toFixed(2)}`;
  const over25Budget = budgetPct(OLED_BUDGETS.over25, 0);

  const bright = { apl: 0.5, drive50: 0.5, max: 1, over25: 0.9 };
  const all = oledBudgetViolations(bright);
  check('a bright frame violates each of the four budgets in order',
    all.length === 4
    && all[0] === `mean drive 50.0% >= ${aplBudget}`
    && all[1] === `pixels over half drive 50.00% >= ${drive50Budget}`
    && all[2] === `peak 1.00 > ${maxBudget}`
    && all[3] === `wash 90% >= ${over25Budget}`);

  const badMetrics = { apl: NaN, drive50: 0, max: 0, over25: 0 };
  if (hardenedPanel) {
    for (const field of ['apl', 'drive50', 'max', 'over25']) {
      const m = { apl: 0.01, drive50: 0, max: 0.5, over25: 0.05 };
      m[field] = NaN;
      const reasons = oledBudgetViolations(m);
      check(`a non-finite ${field} fails closed with a budget violation`,
        reasons.length === 1
        && reasons[0].includes('fail closed')
        && reasons[0].includes(`mean drive >= ${aplBudget}`)
        && reasons[0].includes(`pixels over half drive >= ${drive50Budget}`)
        && reasons[0].includes(`peak > ${maxBudget}`)
        && reasons[0].includes(`wash >= ${over25Budget}`));
    }
    check('an invalid 0x0 measurement fails closed as one violation',
      oledBudgetViolations(emptyMetrics).length === 1);
    check('a non-object measurement also fails closed without throwing',
      oledBudgetViolations(null).length === 1);
  } else {
    check('the base shell returns a violation list for non-finite metrics',
      Array.isArray(oledBudgetViolations(badMetrics)));
  }
}

/* ------------------------------------------------------------------------ *
 * Sparkline ring: cap, reset, clamping and non-finite filtering
 * ------------------------------------------------------------------------ */

{
  check('the sparkline constants match the 32x10 frame and 26-sample ring',
    PANEL_SPARKLINE_MAX === 26
    && PANEL_SPARKLINE_WIDTH === 32
    && PANEL_SPARKLINE_HEIGHT === 10
    && PANEL_SPARKLINE_FULL === 0.16);

  resetPanelSparkline();
  const out = { name: 'DP-1' };
  for (let i = 1; i <= PANEL_SPARKLINE_MAX + 5; i++) {
    panelSparklinePush(out, i / 100);
  }
  const kept = panelSparklineSamples(out);
  check('the ring keeps only the newest PANEL_SPARKLINE_MAX samples',
    kept.length === PANEL_SPARKLINE_MAX
    && kept[0].toFixed(2) === '0.06'
    && kept.at(-1).toFixed(2) === ((PANEL_SPARKLINE_MAX + 5) / 100).toFixed(2));

  const copy = panelSparklineSamples(out);
  copy.push(0.99);
  check('panelSparklineSamples hands back a copy, not the live ring',
    panelSparklineSamples(out).length === PANEL_SPARKLINE_MAX);

  const other = { name: 'DP-2' };
  panelSparklinePush(other, 0.02);
  panelSparklinePush(out, 0.5);
  resetPanelSparkline(other);
  check('resetting one output forgets only that output',
    panelSparklineSamples(other).length === 0
    && panelSparklineSamples(out).length === PANEL_SPARKLINE_MAX);
  panelSparklinePush(other, 0.03);
  resetPanelSparkline();
  check('resetting with no argument forgets every output ring',
    panelSparklineSamples(out).length === 0
    && panelSparklineSamples(other).length === 0
    && P.panelSparklineByOutput.size === 0);

  panelSparklinePush(null, 0.1);
  panelSparklinePush({}, 0.1);
  panelSparklinePush({ name: 42 }, 0.1);
  check('pushing to an output without a string name is a no-op',
    P.panelSparklineByOutput.size === 0);

  /* Pure point generation: fewer than two finite samples draws no line. */
  check('a line needs at least two finite samples',
    panelSparklinePoints(null) === ''
    && panelSparklinePoints([]) === ''
    && panelSparklinePoints([0.5]) === ''
    && panelSparklinePoints([NaN, 0.5]) === ''
    && panelSparklinePoints([0.5, Infinity]) === '');
  check('the endpoints span the 32x10 frame from bottom to top',
    panelSparklinePoints([0, 0.16]) === '1,9 31,1');
  check('samples are clamped to the 0..16% band',
    panelSparklinePoints([-1, 2]) === '1,9 31,1'
    && panelSparklinePoints([0.16, 0.5]) === '1,1 31,1');
  check('the 0..16% band maps linearly into the frame',
    panelSparklinePoints([0.08, 0.16]) === '1,5 31,1'
    && panelSparklinePoints([0, 0.04, 0.16]) === '1,9 16,7 31,1');
  check('non-finite samples are filtered before drawing',
    panelSparklinePoints([NaN, 0, Infinity, 0.16, -Infinity]) === '1,9 31,1');

  resetPanelSparkline();
  const ringOut = { name: 'DP-1' };
  panelSparklinePush(ringOut, 0.05);
  panelSparklinePush(ringOut, NaN);
  const afterNaN = panelSparklineSamples(ringOut).length;
  if (hardenedPanel) {
    check('panelSparklinePush skips a non-finite sample',
      afterNaN === 1);
  } else {
    check('the base shell stores a non-finite sample for points to filter',
      afterNaN === 2 && panelSparklinePoints(panelSparklineSamples(ringOut)) === '');
  }
  panelSparklinePush(ringOut, 0.10);
  panelSparklinePush(ringOut, Infinity);
  panelSparklinePush(ringOut, 0.16);
  const ringLine = panelSparklinePoints(panelSparklineSamples(ringOut));
  check('a non-finite sample never appears in the drawn polyline',
    ringLine === '1,6.5 16,4 31,1'
    && !/NaN|Infinity/.test(ringLine));
  resetPanelSparkline();
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
