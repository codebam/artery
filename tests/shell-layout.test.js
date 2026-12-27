/* SPDX-License-Identifier: MIT
 *
 * Scrolling strip, column resize, clipping, fullscreen, workspace and
 * taskbar/pill layout suites split out of tests/shell.test.js.
 *
 * Runs standalone against the real shell scripts (loaded in index.html order)
 * on the shared fake-DOM harness from tests/support/shell-harness.js:
 *
 *   node tests/shell-layout.test.js
 *   node tests/shell-layout.test.js data/shell
 *
 * Dropped sections from the monolith (overview thumbnails, trackpad gesture
 * blocks, tiling-only tab strips and split-tree cases) are not carried over.
 * Exits non-zero on failure.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { createShellHarness } = require('./support/shell-harness.js');

const harness = createShellHarness();
const {
  sent, windowListeners, emit, check,
} = harness;

const EXPORTS = ';globalThis.__shell = {'
  + ' views, workspaces, outputs, scrollOffsets, workspaceCatalog,'
  + ' workspaceOfForTest: typeof workspaceOf !== "undefined" ? workspaceOf : undefined,'
  + ' edgeGapPxForTest: typeof edgeGapPx !== "undefined" ? edgeGapPx : undefined,'
  + ' floatingForTest: (id) => views.get(id)?.floating ?? null,'
  + ' idsOfForTest: typeof idsOf !== "undefined" ? idsOf : undefined,'
  + ' leafIdsForTest: (root) => root ? [...walk(root)].map(([leaf]) => leaf.id) : [],'
  + ' scrollOffsetsForTest: scrollOffsets,'
  + ' smartGapsForTest: {'
  + '   single: typeof singleWindowOn !== "undefined" ? singleWindowOn : undefined,'
  + '   edge: typeof edgeGapPx !== "undefined" ? edgeGapPx : undefined,'
  + '   radius: typeof smartRadius !== "undefined" ? smartRadius : undefined },'
  + ' sessionForTest: { serialise: typeof serialiseSession !== "undefined" ? serialiseSession : undefined },'
  + ' syncWindowTitleForTest: typeof syncWindowTitle !== "undefined" ? syncWindowTitle : undefined,'
  + ' get activeOutput() { return activeOutput; },'
  + ' get focusedIdForTest() { return focusedId; },'
  + ' set activeOutputForTest(v) { activeOutput = v; } };';

const shellDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(__dirname, '../data/shell');
const document_html = fs.readFileSync(`${shellDir}/index.html`, 'utf8');
const order = [...document_html.matchAll(/<script src="([^"]+)"><\/script>/g)]
  .map((m) => m[1])
  .filter((file) => !file.startsWith('vendor/'));

if (order.length === 0) {
  console.error(`no <script src> tags found in ${shellDir}/index.html`);
  process.exit(1);
}

const src = order.map((f) => fs.readFileSync(`${shellDir}/${f}`, 'utf8')).join('\n')
  + '\n' + EXPORTS;
(0, eval)(src);

const mode = 'scrolling';
const HARNESS_RULES = [
  { app_id: 'pinned', workspace: 6 },
  { app_id: 'dialogy', floating: true, x: 10, y: 20, width: 300, height: 200 },
];

/* Put the desk back on one 1920x1080 output, on workspace 1 with its four
 * baseline windows in the scrolling strip and the harness rules in force.
 * Never re-emit workspace.switch for the workspace already on screen: the
 * switch command toggles back to the previous workspace when asked again. */
const resetDesk = () => {
  const sh = globalThis.__shell;
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    gaps: { inner: 8, outer: 0, smart: false }, border: { smart: false } });
  emit({ type: 'output.layout', outputs: [{
    name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
    usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
    scale: 1, transform: 'normal', modes: [], enabled: true,
  }] });
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-1'] });
  const desk = sh.outputs.get('DP-1');
  if (desk && desk.workspace !== 1) {
    emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
  }
  if (sh.views.has(1)) emit({ type: 'view.focused', id: 1 });
};

emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
emit({ type: 'output.layout', outputs: [{
  name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
  usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
  scale: 1, transform: 'normal', modes: [], enabled: true,
}] });
for (let id = 1; id <= 4; id++) {
  emit({ type: 'view.added', id, title: `win${id}`, app_id: 'test',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'view.focused', id });
}
resetDesk();

if (mode === 'scrolling') {
  /* A full-width column has to fit the space a window may occupy, which is the
   * tiling area minus its padding. Measured against the border box instead, it
   * came out two gaps too wide and ran off the right edge.
   *
   * Checked on the column element the shell sizes, not on the reported
   * geometry: the stub returns one fixed rect for every element, so a measured
   * width would say nothing about the layout. */
  const ws0 = globalThis.__shell.outputs
    .get(globalThis.__shell.activeOutput).workspace;
  const cols0 = globalThis.__shell.workspaces.get(ws0).children;
  const widened = cols0[0];
  const savedWidth = widened.width;
  widened.width = 1;
  emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });

  const stripOf = () => {
    for (const o of globalThis.__shell.outputs.values()) {
      const el = o.windowsEl.children[0];
      if (el?.classList?.contains('strip')) return el;
    }
    return null;
  };
  const columnWidths = () => (stripOf()?.children ?? [])
    .filter((c) => c.classList.contains('column'))
    .map((c) => parseInt(c.style.width, 10));

  /* The stub reports a 1920-wide tiling area and an 8px gap, so the space a
     window may occupy is 1904. A full-width column fills it exactly,
     however many other columns are open beside it. */
  const full = columnWidths()[0];
  check('a full-width column fills the space inside the padding exactly', full === 1904);

  widened.width = savedWidth;

  /* Two half-width columns and the divider between them must fit exactly, or
     moving focus from one to the other scrolls the strip and everything
     visibly shifts. */
  if (cols0.length >= 2) {
    cols0[0].width = 1 / 2;
    cols0[1].width = 1 / 2;
    const offsets = globalThis.__shell.scrollOffsets;
    emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });

    /* Two halves plus the divider between them must come to the whole width,
       not more — and each half is sized by its own weight alone, so the
       number of columns open on the strip cannot shrink it. */
    const halves = columnWidths().slice(0, 2);
    check('two halves and a divider fill the width exactly',
      halves[0] + halves[1] + 8 <= 1904);
    check('a half column keeps its width however many columns are open',
      halves[1] === halves[0]
      && halves[0] === Math.round((full + 8) * 0.5 - 8));

    emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
    const at = offsets.get(ws0) ?? 0;
    emit({ type: 'shell.command', command: 'layout.focus', args: ['right'] });
    check('switching between two halves does not scroll',
      (offsets.get(ws0) ?? 0) === at);
  }

  /* Resizing in the strip means changing the column's own width. The tiling
   * path shifts flex weights between siblings, which the strip ignores
   * entirely — columns are laid out at a fixed size — so a drag did nothing. */
  const ws = globalThis.__shell.workspaces;
  const activeWs = globalThis.__shell.outputs
    .get(globalThis.__shell.activeOutput).workspace;
  const columns = ws.get(activeWs).children;
  const target = columns[0];
  const first = target.width;

  const firstId = target.type === 'leaf'
    ? target.id : [...ws.get(activeWs).children].length && null;
  emit({ type: 'view.focused', id: firstId ?? 1 });
  emit({ type: 'shell.command',
    command: 'layout.resize.delta', args: [String(firstId ?? 1), '192', '0'] });

  check('a horizontal drag widens the column', target.width > first);

  /* And the neighbour keeps its width: columns do not share space. */
  const neighbour = columns[1];
  const kept = neighbour.width;
  emit({ type: 'shell.command',
    command: 'layout.resize.delta', args: [String(firstId ?? 1), '192', '0'] });
  check('the next column keeps its width', neighbour.width === kept);

  /* Clamped, so a drag cannot shrink a column to nothing. */
  for (let i = 0; i < 40; i++) {
    emit({ type: 'shell.command',
      command: 'layout.resize.delta',
      args: [String(firstId ?? 1), '-192', '0'] });
  }
  check('column width is clamped above zero', target.width >= 0.1);

  /* Smart gaps in the strip.
   *
   * A column keeps the width it was given, so a lone half-width column does not
   * touch its own screen edge whatever the padding is — dropping the edge gap
   * there only widened it and slid it sideways, which is not what smart gaps
   * are for. Only a full-width column counts. */
  {
    const out = globalThis.__shell.outputs.get(globalThis.__shell.activeOutput);
    const home = out.workspace;
    const alone = home === 7 ? 9 : 7;
    const smart = globalThis.__shell.smartGapsForTest;

    emit({ type: 'config', layout: mode,
      gaps: { inner: 8, outer: 0, smart: true } });
    emit({ type: 'shell.command', command: 'workspace.switch',
      args: [String(alone)] });
    emit({ type: 'view.added', id: 320, title: 'lone', app_id: 'lone',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      width: 800, height: 600 });
    emit({ type: 'view.focused', id: 320 });

    const column = globalThis.__shell.workspaces.get(alone).children[0];
    column.width = 1 / 2;
    emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
    check('a lone half-width column keeps the full edge gap',
      !smart.single(alone)
      && !out.windowsEl.classList.contains('smart-single')
      && smart.edge(alone) === 8);

    column.width = 1;
    emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
    check('a lone full-width column drops the inner gap',
      smart.single(alone)
      && out.windowsEl.classList.contains('smart-single')
      && smart.edge(alone) === 0);
    /* Smart radius is its own setting and is off unless asked for. It used to
       follow the gaps, which meant a radius somebody had set went unhonoured
       on every desktop with one window on it — read, reasonably, as the radius
       being broken. */
    check('but leaves the corners alone, which is a separate setting',
      smart.radius() === false
      && !out.windowsEl.classList.contains('smart-square'));

    emit({ type: 'config', layout: mode, border: { smart: true } });
    emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
    check('and squares them when it is asked for',
      smart.radius() === true
      && out.windowsEl.classList.contains('smart-square'));
    check('which the compositor is told about per window',
      sent.some((m) => m.type === 'view.layout' && m.id === 320
        && m.square === true));

    /* Set apart: gaps still smart, corners explicitly not.

       The config message alone has to do it. Nothing measures on its own — a
       desktop nobody is touching runs no geometry pass — so a setting that
       arrives over the socket and waits for the next thing to happen is a
       setting that appears to do nothing: this is the whole of "the radius
       does nothing until I open a second window", where opening one is what
       finally lays the desktop out again. */
    emit({ type: 'config', layout: mode, border: { smart: false } });
    check('a config message lays the desktop out by itself',
      !out.windowsEl.classList.contains('smart-square'));

    emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
    check('border.smart false keeps the corners while the gaps stay smart',
      smart.radius() === false
      && !out.windowsEl.classList.contains('smart-square')
      && out.windowsEl.classList.contains('smart-single'));

    emit({ type: 'config', layout: mode, border: { smart: true } });
    emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
    check('and true squares them again',
      out.windowsEl.classList.contains('smart-square'));

    emit({ type: 'view.removed', id: 320 });
    emit({ type: 'shell.command', command: 'workspace.switch',
      args: [String(home)] });
    emit({ type: 'config', layout: mode,
      gaps: { inner: 8, outer: 0, smart: false }, border: { smart: false } });
  }

  /* Overflowing and parked columns at the edge of the output.

     A 1/2 column beside a 2/3 one runs past the right edge of the output
     and must be clipped at that edge, not at the content edge a gap
     inside it — the strip between the two showed the wallpaper through
     the transparent hole. A full-width column must fill the content
     width exactly, so the column parked beside it starts outside the
     output (or, with an outer gap, entirely inside the padding past the
     content edge) and reports a clip of width 0; and opening another
     column must not resize the ones already there. */
  {
    const out = globalThis.__shell.outputs.get(globalThis.__shell.activeOutput);
    const home = out.workspace;
    const alone = home === 7 ? 9 : 7;
    const areaEl = out.windowsEl.getBoundingClientRect();
    const areaRight = areaEl.left + areaEl.width;
    const shellViews = globalThis.__shell.views;
    const add = (id) => emit({ type: 'view.added', id, title: `clip-${id}`,
      app_id: 'clip-strip', output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, width: 800, height: 600 });
    const lastLayout = (mark, id) => sent.slice(mark).reverse()
      .find((m) => m.type === 'view.layout' && m.id === id);
    const focusLayout = (id) => {
      const at = sent.length;
      emit({ type: 'view.focused', id });
      return lastLayout(at, id);
    };

    emit({ type: 'config', layout: mode,
      gaps: { inner: 8, outer: 0, smart: false } });
    emit({ type: 'shell.command', command: 'workspace.switch',
      args: [String(alone)] });
    add(340);
    add(341);
    const cols = globalThis.__shell.workspaces.get(alone).children;
    check('the edge-clip strip starts with two columns', cols.length === 2);

    /* 1/2 beside 2/3: sized by weight alone, and the 2/3 column —
       focused, so the strip has scrolled to it — clips at the output's
       right edge rather than a gap inside it. */
    if (cols[0]) cols[0].width = 1 / 2;
    if (cols[1]) cols[1].width = 2 / 3;
    emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
    const pad = globalThis.__shell.edgeGapPxForTest(alone);
    const contentW = areaEl.width - pad * 2;
    const expectW = (weight) => Math.max(1, Math.round((contentW + 8) * weight - 8));
    const widthsA = columnWidths();
    check('half and two-thirds columns are sized by their own weights',
      widthsA[0] === expectW(1 / 2) && widthsA[1] === expectW(2 / 3));

    const viewB = shellViews.get(341);
    const leftB = areaEl.left + pad + (widthsA[0] ?? 0) + 8;
    if (viewB) {
      viewB.viewport.__rect = { left: leftB, top: areaEl.top + pad,
        width: widthsA[1] ?? 0, height: 400 };
      viewB.box = null;
      const over = focusLayout(341);
      check('a two-thirds column beside a half clips to the output edge',
        over?.clip?.x === leftB
        && over.clip.x + over.clip.width === areaRight);
    }

    /* Scrolled right, the half column hangs off the left edge the same
       way and clips at the output's left edge. */
    const viewA = shellViews.get(340);
    const scroll = globalThis.__shell.scrollOffsetsForTest.get(alone) ?? 0;
    const leftA = areaEl.left + pad - scroll;
    if (viewA && scroll > 0) {
      viewA.viewport.__rect = { left: leftA, top: areaEl.top + pad,
        width: widthsA[0] ?? 0, height: 400 };
      viewA.box = null;
      const over = focusLayout(340);
      check('the half column scrolled off the left clips to the output edge',
        over?.clip?.x === areaEl.left
        && over.clip.width === leftA + (widthsA[0] ?? 0) - areaEl.left);
    }
    if (viewA) viewA.viewport.__rect = undefined;
    if (viewB) viewB.viewport.__rect = undefined;

    /* 1 beside 1/2: the full-width column fills the content width, and
       the parked half beside it — starting a divider past the content
       edge, at the output edge itself with no outer gap — shows nothing. */
    if (cols[0]) cols[0].width = 1;
    if (cols[1]) cols[1].width = 1 / 2;
    emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
    const widthsB = columnWidths();
    check('a full-width column beside a half fills the content width',
      widthsB[0] === contentW && widthsB[1] === expectW(1 / 2));
    if (viewB) {
      viewB.viewport.__rect = {
        left: areaEl.left + pad + (widthsB[0] ?? 0) + 8,
        top: areaEl.top + pad, width: widthsB[1] ?? 0, height: 400 };
      viewB.box = null;
      const parked = focusLayout(341);
      check('the parked half beside a full-width column reports no width',
        parked?.clip?.width === 0);
      viewB.viewport.__rect = undefined;
    }

    /* Opening a third column resizes nothing that is already open. */
    add(342);
    const colsNow = globalThis.__shell.workspaces.get(alone).children;
    if (colsNow[0]) colsNow[0].width = 1;
    if (colsNow[1]) colsNow[1].width = 1 / 2;
    if (colsNow[2]) colsNow[2].width = 1 / 2;
    emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
    const widthsC = columnWidths();
    check('opening a third column does not resize the first two',
      widthsC.length >= 3
      && widthsC[0] === widthsB[0] && widthsC[1] === widthsB[1]);

    /* With an outer gap the parked column starts inside the padding,
       past the content edge, and must still report no width — the slice
       of padding it overlaps is desktop, not window. */
    emit({ type: 'config', layout: mode,
      gaps: { inner: 8, outer: 16, smart: false } });
    emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
    const padOuter = globalThis.__shell.edgeGapPxForTest(alone);
    const widthsO = columnWidths();
    check('with an outer gap a full-width column fills its content width',
      widthsO[0] === areaEl.width - padOuter * 2);
    if (viewB) {
      viewB.viewport.__rect = {
        left: areaEl.left + padOuter + (widthsO[0] ?? 0) + 8,
        top: areaEl.top + padOuter, width: widthsO[1] ?? 400, height: 400 };
      viewB.box = null;
      const parked = focusLayout(341);
      check('a column parked in the outer gap reports a clip of width 0',
        parked?.clip?.width === 0);
      viewB.viewport.__rect = undefined;
    }

    for (const id of [340, 341, 342]) emit({ type: 'view.removed', id });
    emit({ type: 'shell.command', command: 'workspace.switch',
      args: [String(home)] });
    emit({ type: 'config', layout: mode,
      gaps: { inner: 8, outer: 0, smart: false } });
  }
}

if (mode === 'scrolling') {
  /* Off the end of the strip must carry focus to the next monitor. Before this
   * the leftmost and rightmost columns trapped focus on one screen. */
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
    { name: 'DP-3', x: 1920, y: 0, width: 1920, height: 1080,
      usable_x: 1920, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });

  const outs = globalThis.__shell.outputs;
  outs.get('DP-1').el.__rect = { left: 0, top: 0, width: 1920, height: 1080 };
  outs.get('DP-3').el.__rect =
    { left: 1920, top: 0, width: 1920, height: 1080 };

  /* Stand on the rightmost column of the left monitor and keep going right. */
  emit({ type: 'shell.command', command: 'layout.focus', args: ['last'] });
  const start = globalThis.__shell.activeOutput;
  emit({ type: 'shell.command', command: 'layout.focus', args: ['right'] });
  check('past the last column focus moves to the next monitor',
    globalThis.__shell.activeOutput !== start);

  emit({ type: 'shell.command', command: 'layout.focus', args: ['left'] });
  check('and back again', globalThis.__shell.activeOutput === start);

  /* ...unless it was turned off, which is what someone wants when the edge of
   * one screen is a keypress away from losing their place on it. */
  emit({ type: 'config', layout: 'scrolling', logo: true, tutorial: true,
    focus_crosses_outputs: false });

  emit({ type: 'shell.command', command: 'layout.focus', args: ['last'] });
  const held = globalThis.__shell.activeOutput;
  emit({ type: 'shell.command', command: 'layout.focus', args: ['right'] });
  check('with crossing off, the end of the strip is where focus stops',
    globalThis.__shell.activeOutput === held);

  emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
  emit({ type: 'shell.command', command: 'layout.focus', args: ['left'] });
  check('and the same at the other end',
    globalThis.__shell.activeOutput === held);

  /* Up and down fall off the strip the same way, so they honour it too —
   * otherwise the setting would hold for h and l and not for j and k. */
  emit({ type: 'shell.command', command: 'layout.focus', args: ['up'] });
  check('and vertically, which falls through the same way',
    globalThis.__shell.activeOutput === held);

  /* Asking for a monitor by name is not falling off the end of one, and still
   * works — the setting is about the accident, not the intent. */
  emit({ type: 'shell.command', command: 'output.focus', args: ['right'] });
  check('an explicit output.focus still crosses',
    globalThis.__shell.activeOutput !== held);

  /* Back on, and the original behaviour returns without a reload. */
  emit({ type: 'config', layout: 'scrolling', logo: true, tutorial: true,
    focus_crosses_outputs: true });
  emit({ type: 'shell.command', command: 'layout.focus', args: ['last'] });
  const again = globalThis.__shell.activeOutput;
  emit({ type: 'shell.command', command: 'layout.focus', args: ['right'] });
  check('turning it back on restores crossing',
    globalThis.__shell.activeOutput !== again);

  /* A config that says nothing about it must not turn it off: absent means on,
   * and the compositor omits keys it has no opinion about. */
  emit({ type: 'config', layout: 'scrolling', logo: true, tutorial: true });
  emit({ type: 'shell.command', command: 'layout.focus', args: ['last'] });
  const silent = globalThis.__shell.activeOutput;
  emit({ type: 'shell.command', command: 'layout.focus', args: ['right'] });
  check('a config that omits the key leaves crossing on',
    globalThis.__shell.activeOutput !== silent);

  /* Put the focus back where the rest of the file expects it. These checks
   * walked onto the second monitor, whose workspace is empty, and everything
   * after this reads the columns of whichever output is active. */
  emit({ type: 'shell.command', command: 'layout.focus', args: ['left'] });
  check('the strip is back on the monitor the other tests use',
    globalThis.__shell.activeOutput === start);
}
resetDesk();

/* A workspace's no_border / no_rounding rules reach the windows on it: the
   frame classes go on, and no_rounding is reported as `square` so the
   compositor stops cropping the client round inside a square frame. Removing
   the rule takes both back off. */
{
  const views = globalThis.__shell.views;
  const ws = globalThis.__shell.outputs
    .get(globalThis.__shell.activeOutput).workspace;
  emit({ type: 'config', layout: mode, workspaces: [
    { workspace: ws, no_border: true, no_rounding: true },
  ] });
  emit({ type: 'view.added', id: 330, title: 'appearance', app_id: 'appearance',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'view.focused', id: 330 });
  const appearanceView = views.get(330);
  check('a workspace no_border rule removes the window border',
    appearanceView.el.classList.contains('ws-no-border'));
  check('a workspace no_rounding rule squares the frame',
    appearanceView.el.classList.contains('ws-no-rounding'));
  check('and no_rounding is reported to the compositor as square',
    sent.some((m) => m.type === 'view.layout' && m.id === 330
      && m.square === true));
  emit({ type: 'config', layout: mode, workspaces: [] });
  check('removing the rule restores the border and the rounding',
    !appearanceView.el.classList.contains('ws-no-border')
    && !appearanceView.el.classList.contains('ws-no-rounding'));
  emit({ type: 'view.removed', id: 330 });
}

/* A workspace's `decorate: false` is the umbrella over the border, shadow and
   groupbar: the window is drawn bare, while rounding stays its own rule. */
{
  const views = globalThis.__shell.views;
  const ws = globalThis.__shell.outputs
    .get(globalThis.__shell.activeOutput).workspace;
  emit({ type: 'config', layout: mode, workspaces: [
    { workspace: ws, decorate: false },
  ] });
  emit({ type: 'view.added', id: 331, title: 'bare', app_id: 'bare',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'view.focused', id: 331 });
  const bare = views.get(331);
  check('a workspace decorate rule removes the window border',
    bare.el.classList.contains('ws-no-border'));
  check('and leaves rounding to its own rule',
    !bare.el.classList.contains('ws-no-rounding'));
  check('so decorate alone does not square the client',
    !sent.some((m) => m.type === 'view.layout' && m.id === 331
      && m.square === true));
  emit({ type: 'config', layout: mode, workspaces: [] });
  check('removing the decorate rule restores the border',
    !bare.el.classList.contains('ws-no-border'));
  emit({ type: 'view.removed', id: 331 });
}

/* A workspace's `float_gaps` rule insets the work area floating windows are
   centred in — Hyprland's per-workspace rule, four sides already resolved by
   the compositor. */
{
  const ws = globalThis.__shell.outputs
    .get(globalThis.__shell.activeOutput).workspace;
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, workspaces: [
    { workspace: ws, float_gaps: { top: 30, right: 40, bottom: 50, left: 60 } },
  ] });
  emit({ type: 'view.added', id: 332, title: 'dialog', app_id: 'dialog',
    output: 'DP-1', min_width: 0, min_height: 0, floating: true,
    width: 300, height: 200 });
  const placed = globalThis.__shell.floatingForTest(332);
  /* The stub's .windows is the full 1920x1050, so the expected centre is the
     inset area's centre: 60 + (1820 - 300) / 2 and 30 + (970 - 200) / 2. */
  check('a workspace float_gaps rule insets floating placement',
    placed?.x === 60 + Math.round((1920 - 60 - 40 - 300) / 2)
    && placed?.y === 30 + Math.round((1050 - 30 - 50 - 200) / 2));
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, workspaces: [] });
  emit({ type: 'view.removed', id: 332 });
}

/* Moving a window animates: the tree is rebuilt from scratch on every relayout,
 * so there is no property change on a retained element for CSS to transition.
 * The window elements are retained, and get offset back to where they came from
 * so they slide into place. */
{
  const views = globalThis.__shell.views;
  /* And only once the hand has let go. A window is not animated toward a
     pointer that is still dragging it, so a drag left running by an earlier
     test — the delta cases above, in the layouts that have them — is a shell
     correctly declining to slide anything. The compositor ends a gesture on
     the button release; nothing else here does, so this stands in for it. */
  emit({ type: 'shell.command', command: 'layout.drag.end', args: [] });
  /* Must be a window that is actually on screen: earlier tests may have left a
     tabbed container showing only one of them, and a hidden window is skipped. */
  const entry = [...views].find(([, v]) => !v.el.hidden);
  const [id, view] = entry;
  const el = view.el;

  /* Report one position while the old layout is measured and another once the
     new one has landed — the difference a real layout engine would produce. */
  let call = 0;
  el.getBoundingClientRect = () => {
    call += 1;
    const left = call === 1 ? 400 : 0;
    return { left, top: 0, width: 800, height: 600, x: left, y: 0 };
  };

  harness.flipSnapshot = null;
  emit({ type: 'view.focused', id });

  check('a moved window is offset back to where it came from',
    harness.flipSnapshot?.get(id) === 'translate(400px, 0px)');
  check('and released to slide into place', el.style.transform === '');

  delete el.getBoundingClientRect;
}

/* Pressing the switch for the workspace you are already on goes back to the
 * one before it, so the same key toggles between two. */
{
  const outs = globalThis.__shell.outputs;
  const output = outs.get(globalThis.__shell.activeOutput);
  const home = output.workspace;
  const away = home === 4 ? 6 : 4;

  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(away)] });
  check('switching goes to the workspace asked for', output.workspace === away);

  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(away)] });
  check('asking again goes back where you came from', output.workspace === home);

  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(home)] });
  check('and again returns: the key is a toggle', output.workspace === away);

  /* The explicit command does the same without naming a workspace. */
  emit({ type: 'shell.command', command: 'workspace.back', args: [] });
  check('workspace.back goes to the previous one', output.workspace === home);

  /* Switching used to replace one set of windows with another between two
   * frames — the one moment here where nothing moves and everything changes.
   * The arrivals are faded in over IPC, because their contents are surfaces
   * the compositor draws and no stylesheet in the shell can touch them. */
  {
    /* `home` is where the windows are and `away` is empty, so the arrival is
       on the way back — leaving is the direction with nothing to fade. */
    const root = globalThis.__shell.workspaces.get(home);
    const onHome = new Set(globalThis.__shell.leafIdsForTest(root));

    emit({ type: 'shell.command', command: 'workspace.switch', args: [String(away)] });
    const mark = sent.length;
    emit({ type: 'shell.command', command: 'workspace.switch', args: [String(home)] });

    const faded = sent.slice(mark).filter((m) => m.type === 'view.opacity');
    check('switching workspace fades the arriving windows in', faded.length > 0);
    check('the fade starts from nothing', faded.some((m) => m.opacity === 0));
    check('and finishes fully opaque', faded.some((m) => m.opacity === 1));
    check('nothing off this workspace was faded',
      faded.every((m) => onHome.has(m.id)));
  }

  {
    /* Switching to a workspace with nothing on it fades nothing: there is
       nothing to arrive, and a stray opacity message would be sent to a window
       that is not on screen. */
    const empty = home === 7 ? 9 : 7;
    const mark = sent.length;
    emit({ type: 'shell.command', command: 'workspace.switch', args: [String(empty)] });
    check('an empty workspace fades nothing',
      !sent.slice(mark).some((m) => m.type === 'view.opacity'));
    emit({ type: 'shell.command', command: 'workspace.switch', args: [String(home)] });
  }

  /* A workspace with nothing before it does not move anywhere. */
  const fresh = home === 8 ? 7 : 8;
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(fresh)] });
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(fresh)] });
  check('a repeated switch never lands nowhere',
    output.workspace >= 1 && output.workspace <= 9);
}

/* workspace_auto_back_and_forth gates the same-workspace toggle. Absent is on,
 * for compatibility with what this shell has always done; false leaves a
 * repeated switch as a no-op while explicit workspace.back keeps working. */
{
  const outs = globalThis.__shell.outputs;
  const output = outs.get(globalThis.__shell.activeOutput);
  const base = output.workspace;
  const other = base === 2 ? 3 : 2;

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(other)] });
  check('default config switches to the workspace asked for',
    output.workspace === other);
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(other)] });
  check('default config toggles back to the previous workspace',
    output.workspace === base);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    workspace_auto_back_and_forth: true });
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(other)] });
  check('enabled config switches to the workspace asked for',
    output.workspace === other);
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(other)] });
  check('enabled config toggles back to the previous workspace',
    output.workspace === base);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    workspace_auto_back_and_forth: false });
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(other)] });
  check('disabled config still switches to the workspace asked for',
    output.workspace === other);
  const previousBeforeRepeat = output.previous;
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(other)] });
  check('disabled same-workspace switch is a no-op',
    output.workspace === other);
  check('and leaves the previous workspace history untouched',
    output.previous === previousBeforeRepeat);
  emit({ type: 'shell.command', command: 'workspace.back', args: [] });
  check('explicit previous still works while the toggle is disabled',
    output.workspace === base);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    'workspace-auto-back-and-forth': false });
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(other)] });
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(other)] });
  check('hyphenated config spelling disables the same-workspace toggle',
    output.workspace === other);
  emit({ type: 'shell.command', command: 'workspace.back', args: [] });
  check('explicit previous still works with the hyphenated spelling',
    output.workspace === base);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    workspace_auto_back_and_forth: true });
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(other)] });
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(other)] });
  check('reload turning the setting back on restores the toggle',
    output.workspace === base);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}

/* The thumb-button gestures step one workspace on or back, wrapping at the
 * edges — browser back/forward, but for the workspace strip. */
{
  const outs = globalThis.__shell.outputs;
  const output = outs.get(globalThis.__shell.activeOutput);
  const base = output.workspace;
  const next = base === 9 ? 1 : base + 1;
  const prev = base === 1 ? 9 : base - 1;

  emit({ type: 'shell.command', command: 'workspace.next', args: [] });
  check('next steps one workspace on', output.workspace === next);

  emit({ type: 'shell.command', command: 'workspace.prev', args: [] });
  check('prev steps back where you came from', output.workspace === base);

  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(base)] });
}
resetDesk();

/* Fullscreen is per workspace. Two monitors each showing something fullscreen
 * must not cancel each other — a single global made the second one silently
 * un-fullscreen the first. */
{
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
    { name: 'DP-3', x: 1920, y: 0, width: 1920, height: 1080,
      usable_x: 1920, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });

  const outs = globalThis.__shell.outputs;
  const [left, right] = [...outs.values()];
  const [leftName, rightName] = [...outs.keys()];
  outs.get(leftName).el.__rect = { left: 0, top: 0, width: 1920, height: 1080 };
  outs.get(rightName).el.__rect =
    { left: 1920, top: 0, width: 1920, height: 1080 };

  /* One window on each monitor. addView places by the *active* output, not by
     the hint, so the active one has to be moved between the two — the same way
     it moves when the user looks at the other screen. */
  const onLeft = 90, onRight = 91;

  emit({ type: 'shell.command', command: 'output.focus', args: ['left'] });
  emit({ type: 'view.added', id: onLeft, title: 'a', app_id: 'test',
    output: leftName, min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });

  emit({ type: 'shell.command', command: 'output.focus', args: ['right'] });
  emit({ type: 'view.added', id: onRight, title: 'b', app_id: 'test',
    output: rightName, min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });

  check('the two windows landed on different workspaces',
    left.workspace !== right.workspace);

  {
    /* Focus an output by name as well as by direction.
     *
     * A direction is right for a key — "the screen to my left" is what someone
     * means by pressing one, and it follows the monitors being rearranged. It
     * is wrong for anything driving the shell over IPC: the layout rects are
     * here and not there, so a caller that wants a named monitor has to guess
     * a direction and hope the two are side by side. scripts/bench-vkcube.sh
     * is the caller that made this concrete — placing a client on a chosen
     * screen is the whole of what its two-monitor scenarios do, and guessing
     * `right` on a desk with stacked monitors measures the wrong one while
     * reporting success. */
    /* Each leg starts from the other monitor, by direction, so that neither
       check can pass because focus happened to already be where it was asked
       to go — which is exactly what the second one did when it was written
       the obvious way, and it passed against a shell that ignored names
       entirely. */
    emit({ type: 'shell.command', command: 'output.focus', args: ['right'] });
    emit({ type: 'shell.command', command: 'output.focus', args: [leftName] });
    check('an output can be focused by name',
      globalThis.__shell.activeOutput === leftName);

    emit({ type: 'shell.command', command: 'output.focus', args: ['left'] });
    emit({ type: 'shell.command', command: 'output.focus', args: [rightName] });
    check('and by the other name, rather than only in one direction',
      globalThis.__shell.activeOutput === rightName);

    /* A name that is not a monitor must not be taken as one. It falls through
       to the direction path, which finds nothing that way and leaves focus
       where it was — rather than throwing, which would take the whole
       command loop down. */
    emit({ type: 'shell.command', command: 'output.focus', args: ['DP-99'] });
    check('an unknown name leaves focus alone',
      globalThis.__shell.activeOutput === rightName);

    /* Focusing the output that is already active still says so.
     *
     * setActiveOutput returns early on a move to where focus already is,
     * which is right for the pointer crossing it was written for and wrong
     * for a caller over IPC: the compositor's record of the active output is
     * written by nothing but this message and starts empty, so a caller
     * asking for the output the shell happened to start on waited for a
     * confirmation that never came. That is not hypothetical — it aborted
     * every two-monitor benchmark run at the first placement, before a single
     * measurement was taken. */
    {
      const before = sent.length;
      emit({ type: 'shell.command', command: 'output.focus', args: [rightName] });
      const announced = sent.slice(before)
        .filter((m) => m.type === 'output.active' && m.name === rightName);
      check('focusing the output already active still announces it',
        announced.length > 0);
    }
  }

  emit({ type: 'view.focused', id: onLeft });
  emit({ type: 'shell.command', command: 'window.fullscreen', args: [] });
  emit({ type: 'view.focused', id: onRight });
  emit({ type: 'shell.command', command: 'window.fullscreen', args: [] });

  const unset = sent.filter((m) =>
    m.type === 'view.fullscreen' && m.id === onLeft && !m.fullscreen);
  check('fullscreen on one monitor leaves the other alone', unset.length === 0);

  const set = sent.filter((m) => m.type === 'view.fullscreen' && m.fullscreen);
  check('both monitors report fullscreen',
    set.some((m) => m.id === onLeft) && set.some((m) => m.id === onRight));

  /* Put the workspaces back: a fullscreen window hides everything else on its
     workspace, which would silently starve any later test of a laid-out
     window to measure. */
  for (const id of [onLeft, onRight]) {
    emit({ type: 'view.focused', id });
    emit({ type: 'shell.command', command: 'window.fullscreen', args: [] });
    emit({ type: 'view.removed', id });
  }
}

/* What a client outside the shell is told about the workspaces, and what it can
 * ask for.
 *
 * The workspaces are the shell's — nothing else knows they exist — so
 * ext-workspace-v1 publishes an empty world until `workspace.list` arrives. An
 * external bar with no workspace buttons on it is this message never being
 * sent, which is what it was doing before. Runs on both monitors from the block
 * above, because which screen a workspace is on is half of what is published. */
{
  const outs = globalThis.__shell.outputs;
  const [leftName, rightName] = [...outs.keys()];
  const published = () => sent.filter((m) => m.type === 'workspace.list').at(-1);

  emit({ type: 'shell.command', command: 'output.focus', args: ['left'] });

  const list = published();
  check('the shell publishes its workspaces at all', !!list);

  const here = list?.workspaces
    .find((w) => Number(w.id) === outs.get(leftName).workspace);
  check('the workspace on screen is active', here?.active === true);
  check('and is in the group of the monitor showing it',
    here?.output === leftName);
  check('every workspace carries a name to draw',
    list?.workspaces.every((w) => typeof w.name === 'string' && w.name !== ''));
  check('the other monitor\'s workspace is published too',
    list?.workspaces.some((w) => w.output === rightName && w.active === true));

  /* Nothing changed, so nothing goes out. relayoutAll() runs once per mousemove
     of a divider drag, and a workspace list per mousemove is an external bar
     redrawn sixty times a second to say what it already said. */
  const quiet = sent.length;
  emit({ type: 'output.layout', outputs: [
    { name: leftName, x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
    { name: rightName, x: 1920, y: 0, width: 1920, height: 1080,
      usable_x: 1920, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
  check('an unchanged workspace set is not republished',
    !sent.slice(quiet).some((m) => m.type === 'workspace.list'));

  /* A bar clicking a workspace nobody is showing. */
  const free = [...Array(9).keys()].map((i) => i + 1)
    .find((n) => ![...outs.values()].some((o) => o.workspace === n));
  emit({ type: 'workspace.request', action: 'activate', id: String(free) });
  check('activating an unshown workspace brings it to the active monitor',
    outs.get(globalThis.__shell.activeOutput).workspace === free);
  check('and the list says so',
    published()?.workspaces.some((w) => Number(w.id) === free && w.active));

  /* Clicking one the other monitor is already showing goes to that monitor
     rather than making a second copy of it — and must not be read as the
     back-and-forth gesture, which would land somewhere else entirely. */
  const there = outs.get(rightName).workspace;
  emit({ type: 'workspace.request', action: 'activate', id: String(there) });
  check('activating a workspace shown elsewhere moves to that monitor',
    globalThis.__shell.activeOutput === rightName);
  check('and leaves it where it was',
    outs.get(rightName).workspace === there);

  /* Asked for again while it is the one on screen: still that workspace, not
     the one before it. */
  emit({ type: 'workspace.request', action: 'activate', id: String(there) });
  check('asking twice does not bounce off to the previous workspace',
    outs.get(rightName).workspace === there);

  /* A workspace nobody is showing still says which screen it belongs to, so a
     bar has somewhere to draw it. `free` was just left behind on the left
     monitor by the two activations above. */
  emit({ type: 'shell.command', command: 'output.focus', args: ['left'] });
  const home = published()?.workspaces.find((w) => Number(w.id) === free);
  check('a workspace that went off screen keeps the monitor it was on',
    home === undefined || home.output === leftName);

  emit({ type: 'workspace.request', action: 'create', output: leftName,
    name: 'external project' });
  const created = published()?.workspaces.find((w) => w.name === 'external project');
  check('ext-workspace create adds a named empty workspace',
    Number(created?.id) > 9 && created?.output === leftName);
  check('dynamic workspace names are included in session state',
    globalThis.__shell.sessionForTest.serialise().workspace_catalog
      .some((w) => String(w.id) === created?.id && w.name === 'external project'));

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, workspaces: [{
    workspace: Number(created?.id), output: leftName,
  }] });
  emit({ type: 'workspace.request', action: 'assign', id: created?.id,
    output: rightName });
  check('ext-workspace assign overrides the configured workspace home',
    outs.get(rightName).workspace === Number(created?.id));
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, workspaces: [] });
  emit({ type: 'workspace.request', action: 'activate', id: created?.id });
  check('ext-workspace activate focuses the output already showing it',
    globalThis.__shell.activeOutput === rightName);
  emit({ type: 'workspace.request', action: 'assign', id: created?.id,
    output: leftName });
  check('assigning an active workspace to another output exchanges them',
    outs.get(leftName).workspace === Number(created?.id));
  emit({ type: 'workspace.request', action: 'assign', id: created?.id,
    output: rightName });
  emit({ type: 'workspace.request', action: 'activate', id: String(there) });
  emit({ type: 'workspace.request', action: 'remove', id: created?.id });
  check('ext-workspace remove drops an inactive empty workspace',
    !published()?.workspaces.some((w) => w.id === created?.id));

  /* A monitor is always showing one workspace, so these remain no-ops. */
  const before = sent.length;
  emit({ type: 'workspace.request', action: 'remove', id: '1' });
  emit({ type: 'workspace.request', action: 'deactivate', id: '1' });
  check('a request this shell cannot honour changes nothing',
    !sent.slice(before).some((m) => m.type === 'workspace.list'));
}

/* Clipping: a window scrolled off the left of its output must be reported with
 * a clip rect covering only the part still on screen. Nothing stops the
 * compositor drawing the rest onto the monitor next door otherwise. */
{
  const views = globalThis.__shell.views;
  const target = [...views.keys()][0];
  views.get(target).viewport.__rect =
    { left: -400, top: 0, width: 800, height: 600 };
  views.get(target).box = null; // force a resend

  const before = sent.length;
  emit({ type: 'view.focused', id: target });

  const layout = sent.slice(before).reverse()
    .find((m) => m.type === 'view.layout' && m.id === target);
  check('off-screen window reports a clip', !!layout?.clip);
  const areaEl = [...globalThis.__shell.outputs.values()]
    .find((o) => o.workspace === globalThis.__shell.workspaceOfForTest(target))
    .windowsEl.getBoundingClientRect();
  const areaRight = areaEl.left + areaEl.width;
  const areaBottom = areaEl.top + areaEl.height;
  const pad = globalThis.__shell.edgeGapPxForTest(
    globalThis.__shell.workspaceOfForTest(target));
  /* The output edge, not the content edge: a window that overlaps the
     content box and extends past it — a scrolling column wider than the
     space left for it, a panned canvas window — is clipped by
     `.windows.scrolling { overflow: hidden }` at the border box in CSS, so
     the client must reach the monitor edge too. Stopping at the content
     edge left an edgeGapPx-wide strip of wallpaper at the screen edge. A
     window parked entirely in the edge gap is the opposite case, below. */
  const clipLeft = Math.max(-400, areaEl.left);
  const clipRight = Math.min(400, areaRight);
  check('clip starts at the output edge', layout?.clip?.x === clipLeft);
  check('clip covers only what is on screen',
    layout?.clip?.width === clipRight - clipLeft);
  const clipTop = Math.max(0, areaEl.top);
  const clipBottom = Math.min(600, areaBottom);
  check('clip stops at the output edges',
    layout?.clip?.y === clipTop && layout?.clip?.height === clipBottom - clipTop);

  /* Overflowing the right edge, symmetric to the left: the clip reaches
     the output's right edge with no edge-gap inset. */
  {
    const view = views.get(target);
    const rect = { left: areaRight - 400, top: areaEl.top + pad + 100,
      width: 800, height: 400 };
    view.viewport.__rect = rect;
    view.box = null;
    const at = sent.length;
    emit({ type: 'view.focused', id: target });
    const over = sent.slice(at).reverse()
      .find((m) => m.type === 'view.layout' && m.id === target);
    check('a window overflowing right clips to the output edge',
      over?.clip?.x === rect.left && over.clip.width === 400
      && over.clip.x + over.clip.width === areaRight);
  }

  /* Parked entirely in the edge gap, on either side: nothing of the
     client shows there, however wide the gap is — a column parked just
     past the content edge (which an outer gap still allows) must report
     no width at all, not the slice of padding it overlaps. */
  {
    const view = views.get(target);
    for (const rect of [
      { left: areaRight - pad, top: areaEl.top + pad + 100, width: 400, height: 400 },
      { left: areaEl.left + pad - 400, top: areaEl.top + pad + 100, width: 400, height: 400 },
    ]) {
      view.viewport.__rect = rect;
      view.box = null;
      const at = sent.length;
      emit({ type: 'view.focused', id: target });
      const parked = sent.slice(at).reverse()
        .find((m) => m.type === 'view.layout' && m.id === target);
      check('a window parked in the edge gap reports a clip of width 0',
        parked?.clip?.width === 0);
    }
  }

  /* And a window fully inside its output is not clipped down. */
  views.get(target).viewport.__rect =
    { left: 100, top: 100, width: 800, height: 600 };
  views.get(target).box = null;
  const mark = sent.length;
  emit({ type: 'view.focused', id: target });
  const full = sent.slice(mark).reverse()
    .find((m) => m.type === 'view.layout' && m.id === target);
  check('on-screen window clips to its whole self',
    full?.clip?.width === 800 && full?.clip?.height === 600);

  /* The frame is bounded the same way, and for a sharper reason than the
   * clip.
   *
   * `.desktop` is `overflow: hidden`, so the page never paints a border past
   * the edge of the monitor it is on — but getBoundingClientRect measures the
   * element rather than what was painted of it. The compositor takes that
   * rectangle and draws the shell's own pixels there above the windows, and on
   * the monitor next door those pixels are *its* desktop: dragging a window
   * off the right of DP-1 laid a strip of DP-3's window borders over DP-3's
   * windows. */
  {
    const view = views.get(target);
    /* Floating, because only a lifted window reports a frame at all — a tiled
       border falls in the gap between two windows, where no surface hides it
       and none has to be drawn again. */
    emit({ type: 'view.focused', id: target });
    emit({ type: 'shell.command', command: 'layout.float.toggle', args: [] });

    const area = measureOf(
      globalThis.__shell.outputs.get('DP-1').windowsEl ??
      globalThis.__shell.outputs.get('DP-1').el);
    const edge = area.left + area.width;

    view.el.__rect = { left: edge - 120, top: 0, width: 400, height: 300 };
    view.viewport.__rect = { left: edge - 118, top: 2, width: 396, height: 296 };
    view.box = null;
    const at = sent.length;
    emit({ type: 'view.focused', id: target });
    const over = sent.slice(at).reverse()
      .find((m) => m.type === 'view.layout' && m.id === target);

    check('a window overhanging the edge reports a frame', !!over?.frame);
    check('and the frame stops at the edge of its own output',
      over.frame.x + over.frame.width <= edge);
    check('while keeping the part that is on this monitor',
      over.frame.x === edge - 120 && over.frame.width === 120);

    /* Wholly past the edge: the shell paints none of it, so there is no frame
       to draw rather than one of zero width. */
    view.el.__rect = { left: edge + 200, top: 0, width: 400, height: 300 };
    view.box = null;
    const off = sent.length;
    emit({ type: 'view.focused', id: target });
    const gone = sent.slice(off).reverse()
      .find((m) => m.type === 'view.layout' && m.id === target);
    check('and a frame entirely on the next monitor is not reported',
      gone !== undefined && gone.frame === undefined);

    /* Put it back, floating and all: everything after this reads the same
       windows. */
    view.el.__rect = undefined;
    view.viewport.__rect = { left: 100, top: 100, width: 800, height: 600 };
    view.box = null;
    emit({ type: 'shell.command', command: 'layout.float.toggle', args: [] });
    emit({ type: 'view.focused', id: target });
  }

  /* Fullscreen tiled windows cover the entire `.windows` border box — CSS sets
   * `.desktop.has-fullscreen .windows { inset: 0; padding: 0; }` — so clipping
   * them against `windowsContentAreaOf` cropped `edgeGapPx` off every edge and
   * left an outline border of desktop around fullscreen games. Entering
   * fullscreen must also never send a pre-fullscreen tiled rectangle from
   * `cancelFlip` before `.fullscreen` has landed. */
  {
    const view = views.get(target);
    const outEl = [...globalThis.__shell.outputs.values()]
      .find((o) => o.workspace === globalThis.__shell.workspaceOfForTest(target))
      .windowsEl;
    const area = outEl.getBoundingClientRect();
    const tiledRect = { left: 10, top: 40, width: area.width - 20, height: area.height - 50 };
    const fullRect = { left: area.left, top: area.top, width: area.width, height: area.height };
    const origGetRect = view.viewport.getBoundingClientRect.bind(view.viewport);
    view.viewport.getBoundingClientRect = () =>
      view.el.classList.contains('fullscreen')
        ? { ...fullRect, x: fullRect.left, y: fullRect.top }
        : { ...tiledRect, x: tiledRect.left, y: tiledRect.top };
    view.box = null;

    const beforeFs = sent.length;
    emit({ type: 'shell.command', command: 'window.fullscreen.set',
      args: [String(target), '1'] });
    const fsLayouts = sent.slice(beforeFs)
      .filter((m) => m.type === 'view.layout' && m.id === target);
    const fsLast = fsLayouts.at(-1);

    check('fullscreen window never reports the pre-fullscreen tiled rectangle',
      fsLayouts.length > 0 && fsLayouts.every((m) =>
        m.width === fullRect.width && m.height === fullRect.height));
    check('fullscreen tiled window clips to the full output without edge-gap inset',
      fsLast?.clip?.x === fullRect.left && fsLast?.clip?.y === fullRect.top &&
      fsLast?.clip?.width === fullRect.width && fsLast?.clip?.height === fullRect.height);
    check('fullscreen window lifts above floating windows without lifting a border frame',
      fsLast?.floating === true && fsLast?.frame === undefined);
    if (mode === 'matrix') {
      check('fullscreen window in matrix drops slot tier classes',
        !view.el.classList.contains('primary') &&
        !view.el.classList.contains('slot') &&
        !view.el.classList.contains('stacked'));
    }

    emit({ type: 'shell.command', command: 'window.fullscreen.set',
      args: [String(target), '0'] });
    view.viewport.getBoundingClientRect = origGetRect;
    view.viewport.__rect = { left: 100, top: 100, width: 800, height: 600 };
    view.box = null;
    emit({ type: 'view.focused', id: target });
  }
}
resetDesk();

if (mode === 'scrolling') {
  /* Consume/expel round-trips, resize clamps and whole-column moves.
   * The block at 3513 only counts columns after
   * one consume and one expel; a count cannot see a window appended in the
   * wrong order, an expelled window handed its neighbour's width, focus left
   * on the window that stayed behind, or a column clamp drifting off
   * [0.1, 1] — so these pin order, widths, focus and the strip's scroll
   * offset rather than the count alone. */
  const sh = globalThis.__shell;
  const homeWs = sh.workspaceOfForTest(1) ?? 1;
  const A = 4601, B = 4602, C = 4603;

  emit({ type: 'shell.command', command: 'workspace.switch', args: ['44'] });
  for (const id of [A, B, C]) {
    emit({ type: 'view.added', id, title: `col ${id}`, app_id: 'scroll-roundtrip',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      width: 800, height: 600 });
  }

  const root44 = () => sh.workspaces.get(44);
  const leaf = (id, width) => ({ type: 'leaf', id, weight: 1, width });
  const stack = (width, children) => ({ type: 'split', dir: 'vertical',
    layout: 'split', active: 0, weight: 1, width, children });
  const plant44 = (children) => sh.workspaces.set(44, {
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children,
  });
  const colIds = (i) => {
    const c = root44().children[i];
    return c.type === 'leaf' ? `${c.id}` : c.children.map((k) => k.id).join(',');
  };
  const colW = (i) => root44().children[i].width;
  const focusedCls = (id) => sh.views.get(id)?.el.classList.contains('focused');
  const focus44 = (id) => emit({ type: 'view.focused', id });
  const cmd44 = (command, args = []) =>
    emit({ type: 'shell.command', command, args });

  /* --- consume then expel is a round trip, twice over --- */
  plant44([leaf(A, 1 / 2), leaf(B, 1 / 3), leaf(C, 2 / 3)]);

  focus44(A);
  cmd44('layout.consume');
  check('consume stacks the next column\'s window below the focused one',
    root44().children.length === 2 && root44().children[0].type === 'split'
    && colIds(0) === '4601,4602' && colIds(1) === '4603');
  check('and the new stack keeps the focused column\'s width', colW(0) === 1 / 2);

  focus44(B);
  cmd44('layout.expel');
  check('expelling the window consume took restores the three columns in order',
    root44().children.length === 3
    && root44().children.every((c) => c.type === 'leaf')
    && colIds(0) === '4601' && colIds(1) === '4602' && colIds(2) === '4603');
  /* Expel is the structural inverse, not a width one: the window gets the
   * width of the column it left (1/2), not the width it arrived with (1/3),
   * and the window that stayed behind collapses back to that same width. */
  check('and the expelled window takes its old column\'s width',
    colW(0) === 1 / 2 && colW(1) === 1 / 2 && colW(2) === 2 / 3);

  focus44(A);
  cmd44('layout.consume');
  focus44(B);
  cmd44('layout.expel');
  check('a second consume/expel round trip lands in the same place',
    root44().children.length === 3 && colIds(0) === '4601'
    && colIds(1) === '4602' && colIds(2) === '4603'
    && colW(0) === 1 / 2 && colW(1) === 1 / 2 && colW(2) === 2 / 3);

  /* Expelling the top window of a stack: it becomes its own column to the
   * right of the one it left, and focus stays on it — nobody else is asked
   * for, because the compositor already has it. */
  plant44([leaf(A, 1 / 2), leaf(B, 1 / 3), leaf(C, 2 / 3)]);
  focus44(A);
  cmd44('layout.consume');
  const expelAt = sent.length;
  cmd44('layout.expel');
  check('expelling the top window puts it in its own column to the right',
    root44().children.length === 3 && root44().children[0].type === 'leaf'
    && colIds(0) === '4602' && colIds(1) === '4601' && colIds(2) === '4603');
  check('and focus stays on the expelled window',
    sh.focusedIdForTest === A && focusedCls(A) && !focusedCls(B)
    && !sent.slice(expelAt).some((m) => m.type === 'view.focus' && m.id !== A));

  /* Consume from a stacked neighbour takes its first window only; the lone
   * window left behind collapses back to a plain column with the stack's width. */
  plant44([leaf(A, 1 / 2), stack(1 / 4, [leaf(B, 1 / 2), leaf(C, 1 / 2)])]);
  focus44(A);
  cmd44('layout.consume');
  check('consume from a stacked column takes its first window only',
    root44().children.length === 2 && colIds(0) === '4601,4602'
    && colIds(1) === '4603' && root44().children[1].type === 'leaf'
    && colW(1) === 1 / 4);

  /* That remainder is already a single leaf column; expelling it leaves it
   * in place rather than leaving an empty split for focus to step onto. */
  const emptyAt = sent.length;
  focus44(C);
  cmd44('layout.expel');
  check('expelling the last window of a column leaves its leaf in place',
    root44().children.length === 2 && root44().children[1].type === 'leaf'
    && colIds(1) === '4603' && colIds(0) === '4601,4602'
    && !sent.slice(emptyAt).some((m) => m.type === 'view.focus' && m.id !== C));
  check('and focus follows it into the new column',
    sh.focusedIdForTest === C && focusedCls(C));

  /* The two ends of the strip are no-ops, not errors: there is no next
   * column to consume on the right, and a lone window is already expelled. */
  plant44([leaf(A, 1 / 2), leaf(B, 1 / 2), leaf(C, 2 / 3)]);
  focus44(C);
  const endsSnap = JSON.stringify(root44());
  cmd44('layout.consume');
  check('consume on the last column does nothing', JSON.stringify(root44()) === endsSnap);
  cmd44('layout.expel');
  check('expel on a lone window does nothing', JSON.stringify(root44()) === endsSnap);

  /* The strip scrolls just enough to show the focused column in full. */
  const out44 = sh.outputs.get(sh.activeOutput);
  const strip44 = () => [...out44.windowsEl.children]
    .find((el) => el?.classList?.contains('strip')) ?? null;
  const stripWidths = () => (strip44()?.children ?? [])
    .filter((c) => c.classList.contains('column'))
    .map((c) => parseInt(c.style.width, 10));
  focus44(C);
  const [w0, w1, w2] = stripWidths();
  /* The stub reports a 1920-wide windows area and the fallback gap is 8px,
   * so the strip's area is 1904 — the same arithmetic the case at 4994 pins. */
  const areaW44 = out44.windowsEl.getBoundingClientRect().width - 16;
  const settledScroll = w0 + 8 + w1 + 8 + w2 - areaW44;
  check('the strip scrolls just enough to show the focused column',
    settledScroll > 0 && sh.scrollOffsetsForTest.get(44) === settledScroll);

  /* --- column resize clamps at both ends, by drag and by divider --- */
  focus44(A);
  for (let i = 0; i < 20; i++) {
    cmd44('layout.resize.delta', [String(A), '192', '0']);
  }
  check('repeated widening stops at a full-width column', colW(0) === 1);
  check('and the neighbour has not given anything up', colW(1) === 1 / 2);

  for (let i = 0; i < 40; i++) {
    cmd44('layout.resize.delta', [String(A), '-192', '0']);
  }
  check('repeated shrinking stops at the minimum column width', colW(0) === 0.1);

  /* The west edge: dragging the left edge left is a widening too, which is
   * the only way the first column can be grown from its left side at all. */
  plant44([leaf(A, 1 / 2), leaf(B, 1 / 2), leaf(C, 2 / 3)]);
  focus44(A);
  cmd44('layout.resize.delta', [String(A), '-192', '0', 'left']);
  check('pulling the left edge left widens the column',
    Math.abs(colW(0) - 0.6) < 1e-9);

  /* The divider between columns is a drag handle for the column on its
   * left only: the one on the right keeps its width however far it goes. */
  const divider44 = out44.windowsEl.querySelector('.divider');
  check('the strip draws a grabbable divider between columns', divider44 !== null);
  if (divider44) {
    const rightKept = colW(1);
    for (const fn of divider44.listeners.mousedown ?? []) {
      fn({ preventDefault() {}, stopPropagation() {},
        currentTarget: divider44, clientX: 100, clientY: 100 });
    }
    for (const fn of windowListeners.mousemove ?? []) {
      fn({ clientX: 100000, clientY: 100 });
    }
    check('dragging the divider right widens only the column on its left',
      colW(0) === 1 && colW(1) === rightKept);
    for (const fn of windowListeners.mouseup ?? []) {
      fn({ clientX: 100000, clientY: 100 });
    }
    check('and the drag ends clamped at full width', colW(0) === 1);
  }

  /* --- moving a window moves its column whole, not the window out of it --- */
  plant44([leaf(A, 1 / 2), stack(1 / 2, [leaf(B, 1), leaf(C, 1)])]);
  focus44(C);
  cmd44('window.move', ['left']);
  check('moving left carries the whole column, stack and all',
    root44().children.length === 2 && root44().children[0].type === 'split'
    && colIds(0) === '4602,4603' && colIds(1) === '4601');

  focus44(C);
  cmd44('window.move', ['up']);
  check('moving up inside a column swaps the windows but keeps the column',
    root44().children.length === 2 && colIds(0) === '4603,4602');


  for (const id of [A, B, C]) emit({ type: 'view.removed', id });
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(homeWs)] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}
resetDesk();

/* --- window title tooltips and accessible names (from title/tooltip suite) ---
 * The tabbed/stacked tab-strip cases from the monolith section are dropped with
 * tiling tab groups; what survives on every layout is the title a window itself
 * carries for hover tooltips and screen readers, kept in sync on view.props. */
{
  const sh = globalThis.__shell;
  emit({ type: 'view.added', id: 980, title: 'A very long document title that will not fit in a narrow titlebar',
    app_id: 'app-980', tag: null, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 400, height: 300 });
  emit({ type: 'view.added', id: 981, title: 'short', app_id: 'app-981', tag: null,
    output: 'DP-1', min_width: 0, min_height: 0, floating: false, width: 400, height: 300 });
  emit({ type: 'view.props', id: 980, title: 'Renamed — still far too long for one titlebar',
    app_id: 'app-980' });
  const renamed = sh.views.get(980);
  check('a renamed window carries the new title as its tooltip',
    renamed?.el?.title === 'Renamed — still far too long for one titlebar'
    && renamed?.el?.getAttribute?.('aria-label')
      === 'Renamed — still far too long for one titlebar');
  check('syncWindowTitle falls back to app_id when the title is empty',
    (() => {
      const v = sh.views.get(981);
      const prev = v.title;
      v.title = '';
      sh.syncWindowTitleForTest(v);
      const ok = v.el.title === v.app_id
        && v.el.getAttribute?.('aria-label') === v.app_id;
      v.title = prev;
      sh.syncWindowTitleForTest(v);
      return ok && v.el.title === prev;
    })());
  for (const id of [980, 981]) emit({ type: 'view.removed', id });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}
resetDesk();

/* ------------------------------------------------------------------------
 * Bar: more to show than fits, and the workspace pill lifecycle
 *
 * One marked block, appended, because this file is shared with work in
 * flight on other cards. Additions for t_e52aed13 live here and nowhere
 * else.
 *
 * The chrome is a strip of kept buttons — see syncButtons in bar.js — and
 * what it does with more items than room is a rule rather than an accident:
 * the strip draws a window of its items and exactly one carrier stands for
 * the rest, the item that has to stay visible is never the one clipped, and
 * the pills leave no node behind when a workspace goes. All of that is
 * checked here as DOM, because the DOM is the whole of what the bar
 * promises the rest of the shell.
 * --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const out = sh.outputs.get('DP-1');
  const relayout = (width = 1920, height = 1080) => emit({
    type: 'output.layout',
    outputs: [{
      name: 'DP-1', x: 0, y: 0, width, height,
      usable_x: 0, usable_y: 30, usable_width: width, usable_height: height - 30,
      scale: 1, transform: 'normal', modes: [], enabled: true,
    }],
  });
  const keysOf = (el) => el.children.map((b) => b.dataset.key);
  const carriersOf = (el) => el.children.filter((b) => b.classList.contains('overflow'));
  const buttonFor = (el, key) => el.children.find((b) => b.dataset.key === String(key));
  /* The entries a taskbar should be showing, in the order the bar builds
     them — the same two functions it builds them from, so this is the strip's
     own idea of its contents rather than the test's. */
  const taskbarKeys = (workspace) => sh.idsOfForTest(workspace)
    .filter((id) => sh.views.has(id)).map(String);
  /* Whether `drawn` is a contiguous run of `all`, starting somewhere: a
     window of the list, never a reordering of it. */
  const isWindowOf = (drawn, all) => {
    if (drawn.length === 0) return true;
    const at = all.indexOf(drawn[0]);
    return at >= 0 && drawn.every((key, i) => all[at + i] === key);
  };

  relayout();

  /* 1. More windows on a workspace than the taskbar has room for. */
  const opening = out.workspace;
  const crowd = [9401, 9402, 9403, 9404, 9405, 9406, 9407, 9408];
  for (const id of crowd) {
    emit({
      type: 'view.added', id,
      title: `a window whose title is long enough to crowd the bar ${id}`,
      app_id: `crowd${id}`, tag: null, output: out.name, min_width: 0,
      min_height: 0, floating: false, minimized: false, width: 640, height: 400,
    });
  }
  const all = taskbarKeys(opening);
  const drawn = keysOf(out.taskbarEl);
  const carriers = carriersOf(out.taskbarEl);
  check('a taskbar with more windows than room draws a window of them',
    drawn.length > 1 && drawn.length < all.length);
  check('and marks exactly one entry as the carrier for the rest',
    carriers.length === 1 && carriers[0].dataset.key === 'overflow');
  const carrier = carriers[0];
  check('the carrier says how many entries it stands for',
    /^\+\d+$/.test(carrier?.textContent ?? '')
    && Number(carrier.textContent.slice(1)) === all.length - (drawn.length - 1));
  check('every entry it does draw is one of the windows, in the bar\'s own order',
    isWindowOf(drawn.filter((key) => key !== 'overflow'), all));
  let wireBefore = sent.length;
  carrier?.click();
  check('the carrier is not a window: clicking it activates nothing',
    sent.length === wireBefore
    && !sent.slice(wireBefore).some((m) => m.type === 'view.focus'));

  /* The keyboard is on a window the strip had no room for. That one is never
     the one clipped — a taskbar that dropped it would stop saying where you
     are — and the carrier moves to whichever edge the dropped entries went
     off, so the count still sits where the missing titles are. */
  const shownBefore = new Set(drawn);
  const hiddenId = Number(all.find((key) => !shownBefore.has(key)));
  emit({ type: 'view.focused', id: hiddenId });
  const focusedDrawn = keysOf(out.taskbarEl);
  check('a focused window the strip had no room for is drawn anyway',
    Number.isFinite(hiddenId) && focusedDrawn.includes(String(hiddenId)));
  check('by sliding the window along, still one carrier and a run of the list in order',
    carriersOf(out.taskbarEl).length === 1
    && isWindowOf(focusedDrawn.filter((key) => key !== 'overflow'), all));
  const focusedShown = focusedDrawn.filter((key) => key !== 'overflow');
  check('the carrier sits after a window that starts at the first entry, and'
    + ' in front of one that lost entries off that edge too',
    focusedShown[0] === all[0]
      ? focusedDrawn[focusedDrawn.length - 1] === 'overflow'
      : focusedDrawn[0] === 'overflow');
  check('and exactly one entry is the focused entry, and it is that window',
    out.taskbarEl.children.filter((b) => b.classList.contains('focused')).length === 1
    && buttonFor(out.taskbarEl, hiddenId)?.classList.contains('focused'));

  for (const id of crowd) emit({ type: 'view.removed', id });
  check('with the crowd gone the carrier goes with it, and nothing stale',
    carriersOf(out.taskbarEl).length === 0
    && keysOf(out.taskbarEl).join(' ') === taskbarKeys(opening).join(' '));

  /* The tooltip (t_3b06edbf): the taskbar ellipsises at 16rem (shell.css),
     so a long title is reachable only by hover — syncButtons carries the
     full label in `title` as well as `aria-label`, the way the tab strip
     does (tiling.js). `label` is the full text: for a floating window it
     appends ", floating", and the tooltip saying so is correct. */
  relayout(3840, 2160);
  const longTitle = 'a taskbar title long enough to ellipsise well past sixteen rem';
  emit({
    type: 'view.added', id: 9410,
    title: longTitle,
    app_id: 'longtitle', tag: null, output: out.name, min_width: 0,
    min_height: 0, floating: false, minimized: false, width: 640, height: 400,
  });
  const longButton = buttonFor(out.taskbarEl, 9410);
  check('a taskbar button carries its full title as a tooltip, not only as aria-label',
    longButton !== undefined && longButton.title === longTitle
    && longButton.getAttribute('aria-label') === longTitle);
  emit({ type: 'view.props', id: 9410, title: 'renamed window', app_id: 'longtitle' });
  check('renaming the window retitles the tooltip with it',
    buttonFor(out.taskbarEl, 9410)?.title === 'renamed window');
  emit({ type: 'view.focused', id: 9410 });
  emit({ type: 'shell.command', command: 'layout.float.toggle' });
  check('and a floating window says so in its tooltip, as it does for a reader',
    buttonFor(out.taskbarEl, 9410)?.title === 'renamed window, floating');
  emit({ type: 'view.removed', id: 9410 });

  /* 2. A workspace added, renamed and removed leaves no node behind. The
     bar is given a wide output for this half: the point here is the pill's
     lifecycle, and a strip that is already clipping would hide the very
     nodes the check is about. Clipping is part 3's question. */
  relayout(3840, 2160);
  const pillKeys = () => keysOf(out.workspacesEl).filter((key) => key !== 'overflow');
  /* The workspaces the strip speaks for: the pills it draws plus the ones a
     carrier stands in for. Whether the strip has room is part 3's question;
     a lifecycle check asks instead whether every workspace is accounted for
     exactly once, so a bar carrying more modules — and therefore less strip,
     on a wider output where those modules appear — does not read as a lost
     node. */
  const pillsAccountedFor = () => pillKeys().length
    + carriersOf(out.workspacesEl).reduce(
      (n, b) => n + Number((b.textContent ?? '').replace(/\D+/g, '') || 0), 0);
  const activePill = buttonFor(out.workspacesEl, out.workspace);
  const pillsBefore = pillKeys().length;
  check('the pills all fit on a bar with room, one per workspace, and no carrier',
    activePill !== undefined && activePill.classList.contains('active')
    && pillsBefore === sh.workspaceCatalog.size
    && carriersOf(out.workspacesEl).length === 0);

  const made = [];
  for (let i = 0; i < 3; i++) {
    const had = new Set(sh.workspaceCatalog.keys());
    emit({ type: 'workspace.request', action: 'create', output: out.name });
    const added = [...sh.workspaceCatalog.keys()].filter((n) => !had.has(n));
    if (added.length === 1) made.push(added[0]);
  }
  check('three workspaces created from outside put three pills on the bar',
    made.length === 3 && pillKeys().length === pillsBefore + 3);
  check('one pill per workspace, with no node left over from a used position',
    new Set(pillKeys()).size === pillKeys().length
    && made.every((n) => buttonFor(out.workspacesEl, n) !== undefined));
  check('and the pill that was already there is still the same node',
    buttonFor(out.workspacesEl, out.workspace) === activePill);

  /* A rename is the same node with new text: rebuilding it would be an
     allocation and a rebound listener for a string. */
  const renamedPill = buttonFor(out.workspacesEl, made[0]);
  sh.workspaceCatalog.set(made[0], 'renamed project');
  relayout(3840, 2160);
  check('renaming a workspace repaints its own pill rather than a new one',
    buttonFor(out.workspacesEl, made[0]) === renamedPill
    && renamedPill.textContent === 'renamed project'
    && pillsAccountedFor() === sh.workspaceCatalog.size);

  emit({ type: 'workspace.request', action: 'remove', id: String(made[2]) });
  check('removing a workspace takes its pill out and leaves the rest alone',
    buttonFor(out.workspacesEl, made[2]) === undefined
    && pillKeys().length === pillsBefore + 2
    && buttonFor(out.workspacesEl, made[0]) === renamedPill);
  for (const n of [made[0], made[1]]) {
    emit({ type: 'workspace.request', action: 'remove', id: String(n) });
  }
  check('and the strip comes back to the number of workspaces it started with',
    made.every((n) => buttonFor(out.workspacesEl, n) === undefined)
    && pillKeys().length === pillsBefore);

  /* Seed extra workspaces so the pill strip overflows at 1920px regardless of
     how many workspaces earlier blocks left in the catalog. */
  for (let i = 0; i < 18; i++) {
    emit({ type: 'workspace.request', action: 'create', output: out.name });
  }

  /* 3. The same strip where it cannot hold them all. Same rule as the
     taskbar's: a window of pills and one carrier for the rest, and the pill
     of the workspace on screen is never one of the ones left out. */
  relayout();
  const pillCarriers = carriersOf(out.workspacesEl);
  const pillCarrier = pillCarriers[0];
  check('a strip with more workspaces than room marks exactly one carrier',
    pillCarriers.length === 1 && pillCarrier.dataset.key === 'overflow');
  check('the carrier and the pills drawn account for every workspace',
    /^\+\d+$/.test(pillCarrier?.textContent ?? '')
    && pillKeys().length + Number(pillCarrier.textContent.slice(1))
      === sh.workspaceCatalog.size);
  check('and the workspace on screen is one of the pills still drawn',
    pillKeys().includes(String(out.workspace)));

  /* 4. Exactly one pill is the one on screen, through a switch and back.
     Switched to from a clipped strip on purpose: the pill of the workspace
     arriving on screen is the one item the strip may never drop. */
  const activePills = () => out.workspacesEl.children
    .filter((b) => b.classList.contains('active'));
  const currentPills = () => out.workspacesEl.children
    .filter((b) => b.getAttribute('aria-current') === 'true');
  const target = [...sh.workspaceCatalog.keys()].pop();
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(target)] });
  check('a workspace switch leaves exactly one pill marked as the one on screen',
    out.workspace === target && activePills().length === 1
    && activePills()[0].dataset.key === String(target));
  check('and one pill carries the current state for a reader, the same one',
    currentPills().length === 1
    && currentPills()[0].dataset.key === String(target));
  emit({ type: 'shell.command', command: 'workspace.switch', args: [String(opening)] });
  check('and again on the way back, rather than a second one left behind',
    out.workspace === opening && activePills().length === 1
    && activePills()[0].dataset.key === String(opening)
    && currentPills().length === 1);
}

check('teardown clean', process.exitCode !== 1);
/* The shell's bar interval keeps Node's event loop alive; exit explicitly. */
process.exit(process.exitCode ?? 0);
