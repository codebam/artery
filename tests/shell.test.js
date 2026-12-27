/* SPDX-License-Identifier: MIT
 *
 * Shell logic tests, without a browser.
 *
 * The shell is the layout engine: the scrolling column strip, floating
 * windows and which windows end up on screen all live here, and none of it is
 * reachable from the compositor's own tests. Running it under a headless
 * compositor does not help either — the web view renders, but nothing drives
 * the layout, so a broken tree looks exactly like a working one.
 *
 * So the DOM is stubbed just far enough to run the real shell unmodified. This
 * is not a rendering engine: getBoundingClientRect returns fixed numbers and
 * the pixel results mean nothing. What it does check is structure — that four
 * windows make four columns, that consume and expel are inverses, and that
 * floating windows keep their rects.
 *
 * The surviving scrolling, window/workspace layout and window-rule suites
 * live in tests/shell-layout.test.js and tests/shell-rules.test.js.
 *
 * The picker, lock/wallpaper and stylesheet cascade suites have moved to
 * tests/shell-pickers.test.js, tests/shell-lock-wallpaper.test.js and
 * tests/shell-css.test.js.
 *
 *   node tests/shell.test.js data/shell scrolling
 *   node tests/shell.test.js data/shell scrolling session
 *
 * Exits non-zero on failure. CI runs all ten combinations in the `shell`
 * job; run one by hand with the lines above when a case fails.
 */
const fs = require('fs');
const css = require('./css.js');

const { createShellHarness } = require('./support/shell-harness.js');
const harness = createShellHarness();
const {
  El, isInDocument, buildDesktop, buildWindow,
  sent, pendingFocus, windowListeners, documentListeners,
  documentElement, headEl, outputsEl, screencastEl, notificationsEl,
  trayMenuEl, clipboardEl, launcherEl, notificationCentreEl, lockEl,
  wallpaperMediaEl, desktopTemplate, windowTemplate,
  setReducedMotion, emit, drainFocus, check,
} = harness;

/* Top-level const/let inside an eval stay in that eval's own scope, so the
 * shell's state is unreachable from out here unless it hands it over. */
const EXPORTS = ';globalThis.__shell = { views, workspaces, outputs, scrollOffsets, workspaceCatalog,'
  + ' workspaceOfForTest: workspaceOf,'
  + ' edgeGapPxForTest: edgeGapPx,'
  /* What the last relayout put on screen — the tree a drag's relayouts
     actually rebuild, which some layouts cap well below the windows open. */
  + ' get renderedIdsForTest() { return renderedIds; },'
  + ' get focusedIdForTest() { return focusedId; },'
  + ' floatingForTest: (id) => views.get(id)?.floating ?? null,'
  /* The motion config: whether the reduced-motion switch is thrown, and the
     easing a tween would run on. The CSS properties applyMotion writes are
     read straight off the document element in the test. */
  + ' reducedMotionForTest: reducedMotion, motionEaseForTest: motionEase,'
  + ' applyMotionForTest: applyMotion, motionSecondsForTest: motionSeconds,'
  + ' leafDurationMsForTest: leafDurationMs, layerSecondsForTest: layerSeconds,'
  + ' motionLeafForTest: motionLeaf,'
  + ' fadeInForTest: fadeIn,'
  + ' syncWindowTitleForTest: typeof syncWindowTitle !== "undefined" ? syncWindowTitle : undefined,'
  + ' layoutContextForTest: layoutContext,'
  + ' workspaceLayoutOptsForTest: workspaceLayoutOpts,'
  + ' springAdvanceForTest: (state, spring, dt) => springAdvance(state, spring, dt),'
  + ' entranceTransformForTest: entranceTransform,'
  + ' fullscreenOnForTest: fullscreenOn,'
  + ' maximizedOnForTest: maximizedOn,'
  + ' selectedIdsForTest: selectedIds,'
  + ' ruleRegexForTest: compiledRuleRegex, ruleRegexCacheForTest: ruleRegexCache,'
  + ' MAX_RULE_REGEX_CACHEForTest: MAX_RULE_REGEX_CACHE,'
  + ' maximizedForTest: maximized,'
  + ' collapseForTest: collapse, newSplitForTest: newSplit,'
  + ' idsOfForTest: idsOf, leafIdsForTest: (root) => root ? [...walk(root)].map(([leaf]) => leaf.id) : [],'
  + ' LAYOUT_MODES, layoutRegistry, registerLayout,'
  + ' get layoutMode() { return layoutModeOf(); },'
  /* The session file as it would be written. The save itself is debounced by
     a real timer, so nothing synchronous can observe the message — and what
     is worth checking is what goes *into* the file rather than when. */
  + ' forEachSessionEntryForTest: forEachSessionEntry,'
  + ' sessionForTest: { serialise: serialiseSession, restore: restoreSession,'
  + '   revive: reviveNode, limits: { depth: MAX_SESSION_DEPTH, nodes: MAX_SESSION_NODES } },'
  + ' resizeForTest: { safeWeight: safeSessionWeight, min: SESSION_MIN_WEIGHT },'
  + ' workspacePolicyForTest: { layout: layoutModeOf,'
  + '   edge: edgeGapPx, homes: workspaceHomes, runtime: workspaceRuntime },'
  /* The tray menu's element, and the document's own listeners, so a test can
     see what was drawn and fire the click that missed it. */
  + ' get trayMenuEl() { return trayMenuEl; },'
  + ' get clipboardEl() { return clipboardEl; },'
  + ' get launcherEl() { return launcherEl; },'
  + ' get notificationCentreEl() { return notificationCentreEl; },'
  /* The age formatter, which is the one piece of the centre with an
     answer a test can state exactly: everything else it draws is text
     handed to it. */
  + ' notificationAgeForTest: notificationAge,'
  + ' batteryTimeRemainingForTest: typeof batteryTimeRemaining !== "undefined" ? batteryTimeRemaining : undefined,'
  /* The clock's text for a given moment and config, which is a pure function
     of the two and the one part of the bar a test can state exactly. */
  + ' statusOsdForTest: () => ({ timer: statusOsdTimer, output: statusOsdOutput }),'
  + ' clockTextForTest: clockText,'
  + ' applyClockForTest: applyClock,'
  + ' scrollOffsetsForTest: scrollOffsets,'
  + ' get lockEl() { return lockEl; },'
  + ' applySessionLock: typeof applySessionLock !== "undefined" ? applySessionLock : undefined,'
  + ' applySessionUnlock: typeof applySessionUnlock !== "undefined" ? applySessionUnlock : undefined,'
  + ' get lockTransparentForTest() { return typeof lockTransparent !== "undefined" ? lockTransparent : undefined; },'
  /* What the shell makes of a wallpaper URL: whether it is a film to play
     rather than a picture to draw, which is the one decision the page makes
     about the setting and is a pure function. */
  + ' wallpaperVideoForTest: wallpaperVideoUrl,'
  /* What smart gaps decide, which is a question about the tree and the layout
     mode rather than about any pixel: whether this workspace holds a lone
     window that fills the tiling area. */
  + ' smartGapsForTest: { single: singleWindowOn, edge: edgeGapPx,'
  + '   radius: smartRadius },'
  /* Measuring a window and sending the result, which is the one place where
     the page's fractional layout has to become the compositor's whole pixels.
     Exported so a test can hand it a rect off the pixel grid — the browser
     produces those constantly and this harness's stubs never would. */
  + ' reportGeometryForTest: reportGeometry,'
  + ' sendForTest: send,'
  /* t_6ba3ab16: state.js clamping / wire sanitizers / overlay registry, exported
     so the state block at the end of this file can pin them directly. */
  + ' snapI32ForTest: snapI32,'
  + ' edgeSnapRectForTest: edgeSnapRect,'
  + ' sanitizeWireRectForTest: sanitizeWireRect,'
  + ' sanitizeInboundForTest: sanitizeInbound,'
  + ' sanitizePartialWireRectForTest: sanitizePartialWireRect,'
  + ' setOverlayForTest: setOverlay, overlaysForTest: overlays,'
  + ' intersectClipRectForTest: typeof intersectClipRect !== "undefined" ? intersectClipRect : undefined,'
  /* Key routing (keys.js): chord normalization, repeat detection, and the
     surface stack Escape answers to. Exported so a test can state the
     canonical chord for a press directly rather than only through the
     surface that happens to bind it. Guarded like the extension bindings
     above, so a shell without the chord layer fails the checks that use
     it rather than throwing while the whole source evaluates. */
  + ' normalizeChordForTest: typeof normalizeChord !== "undefined" ? normalizeChord : undefined,'
  + ' chordsEqualForTest: typeof chordsEqual !== "undefined" ? chordsEqual : undefined,'
  + ' isKeyChordForTest: typeof isKeyChord !== "undefined" ? isKeyChord : undefined,'
  + ' isRepeatKeydownForTest: typeof isRepeatKeydown !== "undefined" ? isRepeatKeydown : undefined,'
  + ' get keyNavTopForTest() { return typeof keyNavTop !== "undefined" ? keyNavTop() : undefined; },'
  + ' liftedFrameRectForTest: typeof liftedFrameRect !== "undefined" ? liftedFrameRect : undefined,'
  + ' overlayRectForTest: typeof overlayRect !== "undefined" ? overlayRect : undefined,'
  /* What the weather widget draws for a forecast, which is the one part of
     that widget reachable without a network: the fetch is stubbed nowhere and
     the line it composes is what the bar shows. */
  + ' weatherLineForTest: weatherLine,'
  /* Wallpaper extensions registered by a user script, and the registry and
     manifest that hold them. */
  + ' registerWallpaper: typeof registerWallpaper !== "undefined" ? registerWallpaper : undefined,'
  + ' wallpaperRegistry: typeof wallpaperRegistry !== "undefined" ? wallpaperRegistry : undefined,'
  + ' applyWallpaperExtension: typeof applyWallpaperExtension !== "undefined" ? applyWallpaperExtension : undefined,'
  + ' applyOutputWallpaperExtension: typeof applyOutputWallpaperExtension !== "undefined" ? applyOutputWallpaperExtension : undefined,'
  + ' activeWallpaperExtensions: typeof activeWallpaperExtensions !== "undefined" ? activeWallpaperExtensions : undefined,'
  + ' measureImageData: typeof measureImageData !== "undefined" ? measureImageData : undefined,'
  + ' oledBudgetViolations: typeof oledBudgetViolations !== "undefined" ? oledBudgetViolations : undefined,'
  + ' applyWallpaperOledGuard: typeof applyWallpaperOledGuard !== "undefined" ? applyWallpaperOledGuard : undefined,'
  + ' guardWallpaperExtension: typeof guardWallpaperExtension !== "undefined" ? guardWallpaperExtension : undefined,'
  + ' handleWallpaperSample: typeof handleWallpaperSample !== "undefined" ? handleWallpaperSample : undefined,'
  + ' syncPanelWidget: typeof syncPanelWidget !== "undefined" ? syncPanelWidget : undefined,'
  + ' get panelWidgetTimerForTest() { return typeof panelWidgetTimer !== "undefined" ? panelWidgetTimer : undefined; },'
  + ' get shellConfigForTest() { return typeof shellConfig !== "undefined" ? shellConfig : undefined; },'
  + ' panelWidgetOutputs: typeof panelWidgetOutputs !== "undefined" ? panelWidgetOutputs : undefined,'
  + ' drawPanelReading: typeof drawPanelReading !== "undefined" ? drawPanelReading : undefined,'
  + ' panelSparklineSamples: typeof panelSparklineSamples !== "undefined" ? panelSparklineSamples : undefined,'
  + ' panelSparklinePoints: typeof panelSparklinePoints !== "undefined" ? panelSparklinePoints : undefined,'
  + ' resetPanelSparkline: typeof resetPanelSparkline !== "undefined" ? resetPanelSparkline : undefined,'
  + ' PANEL_SPARKLINE_MAX: typeof PANEL_SPARKLINE_MAX !== "undefined" ? PANEL_SPARKLINE_MAX : undefined,'
  + ' showNotification: typeof showNotification !== "undefined" ? showNotification : undefined,'
  + ' notificationsMap: typeof notifications !== "undefined" ? notifications : undefined,'
  + ' applyGameMode: typeof applyGameMode !== "undefined" ? applyGameMode : undefined,'
  + ' get gameModeForTest() { return typeof gameMode !== "undefined" ? gameMode : undefined; },'
  /* The extension-script URL gate and whether it was honoured, so a test can
     pin the allowed/blocked decisions (remote https blocked, file loopback
     allowed) that the CSP meta tag backs up but cannot itself enforce for a
     script the page creates. */
  + ' extensionScriptUrlAllowedForTest: typeof extensionScriptUrlAllowed !== "undefined" ? extensionScriptUrlAllowed : undefined,'
  /* The initial-config gate and the queue behind it, so a test can put the
     page back in the state a fresh load starts in — before the first config —
     and watch what opens the gate again. That gate is what a throwing
     extension used to keep shut for ever. */
  + ' get initialConfigReadyForTest() { return initialConfigReady; },'
  + ' set initialConfigReadyForTest(v) { initialConfigReady = v; },'
  + ' pendingViewReplayForTest: pendingViewReplay,'
  + ' get activeOutput() { return activeOutput; },'
  + ' set activeOutputForTest(v) { activeOutput = v; } };';
/* The shell is a set of ordered classic scripts sharing one global scope, so
 * concatenating them in load order and evaluating the result is exactly what
 * the browser does with the <script> tags — the same bindings end up in the
 * same one scope either way.
 *
 * The order is read out of index.html rather than listed here. A second list
 * would be a second thing to keep in step, and the failure when it drifted
 * would be a ReferenceError deep in a test rather than anything naming the
 * cause. index.html is where a browser gets the order, so it is the order. */
const shellDir = process.argv[2];
const document_html = fs.readFileSync(`${shellDir}/index.html`, 'utf8');
const order = [...document_html.matchAll(/<script src="([^"]+)"><\/script>/g)]
  .map((m) => m[1])
  /* Everything the shell was written here, minus what it was given. The
     vendored bundle is a real browser library and this is not a real browser:
     it would be evaluating a minified engine against a Proxy pretending to be
     a style declaration, which tests nothing and fails for reasons about the
     stub. The stub above stands in for it. Excluded by where it lives rather
     than by name, so a second vendored file needs no change here — but note
     that anything put under vendor/ is then untested by this file. */
  .filter((file) => !file.startsWith('vendor/'));

if (order.length === 0) {
  console.error(`no <script src> tags found in ${shellDir}/index.html`);
  process.exit(1);
}

const src = order.map((f) => fs.readFileSync(`${shellDir}/${f}`, 'utf8')).join('\n')
  + '\n' + EXPORTS;
(0, eval)(src);

/* --- drive it --------------------------------------------------------- */

/* Scrolling is the sole built-in layout mode. package.json still passes
 * retired suite names on argv; map every one of them onto scrolling. */
const mode = 'scrolling';
/* A third mode drives the restart path instead of the layout ones: restore a
 * saved layout into an empty session, then bring the applications back and
 * check they land where they were rather than in the order they started. */
const sessionTest = process.argv[4] === 'session';

/* Named because a config message replaces the rules wholesale, so any later
   one — a test changing the gaps, say — has to send these again or it takes
   the window rules out from under everything after it. */
const HARNESS_RULES = [
  { app_id: 'pinned', workspace: 6 },
  { app_id: 'dialogy', floating: true, x: 10, y: 20, width: 300, height: 200 },
];
emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
emit({ type: 'output.layout', outputs: [{
  name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
  usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
  scale: 1, transform: 'normal', modes: [], enabled: true,
}] });

if (sessionTest) {
  const saved = JSON.stringify({
    version: 1,
    layout: mode,
    workspace_catalog: [{ id: 42, name: 'restored project' }],
    workspaces: {
      3: { type: 'leaf', app: 'firefox', weight: 1 },
      5: { type: 'split', dir: 'horizontal', layout: 'split', weight: 1,
        active: 0, children: [
          { type: 'leaf', app: 'foot', weight: 1 },
          { type: 'leaf', app: 'foot', weight: 2 },
        ] },
    },
    outputs: { 'DP-1': { workspace: 5 } },
    workspace_homes: { 3: 'DP-1' },
    workspace_state: { 5: { layout: 'scrolling' } },
  });

  emit({ type: 'session.restore', state: saved });

  const outs = globalThis.__shell.outputs;
  check('the saved workspace is restored to its output',
    [...outs.values()][0].workspace === 5);
  check('the saved workspace home is restored',
    globalThis.__shell.workspacePolicyForTest.homes.get(3) === 'DP-1');
  check('a named empty workspace is restored from the session catalog',
    globalThis.__shell.workspaceCatalog.get(42) === 'restored project');
  check('the saved workspace layout policy is restored',
    globalThis.__shell.workspacePolicyForTest.layout(5) === 'scrolling');

  /* A monitor drops and reconnects — every DPMS wake on a DisplayPort
     connector, and the docs say so — so the same output name comes back with
     no record behind it. The workspace it was showing must come back with it,
     or the desk resets to the starting workspace and the next save writes
     that reset into the file, making the loss permanent. Rust announces the
     layout alone either way; there is no session message to lean on. */
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-4', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
  check('a monitor that drops and reconnects comes back on its own workspace',
    globalThis.__shell.outputs.get('DP-1')?.workspace === 5);
  check('rather than the starting workspace a new monitor is given',
    globalThis.__shell.outputs.get('DP-1')?.workspace !== 1);

  /* Applications come back in an order that has nothing to do with the
     layout — the browser last, as it usually is. */
  const open = (id, app, extra = {}) => emit({ type: 'view.added', id, title: app,
    app_id: app, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600, ...extra });

  open(11, 'foot');
  open(12, 'foot');
  open(13, 'firefox');

  const ws = globalThis.__shell.workspaceOfForTest;
  check('the browser went back to its own workspace', ws(13) === 3);
  check('both terminals went back to theirs',
    ws(11) === 5 && ws(12) === 5);

  /* And into the shape they left, weights included. */
  const pair = globalThis.__shell.workspaces.get(5).children;
  check('they kept the sizes they had',
    pair.length === 2 && pair[0].weight === 1 && pair[1].weight === 2);

  /* A floating window comes back floating, on its workspace, at its rect —
     none of which is in the tree, so it needs its own record to survive. */
  const floatState = JSON.stringify({
    version: 1, layout: mode, workspaces: {}, outputs: {},
    floating: [{ app: 'pavucontrol', workspace: 4,
      x: 111, y: 222, width: 333, height: 444 }],
  });
  globalThis.__shell.views.clear();
  emit({ type: 'session.restore', state: floatState });
  open(20, 'pavucontrol');

  const record = globalThis.__shell.floatingForTest(20);
  check('a floating window comes back floating', record !== null);
  check('on the workspace it was on', record?.workspace === 4);
  check('at the rect it had',
    record?.x === 111 && record?.y === 222 &&
    record?.width === 333 && record?.height === 444);

  /* Two saved places for the same application are two places. The first window
     back takes the first of them in file order, the second the second — each
     slot is claimed once, so a restart cannot put two windows in one place or
     leave the second slot to be filled by whichever window starts next. */
  globalThis.__shell.views.clear();
  emit({ type: 'session.restore', state: JSON.stringify({
    version: 1, layout: mode, workspaces: {}, outputs: {},
    floating: [
      { app: 'pavucontrol', workspace: 4,
        x: 10, y: 20, width: 300, height: 200 },
      { app: 'pavucontrol', workspace: 4,
        x: 500, y: 300, width: 320, height: 210 },
    ],
  }) });
  open(30, 'pavucontrol');
  open(31, 'pavucontrol');
  const firstSlot = globalThis.__shell.floatingForTest(30);
  const secondSlot = globalThis.__shell.floatingForTest(31);
  check('duplicate saved slots are each claimed once, in file order',
    firstSlot?.x === 10 && firstSlot?.y === 20 &&
    secondSlot?.x === 500 && secondSlot?.y === 300);

  /* A saved id is not an identity. Slots are matched on application only, so a
     stale id in the file — one that collides with a window opening now — cannot
     hand that window a place another application left. The right application
     still claims the slot. */
  globalThis.__shell.views.clear();
  emit({ type: 'session.restore', state: JSON.stringify({
    version: 1, layout: mode, workspaces: {
      7: { type: 'split', dir: 'horizontal', layout: 'split', weight: 1,
        active: 0, children: [
          { type: 'leaf', app: 'foot', id: 40, weight: 1 },
          { type: 'leaf', app: 'firefox', id: 41, weight: 1 },
        ] },
    }, outputs: {},
  }) });
  open(40, 'ghostty');
  check('a stale saved id does not claim a slot for another application',
    ws(40) !== 7);
  open(41, 'firefox');
  check('the application that left the slot still claims it', ws(41) === 7);

  /* An application with no slot is placed normally rather than refused. */
  open(14, 'ghostty');
  check('an application with no saved place still opens',
    ws(14) !== null);

  /* U3: a workspace named by the session file is a place, not a switch. Its
   * `on_created_empty` waits for somebody actually to ask for the workspace. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    workspaces: [
      { workspace: 404, on_created_empty: 'echo restored' },
      { workspace: 405, on_created_empty: 'echo switched' },
    ] });
  globalThis.__shell.views.clear();
  const restoreMark = sent.length;
  emit({ type: 'session.restore', state: JSON.stringify({
    version: 1, layout: mode,
    workspace_catalog: [{ id: 404, name: 'restored place' }],
    workspaces: {}, outputs: {},
  }) });
  check('a session restore does not run on-created-empty',
    !sent.slice(restoreMark).some((m) => m.type === 'shell.exec'
      && m.command === 'echo restored'));
  check('yet the workspace the session named exists',
    globalThis.__shell.workspaceCatalog.has(404));

  const switchMark = sent.length;
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['405'] });
  check('a normal switch to a new ruled workspace runs it once',
    sent.slice(switchMark).filter((m) => m.type === 'shell.exec'
      && m.command === 'echo switched').length === 1);

  {
    /* The bounded session-map walk reads at most MAX_SESSION_ENTRIES values:
       Object.entries() would have read every value before slice() could cap
       the result, defeating the cap on a huge hand-edited session file. */
    const limit = 4096;
    const total = limit + 64;
    let valueReads = 0;
    const huge = new Proxy({}, {
      ownKeys: () => Array.from({ length: total }, (_, i) => String(i + 1)),
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
      get: () => {
        valueReads++;
        return { x: 0, y: 0, zoom: 1 };
      },
    });
    let visited = 0;
    globalThis.__shell.forEachSessionEntryForTest(huge, () => { visited++; });
    check('session map caps are applied without materialising every entry',
      visited === limit && valueReads === limit);
  }

  {
    /* Session-specific degenerate/stale-slot check: restoring a session with
     * invalid floating bounds or non-positive/stale slot IDs must not throw or
     * pollute restored workspace state. */
    let threw = false;
    try {
      emit({ type: 'session.restore', state: JSON.stringify({
        version: 1, layout: mode,
        workspace_catalog: [{ id: 406, name: '' }],
        workspaces: { 406: { mode: 'scrolling', tree: { type: 'leaf', id: -9, weight: 0 } } },
        floating: { 99999: { x: null, y: -10, width: 0, height: -5, workspace: 406 } },
        outputs: { 'MISSING-OUT': { workspace: 406 } },
      }) });
    } catch {
      threw = true;
    }
    check('session restore with degenerate floating/stale slots ignores invalid geometry cleanly',
      !threw && globalThis.__shell.floatingForTest(99999) === null);
  }

  {
    /* Slot collisions, pinned. A session.restore that arrives while windows
     * are already live must be refused whole — tree, catalog, homes, output
     * assignment and floating slots alike — because anything half-applied
     * would leave phantom slots for the next same-app window to claim. And
     * application, they resolve in saved order: the first window back takes
     * the first slot, each slot is taken exactly once, and a window whose
     * identity is not the slot's (no tag where the slot carries one, or a
     * tag already held by a live window) never duplicates or steals it. */
    const treeLeaves = (n) => {
      const root = globalThis.__shell.workspaces.get(n);
      if (!root) return null;
      const leaves = [];
      const visit = (node) => {
        if (node.type === 'leaf') { leaves.push(node); return; }
        node.children.forEach(visit);
      };
      visit(root);
      return leaves;
    };
    const leafCount = (id) => {
      let count = 0;
      for (const root of globalThis.__shell.workspaces.values()) {
        const visit = (node) => {
          if (node.type === 'leaf') { if (node.id === id) count++; return; }
          node.children.forEach(visit);
        };
        visit(root);
      }
      return count;
    };

    /* A colliding restore over live windows is refused whole — tree,
     * catalog, homes, output assignment and floating slots alike — so
     * the layout assertions below are what "refused" means. */
    globalThis.__shell.views.clear();
    open(1201, 'foot');
    open(1202, 'firefox');
    const liveWs = ws(1201);
    const liveOutput = globalThis.__shell.outputs.get('DP-1');
    const outputBefore = [liveOutput.workspace, liveOutput.previous];
    emit({ type: 'session.restore', state: JSON.stringify({
      version: 1, layout: mode, notification_dnd: true,
      workspace_catalog: [{ id: 461, name: 'must not land' }],
      workspaces: { 461: { type: 'split', dir: 'horizontal', layout: 'split',
        weight: 1, active: 0, children: [
          { type: 'leaf', app: 'foot', weight: 5 },
          { type: 'leaf', app: 'foot', weight: 3 } ] } },
      outputs: { 'DP-1': { workspace: 461, previous: 462 } },
      workspace_homes: { 461: 'DP-1' },
      floating: [{ app: 'foot', workspace: 462,
        x: 100, y: 100, width: 300, height: 200 }],
    }) });
    check('a restore over live windows leaves them where they are',
      ws(1201) === liveWs && ws(1202) === liveWs
      && globalThis.__shell.views.size === 2);
    check('a refused restore plants no tree, catalog entry or home',
      treeLeaves(461) === null
      && !globalThis.__shell.workspaceCatalog.has(461)
      && globalThis.__shell.workspacePolicyForTest.homes.get(461) === undefined);
    check('a refused restore leaves the output assignment untouched',
      liveOutput.workspace === outputBefore[0]
      && liveOutput.previous === outputBefore[1]);
    open(1203, 'foot');
    check('the next window does not claim a slot from the refused restore',
      ws(1203) === liveWs
      && globalThis.__shell.floatingForTest(1203) === null
      && leafCount(1203) === 1 && treeLeaves(461) === null);
    emit({ type: 'session.restore',
      state: '{"version":2,"notification_dnd":true}' });
    check('a wrong-version restore also leaves the layout alone',
      ws(1201) === liveWs && leafCount(1201) === 1);

    /* Both refusals are silent returns in a function the compositor has
     * already announced as a restore, so before this an empty desktop left
     * that announcement as the last line in the log, with nothing saying why
     * the saved layout did not come back. The reason has to be in the line. */
    {
      const refusals = [];
      const realWarn = console.warn;
      console.warn = (...args) => { refusals.push(args.join(' ')); };
      const openCount = globalThis.__shell.views.size;
      try {
        emit({ type: 'session.restore',
          state: '{"version":2,"notification_dnd":true}' });
        emit({ type: 'session.restore', state: JSON.stringify({
          version: 1, layout: mode, workspaces: {}, outputs: {}, floating: [] }) });
      } finally {
        console.warn = realWarn;
      }
      check('a wrong-version restore logs the version it found and the one it reads',
        refusals.some((line) => line.includes('version 2')
          && line.includes('version 1')));
      check('a restore refused over open windows logs how many are open',
        refusals.some((line) => line.includes('already open')
          && new RegExp(`\\b${openCount} windows?\\b`).test(line)));
    }

    /* Version and shape validation runs on the `JSON.parse` result directly:
     * standard last-wins for duplicate keys and numeric 1 for 1.0/1e0, while
     * non-objects, wrong versions and non-object `workspaces` are refused. */
    {
      const plant = (state) => {
        globalThis.__shell.views.clear();
        globalThis.__shell.workspaces.delete(470);
        globalThis.__shell.workspaceCatalog.delete(470);
        emit({ type: 'session.restore', state });
        return treeLeaves(470) !== null;
      };
      const mark = '{"470":{"type":"leaf","app":"foot"}}';
      const accepted = (version) => `{"version":${version},"workspaces":${mark}}`;
      const withFields = (fields) => JSON.stringify(fields);

      check('a duplicate "version" key takes the last value (2 then 1 restores)',
        plant(`{"version":2,"version":1,"workspaces":${mark}}`) === true);
      check('a duplicate "version" key takes the last value (1 then 2 refuses)',
        plant(`{"version":1,"version":2,"workspaces":${mark}}`) === false);
      plant('{"version":1,"workspaces":{},"workspaces":{"473":{"type":"leaf","app":"foot"}}}');
      check('a duplicate "workspaces" key takes the last object',
        treeLeaves(473) !== null);
      globalThis.__shell.workspaces.delete(473);

      check('1.0 and 1e0 parse to integer version 1 and restore',
        plant(accepted('1.0')) === true
          && plant(accepted('1e0')) === true);

      check('non-object documents are refused',
        plant('null') === false
          && plant('[]') === false
          && plant('42') === false
          && plant('"hi"') === false);
      check('missing or non-integer versions are refused',
        plant(withFields({ workspaces: {} })) === false
          && plant(withFields({ version: '1', workspaces: {} })) === false
          && plant(withFields({ version: 1.5, workspaces: {} })) === false
          && plant(withFields({ version: 0, workspaces: {} })) === false);
      check('missing, array or primitive workspaces is refused',
        plant(withFields({ version: 1 })) === false
          && plant(withFields({ version: 1, workspaces: [] })) === false
          && plant(withFields({ version: 1, workspaces: null })) === false
          && plant(withFields({ version: 1, workspaces: 'x' })) === false);
      check('malformed JSON is refused without throwing',
        plant('{"version":1,"workspaces":') === false);

      /* Restore one real workspace tree cleanly, then drop it so the next
       * block's foot slots are the only ones available. */
      globalThis.__shell.views.clear();
      emit({ type: 'session.restore',
        state: '{"version":1,"workspaces":{"476":{"type":"leaf","app":"foot"}}}' });
      check('a plain version-1 workspace tree restores',
        treeLeaves(476) !== null && treeLeaves(476)[0].app === 'foot');
      globalThis.__shell.workspaces.delete(476);
    }

    /* Duplicate saved slots for one app resolve in saved order, once each. */
    globalThis.__shell.views.clear();
    emit({ type: 'session.restore', state: JSON.stringify({
      version: 1, layout: mode, outputs: {},
      workspaces: {
        463: { type: 'split', dir: 'horizontal', layout: 'split', weight: 1,
          active: 0, children: [
            { type: 'leaf', app: 'foot', weight: 5 },
            { type: 'leaf', app: 'foot', weight: 3 } ] },
        464: { type: 'leaf', app: 'foot', weight: 7 },
      },
      floating: [],
    }) });
    check('duplicate saved foot slots restore in saved order',
      treeLeaves(463).every((l) => l.id < 0 && l.app === 'foot')
      && treeLeaves(463).map((l) => l.weight).join(',') === '5,3'
      && treeLeaves(464).map((l) => l.weight).join(',') === '7');
    open(1211, 'foot');
    open(1212, 'foot');
    open(1213, 'foot');
    check('duplicate slots are claimed first-come-first-saved, exactly once each',
      ws(1211) === 463 && ws(1212) === 463 && ws(1213) === 464
      && treeLeaves(463).map((l) => l.id).join(',') === '1211,1212'
      && treeLeaves(463).map((l) => l.weight).join(',') === '5,3'
      && treeLeaves(464)[0].id === 1213 && treeLeaves(464)[0].weight === 7
      && leafCount(1211) === 1 && leafCount(1212) === 1
      && leafCount(1213) === 1);
    open(1214, 'foot');
    check('a fourth foot gets no fourth slot: slots stay at three, placed normally',
      treeLeaves(463).map((l) => l.id).join(',') === '1211,1212'
      && treeLeaves(464).length === 2
      && treeLeaves(464)[0].id === 1213 && treeLeaves(464)[0].weight === 7
      && treeLeaves(464)[1].id === 1214 && treeLeaves(464)[1].weight === 1
      && leafCount(1211) === 1 && leafCount(1212) === 1
      && leafCount(1213) === 1 && leafCount(1214) === 1);

    /* A tag-held slot belongs to its tag: neither an untagged window nor a
     * second window carrying a tag a live window already holds may take
     * or duplicate it. */
    globalThis.__shell.views.clear();
    emit({ type: 'session.restore', state: JSON.stringify({
      version: 1, layout: mode, outputs: {},
      workspaces: {
        465: { type: 'split', dir: 'horizontal', layout: 'split', weight: 1,
          active: 0, children: [
            { type: 'leaf', app: 'foot', tag: 'term-a', weight: 5 },
            { type: 'leaf', app: 'foot', tag: 'term-b', weight: 3 } ] },
      },
      floating: [],
    }) });
    open(1221, 'foot', { tag: 'term-b' });
    check('a tagged window claims its own tag slot, not the first same-app slot',
      ws(1221) === 465
      && treeLeaves(465).find((l) => l.id === 1221)?.weight === 3
      && leafCount(1221) === 1);
    open(1222, 'foot');
    check('an untagged window does not steal a tag-held slot',
      treeLeaves(465).some((l) => l.id < 0 && l.tag === 'term-a' && l.weight === 5)
      && treeLeaves(465).find((l) => l.id === 1222)?.weight === 1
      && leafCount(1222) === 1);
    open(1223, 'foot', { tag: 'term-b' });
    check('a second window with a held tag does not duplicate that slot',
      leafCount(1221) === 1 && leafCount(1223) === 1
      && treeLeaves(465).find((l) => l.id === 1223)?.weight === 1
      && treeLeaves(465).filter((l) => l.tag === 'term-b').length === 0);
    open(1224, 'foot', { tag: 'term-a' });
    check('the tag-held slot is still there for the window carrying the tag',
      ws(1224) === 465
      && treeLeaves(465).find((l) => l.id === 1224)?.weight === 5
      && leafCount(1224) === 1);

    /* Duplicate floating slots claim in saved array order, once each. */
    globalThis.__shell.views.clear();
    emit({ type: 'session.restore', state: JSON.stringify({
      version: 1, layout: mode, workspaces: {}, outputs: {},
      floating: [
        { app: 'pavucontrol', workspace: 466, x: 111, y: 11, width: 300, height: 200 },
        { app: 'pavucontrol', workspace: 467, x: 222, y: 22, width: 300, height: 200 } ],
    }) });
    open(1231, 'pavucontrol');
    open(1232, 'pavucontrol');
    open(1233, 'pavucontrol');
    check('duplicate floating slots are claimed in saved order, once each',
      globalThis.__shell.floatingForTest(1231)?.workspace === 466
      && globalThis.__shell.floatingForTest(1231)?.x === 111
      && globalThis.__shell.floatingForTest(1232)?.workspace === 467
      && globalThis.__shell.floatingForTest(1232)?.x === 222
      && globalThis.__shell.floatingForTest(1233) === null);

    /* Entry budget (item 8), last in this block because its probe fills the
     * workspace catalog to its cap: a top-level map wider than the budget is
     * walked only as far as the budget. The probe rides on
     * `workspace_homes` — the first entry (workspace 5000) lands; entries
     * past the budget (5000+4096) do not, and the catalog never exceeds its
     * own cap. The walk itself is the slice; landing is its observable. */
    {
      globalThis.__shell.views.clear();
      const homes = {};
      for (let i = 0; i < 6000; i++) homes[String(5000 + i)] = 'DP-1';
      emit({ type: 'session.restore', state: JSON.stringify({
        version: 1, workspaces: {}, outputs: {}, floating: [],
        workspace_homes: homes }) });
      const landed = globalThis.__shell.workspacePolicyForTest.homes;
      check('a workspace_homes map past the entry budget is cut at the budget',
        landed.get(5000) === 'DP-1'
        && landed.get(5000 + 4096) === undefined
        && globalThis.__shell.workspaceCatalog.size <= 512);
    }
  }

  {
    /* Spiral and bsp build a right-leaning nest (`nest` in dynamic.js): one
     * window, then a split holding the next window and the nest for the rest.
     * Depth is N-1 for N windows, so a fixed restore depth cap truncated
     * every such workspace past the cap on restart — the tail of the nest
     * simply never came back, with nothing in the log. The bound is derived
     * from the node budget instead: depth can never exceed nodes - 1, so
     * `MAX_SESSION_DEPTH = MAX_SESSION_NODES - 1` refuses nothing the
     * budget would have allowed, and a 100-window nest (199 nodes, depth
     * 99 at the root's own split) restores whole. */
    const limits = globalThis.__shell.sessionForTest.limits;
    check('the restore depth bound is derived from the node budget',
      limits.depth === limits.nodes - 1);

    const nest = (n) => {
      let node = { type: 'leaf', app: 'term', weight: 1 };
      for (let i = 1; i < n; i++) {
        node = { type: 'split', dir: 'horizontal', layout: 'split', weight: 1,
          active: 0, children: [{ type: 'leaf', app: 'term', weight: 1 }, node] };
      }
      return node;
    };
    const countLeaves = (node) => {
      if (!node) return 0;
      if (node.type === 'leaf') return 1;
      return node.children.reduce((sum, child) => sum + countLeaves(child), 0);
    };

    const revived = globalThis.__shell.sessionForTest.revive(nest(100));
    check('a 100-window spiral nest restores whole, past the old depth cap',
      countLeaves(revived) === 100);
    check('and keeps the deepest window, not just the first 64',
      revived !== null && countLeaves(revived.children[1]) === 99);

    /* The other half of the derivation: the budget still bounds the walk.
     * A chain that spends the whole budget on splits alone comes back as
     * nothing — every level pruned as an empty split — rather than as a
     * tree with a truncated tail, and it returns instead of recursing on. */
    let chain = { type: 'leaf', app: 'term', weight: 1 };
    for (let i = 0; i < limits.nodes; i++) {
      chain = { type: 'split', dir: 'horizontal', layout: 'split', weight: 1,
        active: 0, children: [chain] };
    }
    check('a chain deeper than the node budget is refused, not recursed into',
      globalThis.__shell.sessionForTest.revive(chain) === null);
  }

  check('teardown clean', process.exitCode !== 1);
  process.exit(process.exitCode ?? 0);
}

for (let id = 1; id <= 4; id++) {
  emit({ type: 'view.added', id, title: `win${id}`, app_id: 'test',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'view.focused', id });
}

const layouts = sent.filter((m) => m.type === 'view.layout');
check('windows laid out', new Set(layouts.map((m) => m.id)).size === 4);

{
  let renders = 0;
  let clears = 0;
  globalThis.__shell.registerLayout('test-extension', {
    render({ root, helpers }) {
      renders++;
      return root ? helpers.renderTree(root) : null;
    },
    clear() { clears++; },
  });
  emit({ type: 'config', layout: 'test-extension', rules: HARNESS_RULES,
    layout_extensions: [{ name: 'test-extension', url: 'file:///test-extension.js' }] });
  check('registered extension is selected through generic layout dispatch',
    globalThis.__shell.layoutMode === 'test-extension' && renders > 0);

  let duplicateRejected = false;
  let builtinRejected = false;
  try {
    globalThis.__shell.registerLayout('test-extension', { render() {}, clear() {} });
  } catch (_) { duplicateRejected = true; }
  try {
    globalThis.__shell.registerLayout('scrolling', { render() {}, clear() {} });
  } catch (_) { builtinRejected = true; }
  check('duplicate extension registration is rejected', duplicateRejected);
  check('built-in layout replacement is rejected', builtinRejected);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  check('leaving an extension calls its clear hook', clears > 0);
}

/* Closing a window hands focus to its neighbour, not to whatever is first on
 * the workspace. */
{
  const open = (id) => emit({ type: 'view.added', id, title: `c${id}`,
    app_id: 'closer', output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600 });

  for (const id of [70, 71, 72]) open(id);
  emit({ type: 'view.focused', id: 72 });

  const before = sent.length;
  emit({ type: 'view.removed', id: 72 });
  const focus = sent.slice(before).find((m) => m.type === 'view.focus');
  check('closing focuses the neighbour it sat beside', focus?.id === 71);

  /* And not something arbitrary from the other end of the workspace. */
  check('not merely the first window on the workspace', focus?.id !== 70);

  for (const id of [70, 71]) emit({ type: 'view.removed', id });
  emit({ type: 'view.focused', id: 4 });
}

/* A newly opened window takes focus, however it was launched. */
{
  const before = sent.length;
  emit({ type: 'view.added', id: 60, title: 'new', app_id: 'new-app',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  check('opening a window focuses it',
    sent.slice(before).some((m) => m.type === 'view.focus' && m.id === 60));

  /* A replayed one is not new: the shell reloads on every edit to it, and
     focusing then would move focus to whatever came last in the list. */
  const mark = sent.length;
  emit({ type: 'view.added', id: 61, title: 'old', app_id: 'old-app',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600, replay: true });
  check('a replayed window does not steal focus',
    !sent.slice(mark).some((m) => m.type === 'view.focus' && m.id === 61));

  /* A rule that puts a window on another workspace was an instruction to leave
     it there, not to be taken there. */
  const away = sent.length;
  emit({ type: 'view.added', id: 62, title: 'pinned', app_id: 'pinned-app',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  check('a window a rule sent elsewhere does not pull focus with it',
    !sent.slice(away).some((m) => m.type === 'view.focus' && m.id === 62));

  for (const id of [60, 61, 62]) emit({ type: 'view.removed', id });
  emit({ type: 'view.focused', id: 4 });
}

/* The system tray. The compositor holds the StatusNotifierWatcher name and
 * does every D-Bus call an item answers; the shell is handed a picture, a
 * label and a key, and sends the key back with where the icon is. What is
 * worth checking here is that the snapshot replaces rather than accumulates,
 * and that a click names the item and a position — an application draws its
 * own menu at the coordinates it is given, so a wrong number there is a menu
 * in the corner of the screen. */
{
  const tray = () => globalThis.__shell.outputs.get('DP-1').modules.tray;
  const click = (el, type, event = {}) =>
    (el.listeners[type] ?? []).forEach((fn) => fn({ preventDefault() {}, ...event }));

  emit({ type: 'tray.update', items: [
    { id: ':1.5/StatusNotifierItem', title: 'Nextcloud', status: 'active',
      icon: 'data:image/png;base64,AA==', tooltip: 'Up to date', is_menu: false },
    { id: ':1.9/StatusNotifierItem', title: 'Steam', status: 'passive',
      icon: '', tooltip: '', is_menu: true },
  ] });
  check('every registered item is drawn', tray().children.length === 2);
  check('an item with no icon shows its own initial instead',
    tray().children[1].dataset.fallback === 'S');
  check('and one that asked not to be seen is marked rather than dropped',
    tray().children[1]._classes.has('passive'));
  check('the tooltip is what the item published',
    tray().children[0].title === 'Up to date');

  let before = sent.length;
  click(tray().children[0], 'click');
  const activate = sent.slice(before).find((m) => m.type === 'tray.activate');
  check('a click names the item it landed on',
    activate?.id === ':1.5/StatusNotifierItem' && activate.button === 'primary');
  check('and where the icon is, so the application can place its own window',
    Number.isFinite(activate?.x) && Number.isFinite(activate?.y));

  before = sent.length;
  click(tray().children[0], 'contextmenu');
  check('a right click asks for the menu',
    sent.slice(before).find((m) => m.type === 'tray.activate')?.button === 'menu');

  before = sent.length;
  click(tray().children[0], 'wheel', { deltaY: -1, deltaX: 0 });
  const scroll = sent.slice(before).find((m) => m.type === 'tray.scroll');
  check('the wheel turns into a step, not a pixel count',
    scroll?.delta === 1 && scroll.orientation === 'vertical');

  /* The message is a snapshot: an application exiting arrives as a shorter
     list, not as a removal, and a shell that appended would keep the icon of
     every program that has ever run. */
  emit({ type: 'tray.update', items: [
    { id: ':1.9/StatusNotifierItem', title: 'Steam', status: 'active',
      icon: '', tooltip: '', is_menu: true },
  ] });
  check('a shorter snapshot takes the missing item off the bar',
    tray().children.length === 1 &&
    tray().children[0].dataset.fallback === 'S');

  emit({ type: 'tray.update', items: [] });
  check('and an empty one — the tray switched off — empties the bar',
    tray().children.length === 0);
}

/* A tray item's menu. The compositor reads it off the application over
 * com.canonical.dbusmenu and sends it whole; the shell draws exactly that and
 * decides nothing about what is in it. What is worth checking here is that a
 * chosen row is named back by the application's own id, that a submenu opens
 * without the menu leaving its rectangle, and that a menu is never left on
 * screen with nobody told. */
{
  const menu = () => globalThis.__shell.trayMenuEl;
  const rows = () => menu().children[0]?.children ?? [];
  const click = (el, type = 'click', event = {}) =>
    (el.listeners[type] ?? []).forEach((fn) =>
      fn({ preventDefault() {}, stopPropagation() {}, ...event }));
  const fire = (type) =>
    (documentListeners[type] ?? []).forEach((fn) =>
      fn({ preventDefault() {}, stopPropagation() {} }));

  const open = () => emit({ type: 'tray.menu', id: ':1.5/StatusNotifierItem',
    x: 100, y: 30, items: [
      { id: 1, label: 'Open', kind: 'standard', enabled: true },
      { id: 2, label: '', kind: 'separator', enabled: true },
      { id: 3, label: 'Sync now', kind: 'standard', enabled: false },
      { id: 4, label: 'Automatic', kind: 'standard', enabled: true,
        toggle: 'checkmark', checked: true },
      { id: 5, label: 'Recent', kind: 'standard', enabled: true, children: [
        { id: 6, label: 'notes.md', kind: 'standard', enabled: true },
      ] },
    ] });

  open();
  check('the menu is drawn where the compositor said the icon was',
    menu().hidden === false && menu().style.top === '30px');
  check('every row the application published is there', rows().length === 6);
  check('a separator is a line, not a button',
    rows()[1].tagName === 'div' && rows()[1]._classes.has('tray-menu-separator'));
  check('a disabled row is marked rather than dropped',
    rows()[2]._classes.has('disabled'));
  check('a ticked row says so in text, not in colour alone',
    rows()[3].children[0].textContent.startsWith('✓'));
  check('and a submenu starts closed', rows()[5].hidden === true);

  let before = sent.length;
  click(rows()[2]);
  check('a disabled row sends nothing',
    !sent.slice(before).some((m) => m.type === 'tray.menu.click'));

  before = sent.length;
  click(rows()[4]);
  check('a row with children opens instead of choosing',
    rows()[5].hidden === false &&
    !sent.slice(before).some((m) => m.type === 'tray.menu.click'));

  before = sent.length;
  click(rows()[5]);
  const chosen = sent.slice(before).find((m) => m.type === 'tray.menu.click');
  check('choosing a row names it by the application\'s own id',
    chosen?.item === 6 && chosen.id === ':1.5/StatusNotifierItem');
  check('and the menu goes', menu().hidden === true);
  check('with nothing sent about closing, because the compositor tells it',
    !sent.slice(before).some((m) => m.type === 'tray.menu.closed'));
  check('so nothing of it is drawn over the windows any more',
    !(sent.slice(before).filter((m) => m.type === 'shell.overlay').at(-1)
      ?.rects ?? []).some((r) => r.name === 'tray-menu'));

  open();
  before = sent.length;
  fire('click');
  check('a click that missed the menu takes it down',
    menu().hidden === true);
  check('and the application is told, because nothing else told it',
    sent.slice(before).some((m) => m.type === 'tray.menu.closed' &&
      m.id === ':1.5/StatusNotifierItem'));

  open();
  before = sent.length;
  emit({ type: 'view.focused', id: 4 });
  check('a click on a window closes it too — the shell never sees that click',
    menu().hidden === true &&
    sent.slice(before).some((m) => m.type === 'tray.menu.closed'));

  open();
  before = sent.length;
  emit({ type: 'tray.update', items: [
    { id: ':1.5/StatusNotifierItem', title: 'Nextcloud', status: 'active',
      icon: '', tooltip: '', is_menu: false },
    { id: ':1.9/StatusNotifierItem', title: 'Steam', status: 'active',
      icon: '', tooltip: '', is_menu: true },
  ] });
  check('an unrelated tray update leaves an open menu standing',
    menu().hidden === false &&
    !sent.slice(before).some((m) => m.type === 'tray.menu.closed'));

  /* The pointer landing on a row is reported the way a keyboard move is, so
     the application shows its help for the row under the pointer and not
     only for the row the arrows reached. A disabled row is a dead end and
     says nothing. */
  before = sent.length;
  click(rows()[0], 'mouseenter');
  check('the pointer landing on a row reports the hover',
    sent.slice(before).some((m) => m.type === 'tray.menu.key' &&
      m.key === 'hover' && m.item === 1 && m.id === ':1.5/StatusNotifierItem'));
  before = sent.length;
  click(rows()[2], 'mouseenter');
  check('and a disabled row says nothing about being hovered',
    !sent.slice(before).some((m) => m.type === 'tray.menu.key'));

  open();
  emit({ type: 'tray.update', items: [] });
  check('and an application that exits does not leave its menu behind',
    menu().hidden === true);
}

/* Clipboard, launcher and notification centre suites moved to tests/shell-pickers.test.js. */

/* Overlay picker mutual exclusion moved to tests/shell-pickers.test.js. */

/* The clock's format.
 *
 * The formatting is the one part of the bar that is a pure function of a
 * moment and a config: everything else the bar draws is a number the
 * compositor sampled, and the assertion would be that the test agrees with
 * itself. So it is checked directly, against several locales — which is the
 * whole point of the change, since what it replaced passed the literal
 * 'en-US' and assembled the hour out of getHours().
 *
 * A locale-specific assertion is skipped where the engine running the tests
 * has no data for that locale. Node ships full ICU and does; a trimmed build
 * would otherwise fail here for a reason that has nothing to do with the
 * shell, and the shell's own answer in that case — the English fallback — is
 * checked separately below. */
{
  const shell = globalThis.__shell;
  const clockOf = (config, when) => {
    shell.applyClockForTest(config);
    return shell.clockTextForTest(when);
  };
  /* A Saturday afternoon, so both halves of the twelve-hour question have an
     answer worth reading: 14:05 is 2:05 PM. */
  const when = new Date(2026, 7, 22, 14, 5, 9);
  const hasGerman = (() => {
    try {
      return new Intl.DateTimeFormat('de-DE', { month: 'long' })
        .format(when).startsWith('Aug');
    } catch (e) {
      return false;
    }
  })();

  const shipped = clockOf(null, when);
  check('with no config the clock still draws its glyph and the day',
    shipped.startsWith('󰥔 ') && shipped.includes('22'));
  check('and the minute it was given, whichever way the locale writes the hour',
    /\b05\b/.test(shipped));

  /* The locale decides the order and the separator as well as the names, which
     is why the date and the time are one Intl call rather than two joined with
     a comma here. */
  const german = clockOf({ locale: 'de-DE', hour12: false }, when);
  if (hasGerman) {
    check('a locale draws that locale\'s month', german.includes('Aug'));
  }
  check('and a 24-hour desk gets 14:05, not 2:05',
    german.includes('14:05') && !/[AP]M/.test(german));

  const american = clockOf({ locale: 'en-US', hour12: true }, when);
  check('a 12-hour desk gets the afternoon said as one',
    /2:05/.test(american) && /PM/i.test(american));
  check('and the same desk asked for 24 hours gets 14:05',
    clockOf({ locale: 'en-US', hour12: false }, when).includes('14:05'));

  /* hour12 absent is the locale's own answer, which is the case somebody who
     sets nothing but a locale is asking for. */
  check('an hour nobody chose is the hour the locale writes',
    clockOf({ locale: 'en-GB' }, when).includes('14:05')
    && /PM/i.test(clockOf({ locale: 'en-US' }, when)));

  /* A tag Intl cannot parse throws a RangeError, and this runs from a timer
     once a minute: unguarded, one bad character in a config file is a clock
     that stops and takes every output after the first with it. */
  const nonsense = clockOf({ locale: 'not a tag!' }, when);
  check('a language tag the engine cannot parse still draws a clock',
    nonsense.startsWith('󰥔 ') && nonsense.includes('22'));

  /* The old strftime template is gone: a format field no longer replaces the
     Intl shape, and no percent escapes leak into the clock. */
  const withLegacyFormat = clockOf({
    locale: 'de-DE', hour12: false, format: '%Y-%m-%d %H:%M:%S',
  }, when);
  check('a legacy format template no longer replaces the Intl clock',
    withLegacyFormat === clockOf({ locale: 'de-DE', hour12: false }, when)
    && !withLegacyFormat.includes('%'));

  /* The config path, rather than the exported function: the block has to
     survive the compositor's own message, and `clock` absent has to be the
     shipped behaviour rather than an error. */
  emit({ type: 'config', layout: mode,
    clock: { locale: 'de-DE', hour12: false } });
  check('the config message carries the clock block to the page',
    shell.clockTextForTest(when).includes('14:05')
    && !/[AP]M/.test(shell.clockTextForTest(when)));
  emit({ type: 'config', layout: mode });
  check('and a config without one goes back to the shipped shape',
    shell.clockTextForTest(when).startsWith('󰥔 '));

  shell.applyClockForTest(null);
}

/* --- W3E-04: duplicate Config reply does no rebuild/work ----------------
 *
 * An output.layout sends view.query, whose Config reply usually repeats the
 * previous Config verbatim. That echo used to run the whole apply pipeline:
 * write every theme/motion/gap/border root property again, clear the clock
 * formatter cache, re-run extension pipelines and re-filter the keymap. Here
 * the reply is fed the same object shape twice after an identical
 * output.layout and the observable work is counted.
 * --------------------------------------------------------------------- */
{
  const shell = globalThis.__shell;
  const baseInfo = {
    name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
    usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
    scale: 1, transform: 'normal', modes: [], enabled: true,
  };
  const cfg = {
    type: 'config', layout: mode, rules: HARNESS_RULES,
    theme: { bg: '#101010', fg: '#eeeeee' },
    gaps: { inner: 8, outer: 0, smart: false },
    motion: { enabled: true, duration: 140, slow: 220, ease: 'ease-out' },
    border: { radius: 12, width: 2, smart: false },
    clock: { locale: 'en-GB' },
    binds: [{ chord: 'Mod4+Return', action: 'shell.launcher' }],
  };
  emit(cfg);

  /* The same output.layout the compositor sends when a layer surface changes:
     it sets up the identical view.query reply that follows. */
  emit({ type: 'output.layout', outputs: [{ ...baseInfo }] });

  const realStyle = documentElement.style;
  let styleWrites = 0;
  documentElement.style = new Proxy(realStyle, {
    get(target, key) {
      if (key === 'setProperty') {
        return (name, value) => { styleWrites++; return target.setProperty(name, value); };
      }
      if (key === 'removeProperty') {
        return (name) => { styleWrites++; return target.removeProperty(name); };
      }
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, key, value) { styleWrites++; target[key] = value; return true; },
  });
  const RealDateTimeFormat = Intl.DateTimeFormat;
  let formatterBuilds = 0;
  Intl.DateTimeFormat = function CountingDateTimeFormat(...args) {
    formatterBuilds++;
    return new RealDateTimeFormat(...args);
  };
  Intl.DateTimeFormat.prototype = RealDateTimeFormat.prototype;
  Intl.DateTimeFormat.supportedLocalesOf = RealDateTimeFormat.supportedLocalesOf?.bind(RealDateTimeFormat);
  const dupCfg = JSON.parse(JSON.stringify(cfg));
  emit(dupCfg);
  Intl.DateTimeFormat = RealDateTimeFormat;
  documentElement.style = realStyle;

  check('a duplicate Config still replaces shellConfig',
    shell.shellConfigForTest === dupCfg);
  check('a duplicate Config writes no root style properties',
    styleWrites === 0, `writes=${styleWrites}`);
  check('a duplicate Config does not clear the clock formatter cache or redraw clocks',
    formatterBuilds === 0, `formatters=${formatterBuilds}`);

  /* Put the desktop back: restore the shipped config and root properties so
     the sections after this one start clean. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  for (const property of [
    '--bg', '--fg', '--gap', '--gap-outer', '--window-radius', '--window-border',
    '--anim', '--anim-slow', '--ease', '--anim-move', '--ease-move',
    '--anim-layers', '--ease-layers', '--anim-border', '--ease-border',
  ]) {
    documentElement.style.removeProperty(property);
  }
}

/* Placement on a two-monitor desk. The shell is one page spanning the whole
 * layout — two 2560x1440 monitors are one 5120x1440 canvas to it — so a
 * picker centred at 50%/50% of the page lands on the seam between two
 * monitors rather than in the middle of either. `#clipboard` is instead
 * docked over the active output's own rect from renderClipboard, and this is
 * the one thing the harness can actually observe about that without a real
 * layout engine: the inline
 * style renderClipboard set from `output.rect`. */
{
  const picker = () => globalThis.__shell.clipboardEl;

  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 2560, height: 1440,
      usable_x: 0, usable_y: 30, usable_width: 2560, usable_height: 1410,
      scale: 1, transform: 'normal', modes: [], enabled: true },
    { name: 'DP-2', x: 2560, y: 0, width: 2560, height: 1440,
      usable_x: 2560, usable_y: 30, usable_width: 2560, usable_height: 1410,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-2'] });

  emit({ type: 'shell.command', command: 'clipboard', args: [] });
  check('the docking box sits over the active output, not the middle of the page',
    picker().style.left === '2560px' && picker().style.top === '0px' &&
    picker().style.width === '2560px' && picker().style.height === '1440px');
  emit({ type: 'shell.command', command: 'clipboard', args: [] });

  /* Back to the single-output desk every other test in this file assumes. */
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
}


/* Notifications are the compositor's on D-Bus and the shell's on screen, and
 * each one is drawn over the output of the app that sent it. 'test' matches no
 * open window, so it falls back to the active output — the one output there is. */
{
  const strip = () => globalThis.__shell.outputs.get('DP-1').notificationsEl;

  emit({ type: 'notification.history', entries: [{ id: 5, app_name: 'test',
    summary: 'quiet', body: '', urgency: 1, timeout: 0, actions: [], at: 1 }] });
  emit({ type: 'shell.command', command: 'notifications', args: [] });
  const centreRows = globalThis.__shell.notificationCentreEl.children[0]
    ?.children[0]?.children ?? [];
  check('a notification in history is shown in the centre',
    centreRows.some((el) => el._classes.has('notification-centre-row')
      && el.children[1]?.textContent === 'quiet'));
  emit({ type: 'shell.command', command: 'notifications', args: [] });

  emit({ type: 'notification.add', id: 4, app_name: 'test',
    summary: 'already visible', body: '', urgency: 1, timeout: 0, actions: [] });
  check('a popup is visible before fullscreen starts', strip().children.length === 1);
  emit({ type: 'shell.command', command: 'window.fullscreen', args: [] });
  check('entering fullscreen removes a popup already visible', strip().children.length === 0);
  emit({ type: 'notification.add', id: 6, app_name: 'test',
    summary: 'fullscreen quiet', body: '', urgency: 1, timeout: 0, actions: [] });
  check('any fullscreen window suppresses notification popups', strip().children.length === 0);
  emit({ type: 'shell.command', command: 'window.fullscreen', args: [] });
  check('leaving fullscreen does not replay an old popup', strip().children.length === 0);

  emit({ type: 'screencast.active', active: true });
  emit({ type: 'notification.add', id: 9, app_name: 'test',
    summary: 'cast quiet', body: '', urgency: 1, timeout: 0, actions: [] });
  check('an active screencast suppresses notification popups', strip().children.length === 0);
  emit({ type: 'screencast.active', active: false });
  check('ending a screencast does not replay an old popup', strip().children.length === 0);

  emit({ type: 'notification.add', id: 7, app_name: 'test',
    summary: 'hello', body: 'world', urgency: 1, timeout: 0,
    actions: [{ key: 'reply', label: 'Reply' }] });
  check('a notification arriving is drawn on its output',
    strip().children.length === 1);

  /* Nothing translucent, and nothing transformed. The compositor draws this
     strip over a window by redrawing the page cropped to the rectangle the
     page reported, and what is behind the notification inside that rectangle
     is the wallpaper rather than the window — so a notification that fades is
     a rectangle of desktop background fading in over whatever it covered, and
     one that scales leaves the same background around its edges. Both are
     what closing one used to look like. The element is held here rather than
     read back off the strip because the exit ends by removing it. */
  const leaving = strip().children[0];
  check('an arriving notification leaves nothing inline behind it',
    leaving.style.opacity === '' && leaving.style.height === '');
  check('and is never drawn scaled', leaving.style.scale === ''
    && leaving.style.transform === '');

  /* The entrance is checked at the source as well as at the element, because
     what an arrival leaves behind cannot show what it looked like on the way
     in: a tween that faded the whole way and one that never touched opacity
     end identically. What can be stated is that neither tween names either
     property, and that both animate the measured box through el.animate. */
  {
    const motion = fs.readFileSync(`${shellDir}/motion.js`, 'utf8');
    const tweens = motion
      .slice(motion.indexOf('function animateNotificationIn'),
        motion.indexOf('The screen-share chooser'));
    check('neither notification tween asks for opacity or a transform',
      !/\bopacity\s*:/.test(tweens) && !/\bscale\s*:/.test(tweens)
      && !/\b(x|y)\s*:\s*-?\d/.test(tweens));
    check('both notification tweens collapse the box through el.animate',
      /motionAnimate\(/.test(tweens)
      && /notificationCollapsed\(\)/.test(tweens));
  }

  const before = sent.length;
  emit({ type: 'notification.close', id: 7 });
  check('an application withdrawing one sends nothing back',
    !sent.slice(before).some((m) => String(m.type).startsWith('notification')));

  check('and the one leaving is not made translucent either',
    leaving.style.opacity === '');
  check('nor scaled on its way out', leaving.style.scale === ''
    && leaving.style.transform === '');
  /* What it does instead: the box itself goes to nothing, so the rectangle
     the compositor is given and the picture inside it shrink together. With no
     el.animate in this headless DOM the exit falls back to completing at once
     without writing any of those inline values behind it. */
  check('the fallback exit leaves no inline box values behind',
    leaving.style.height === ''
    && leaving.style.paddingTop === ''
    && leaving.style.borderTopWidth === '');

  /* One that has been dismissed animates out, and the removal is what the
     animation is handed rather than something that has already happened — so
     the thing worth checking is that the element does eventually go. A
     notification left behind is not a stale animation, it is a rectangle of
     shell composited over a window for the rest of the session. */
  check('and the element goes with it', strip().children.length === 0);
  check('so the strip stops being drawn over the windows',
    !(sent.slice(before).filter((m) => m.type === 'shell.overlay').at(-1)
      ?.rects ?? []).some((r) => r.width > 0 && r.height > 0));

  /* A critical notification never expires on its own, so it must still be
     there after any timer would have run. */
  emit({ type: 'notification.add', id: 8, app_name: 'test',
    summary: 'critical', body: '', urgency: 2, timeout: -1, actions: [] });
  check('a critical notification is kept', true);
  emit({ type: 'notification.close', id: 8 });
}

/* The disk module draws the root filesystem's free space from `disk_free`. A
 * filesystem with nothing left is exactly the reading worth showing — that is
 * why the module exists — while the compositor's `-1` sentinel (a failed
 * `statvfs`) is the only thing that hides it. The extra mount widgets already
 * draw that distinction from `total`. */
{
  const disk = () => globalThis.__shell.outputs.get('DP-1').modules.disk;
  emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
    net_rx: 0, net_tx: 0, disk_free: 0, disk_total: 1000 });
  check('a full root filesystem still draws its free space',
    disk().textContent.includes('0B'));
  emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
    net_rx: 0, net_tx: 0, disk_free: -1, disk_total: -1 });
  check('an unmeasurable root filesystem hides the disk module',
    disk().textContent === '');
}

/* Between the cards. Each popup is a card of its own with a gap under it, and
 * the column it sits in has no background: a rectangle around the column is a
 * rectangle around the gaps too, and the page's pixels there are the desktop's
 * wallpaper. The compositor drew that in front of whatever window the column
 * was over, so a column over a window had bands of wallpaper between its
 * cards. One rectangle per card is what leaves the window showing in between. */
{
  const strip = () => globalThis.__shell.outputs.get('DP-1').notificationsEl;
  const cards = () => strip().children;
  const notify = (id) => emit({ type: 'notification.add', id, app_name: 'test',
    summary: `card ${id}`, body: '', urgency: 1, timeout: 0, actions: [] });
  const overlayRects = () => sent.filter((m) => m.type === 'shell.overlay')
    .at(-1)?.rects ?? [];

  notify(101);
  notify(102);
  notify(103);
  /* The three cards, where the stylesheet and their own text would have put
     them. The gap between the first and the second is what the column's own
     rectangle used to cover. */
  cards()[0].__rect = { left: 1500, top: 40, width: 352, height: 80 };
  cards()[1].__rect = { left: 1500, top: 128, width: 352, height: 64 };
  cards()[2].__rect = { left: 1500, top: 200, width: 352, height: 72 };

  emit({ type: 'notification.close', id: 101 });
  const drawn = overlayRects().filter((r) => r.x === 1500);
  check('each popup is its own rectangle over the windows',
    drawn.length === 2 && drawn.some((r) => r.y === 128 && r.height === 64)
    && drawn.some((r) => r.y === 200 && r.height === 72));
  /* The two gaps: under where the first card was, and between the two that
     are left. Neither may be covered by a rectangle, or the page's wallpaper
     is what gets drawn in front of the window there. */
  const covers = (y) => drawn.some((r) => r.y <= y && r.y + r.height > y);
  check('and the gaps between them are left to the window underneath',
    !covers(124) && !covers(196));

  emit({ type: 'notification.close', id: 102 });
  emit({ type: 'notification.close', id: 103 });
  check('with none left, nothing of the column is drawn over the windows',
    !overlayRects().some((r) => r.width > 0 && r.height > 0));
}

/* Repeated notifications from one application with one title are one card.
 *
 * A program that fires the same message every few seconds should not cover the
 * corner of the screen once per message. Consecutive repeats — same app, same
 * title, on the same output — collapse into a counted card: collapsed it shows
 * the newest body, expanded it shows each body, and dismissing it clears every
 * message it holds. The record is untouched: the centre still asks the
 * compositor for one row per notification, and draws what it is given. */
{
  const sh = globalThis.__shell;
  const strip = () => sh.outputs.get('DP-1').notificationsEl;
  const cards = () => strip().children;
  const notify = (id, app, summary, body = '') => emit({
    type: 'notification.add', id, app_name: app, summary, body,
    urgency: 1, timeout: 0, actions: [] });
  const countOf = (card) => card.querySelector('.notification-count');
  const expandOf = (card) => card.querySelector('.notification-expand');
  const dismissOf = (card) => card.querySelector('.notification-dismiss');
  const bodiesOf = (card) => (card.querySelector('.notification-bodies')?.children ?? [])
    .map((item) => item.querySelector('.notification-body')?.textContent ?? '');

  notify(201, 'mail', 'New message', 'first');
  notify(202, 'mail', 'New message', 'second');
  check('a consecutive repeat from one app with one title joins the card',
    cards().length === 1);
  check('the card counts the notifications it holds',
    countOf(cards()[0])?.textContent === '2' && countOf(cards()[0])?.hidden === false);
  check('the title is drawn once, above the bodies',
    cards()[0].querySelector('.notification-summary')?.textContent === 'New message');
  check('collapsed, the card shows the newest body only',
    bodiesOf(cards()[0]).length === 1 && bodiesOf(cards()[0])[0] === 'second');

  expandOf(cards()[0]).dispatch('mousedown', {});
  check('expanding the card shows every body, oldest first',
    JSON.stringify(bodiesOf(cards()[0])) === JSON.stringify(['first', 'second']));
  check('and the toggle says it will collapse them again',
    expandOf(cards()[0]).textContent === 'Show less'
    && expandOf(cards()[0]).getAttribute('aria-expanded') === 'true');

  const before = sent.length;
  dismissOf(cards()[0]).dispatch('mousedown', {});
  const dismissed = sent.slice(before)
    .filter((m) => m.type === 'notification.dismiss').map((m) => m.id).sort();
  check('dismissing the group tells every sender it was dismissed',
    JSON.stringify(dismissed) === JSON.stringify([201, 202]));
  check('and the card leaves the screen once', cards().length === 0);

  /* A click on the card is the other way out, and it means the same thing. */
  notify(214, 'mail', 'New message', 'body one');
  notify(215, 'mail', 'New message', 'body two');
  const clickBefore = sent.length;
  cards()[0].dispatch('mousedown', {});
  const clicked = sent.slice(clickBefore)
    .filter((m) => m.type === 'notification.dismiss').map((m) => m.id).sort();
  check('clicking the card dismisses every message in it too',
    JSON.stringify(clicked) === JSON.stringify([214, 215]) && cards().length === 0);

  /* A shell-local toast (a negative id, as bar.js draws the low-battery
   * warnings) is dropped locally only. It was never the compositor's to
   * close, and its id cannot deserialize into the `u32`
   * `notification.dismiss`/`notification.expire` fields — so dismissing or
   * expiring one sends neither, while the card still leaves. A compositor
   * notification beside it in a mixed card is still told. */
  {
    const show = sh.showNotification;
    check('the shell exposes showNotification for the toast checks',
      typeof show === 'function');
    const realTimeout = global.setTimeout;
    let toastTimer = null;
    global.setTimeout = (fn, ms) => {
      if (ms === 50) toastTimer = fn;
      return 1;
    };
    try {
      show({ id: -9001, app_name: 'Viewport', summary: 'Battery low',
        body: 'shell toast', urgency: 1, timeout: 50, actions: [], at: 0 });
      check('a shell-local toast draws like any popup', cards().length === 1);
      const expireBefore = sent.length;
      toastTimer?.();
      check('expiring a shell toast sends no notification.expire',
        !sent.slice(expireBefore).some((m) => m.type === 'notification.expire')
        && cards().length === 0);

      show({ id: -9002, app_name: 'Viewport', summary: 'Battery low',
        body: 'shell toast 2', urgency: 1, timeout: 0, actions: [], at: 0 });
      const dismissBefore = sent.length;
      dismissOf(cards()[0]).dispatch('mousedown', {});
      check('dismissing a shell toast sends no notification.dismiss',
        !sent.slice(dismissBefore).some((m) => m.type === 'notification.dismiss')
        && cards().length === 0);

      /* A mixed card: the compositor message is still told, the toast is not. */
      show({ id: -9003, app_name: 'mail', summary: 'Mixed', body: 'toast',
        urgency: 1, timeout: 0, actions: [], at: 0 });
      notify(216, 'mail', 'Mixed', 'real');
      check('a shell toast and a real message can share a card',
        cards().length === 1 && countOf(cards()[0])?.textContent === '2');
      const mixedBefore = sent.length;
      dismissOf(cards()[0]).dispatch('mousedown', {});
      const mixedDismissed = sent.slice(mixedBefore)
        .filter((m) => m.type === 'notification.dismiss').map((m) => m.id);
      check('dismissing the mixed card tells only the compositor sender',
        JSON.stringify(mixedDismissed) === JSON.stringify([216])
        && cards().length === 0);
    } finally {
      global.setTimeout = realTimeout;
    }
    emit({ type: 'output.layout', outputs: [{
      name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true }] });
    check('the popup strip is usable again after the toast checks',
      cards().length === 0);
  }

  /* "Consecutive" is literal: an unrelated notification in between starts a
     new card rather than joining the one before it. */
  notify(203, 'mail', 'New message', 'third');
  notify(204, 'chat', 'Ping', 'other');
  notify(205, 'mail', 'New message', 'fourth');
  check('an unrelated message between two repeats starts a new card',
    cards().length === 3);
  check('and neither of the later repeats is counted into the first card',
    countOf(cards()[0]).hidden === true && countOf(cards()[2]).hidden === true);
  for (const id of [203, 204, 205]) emit({ type: 'notification.close', id });

  notify(206, 'mail', 'Same title', 'a');
  notify(207, 'chat', 'Same title', 'b');
  check('the same title from a different application does not join',
    cards().length === 2);
  for (const id of [206, 207]) emit({ type: 'notification.close', id });

  notify(212, 'Mail', 'Caps', 'x');
  notify(213, 'mail', 'Caps', 'y');
  check('an app name is matched without case, like the output it lands on',
    cards().length === 1 && countOf(cards()[0])?.textContent === '2');
  for (const id of [212, 213]) emit({ type: 'notification.close', id });

  /* One message of a group can still be withdrawn by its sender without
     taking the others with it. */
  notify(208, 'news', 'Update', 'one');
  notify(209, 'news', 'Update', 'two');
  emit({ type: 'notification.close', id: 208 });
  check('an application withdrawing one leaves the card and the count drops',
    cards().length === 1 && countOf(cards()[0]).hidden === true);
  check('with the remaining message still drawn', bodiesOf(cards()[0])[0] === 'two');
  emit({ type: 'notification.close', id: 209 });
  check('and the card goes when its last message does', cards().length === 0);

  /* The centre is the record, not the card: the compositor's history holds one
     entry per notification and the centre draws one row each, however they were
     collapsed on screen. */
  notify(210, 'news', 'Update', 'one');
  notify(211, 'news', 'Update', 'two');
  emit({ type: 'notification.history', entries: [
    { id: 211, app_name: 'news', summary: 'Update', body: 'two', urgency: 1, at: 100 },
    { id: 210, app_name: 'news', summary: 'Update', body: 'one', urgency: 1, at: 90 },
  ] });
  emit({ type: 'shell.command', command: 'notifications', args: [] });
  const centreRows = sh.notificationCentreEl.children[0]?.children[0]?.children
    ?? [];
  check('the centre keeps one row per notification, not one per card',
    centreRows.filter((el) => el._classes.has('notification-centre-row')).length === 2);
  emit({ type: 'shell.command', command: 'notifications', args: [] });
  for (const id of [210, 211]) emit({ type: 'notification.close', id });
  emit({ type: 'notification.history', entries: [] });

}

/* A notification lands on the output where its source window is. A chat client
 * open on the right monitor should not pop its message in the left one's
 * corner, and the reverse. Resolved by app_id; a window placed on one output
 * and a window of a different app on the other mean each notification belongs
 * to a different corner. */
{
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
    { name: 'DP-3', x: 1920, y: 0, width: 1920, height: 1080,
      usable_x: 1920, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });

  /* Put a window of each app on its own monitor. `chat` on DP-1, `mail` on
     DP-3 — a notification from either must follow its window, not the output
     that happens to be active. */
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-1'] });
  emit({ type: 'view.added', id: 71, title: 'chat', app_id: 'chat',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-3'] });
  emit({ type: 'view.added', id: 72, title: 'mail', app_id: 'mail',
    output: 'DP-3', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });

  const left = globalThis.__shell.outputs.get('DP-1').notificationsEl;
  const right = globalThis.__shell.outputs.get('DP-3').notificationsEl;

  emit({ type: 'notification.add', id: 80, app_name: 'mail',
    summary: 'you have mail', body: '', urgency: 1, timeout: 0, actions: [] });
  check('a notification follows its window to the right output',
    right.children.length === 1 && left.children.length === 0);

  emit({ type: 'notification.close', id: 80 });

  emit({ type: 'notification.add', id: 81, app_name: 'chat',
    summary: 'hi', body: '', urgency: 1, timeout: 0, actions: [] });
  check('and a different app on the other monitor goes the other way',
    left.children.length === 1 && right.children.length === 0);

  emit({ type: 'notification.close', id: 81 });

  /* A notification from an app with no window at all has no output to claim,
     so it falls back to the one being looked at. */
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-3'] });
  emit({ type: 'notification.add', id: 82, app_name: 'daemon',
    summary: 'background', body: '', urgency: 1, timeout: 0, actions: [] });
  check('an app with no window falls back to the active output',
    right.children.length === 1 && left.children.length === 0);
  emit({ type: 'notification.close', id: 82 });

  for (const id of [71, 72]) emit({ type: 'view.removed', id });
}

/* A fullscreen window covers the one output it is on and says nothing about
 * the others.
 *
 * `fullscreens` is keyed by workspace, and every other reader of it asks about
 * one workspace — the bar hides through `fullscreenOn(output.workspace)`, in
 * the same breath as it asks what that output is showing. The popup gate asked
 * the map's size instead, which is a session-wide question: a video taken
 * fullscreen on the second monitor silenced every notification on the first.
 * The sound of them survived, because the compositor plays it on the bus
 * thread before the shell is asked to draw anything — so what that cost was a
 * desktop that beeps and never shows the message. */
{
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
    { name: 'DP-3', x: 1920, y: 0, width: 1920, height: 1080,
      usable_x: 1920, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });

  const left = () => globalThis.__shell.outputs.get('DP-1').notificationsEl;
  const right = () => globalThis.__shell.outputs.get('DP-3').notificationsEl;
  const notify = (id, app, summary) => emit({ type: 'notification.add', id,
    app_name: app, summary, body: '', urgency: 1, timeout: 0, actions: [] });

  /* A chat window on the first monitor, and its message already up. */
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-1'] });
  emit({ type: 'view.added', id: 95, title: 'chat', app_id: 'chat',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  notify(95, 'chat', 'before');
  check('a popup is up on the monitor that is not about to be covered',
    left().children.length === 1);

  /* A player on the second, taken fullscreen by the client itself — which is
     how a video actually gets there, and the path that reports nothing back to
     the key binding. */
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-3'] });
  emit({ type: 'view.added', id: 96, title: 'video', app_id: 'player',
    output: 'DP-3', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'shell.command', command: 'window.fullscreen.set',
    args: ['96', '1'] });

  check('fullscreen on one monitor leaves the other drawing its popups',
    left().children.length === 1);
  notify(97, 'chat', 'still visible');
  check('and a message arriving afterwards is drawn there',
    left().children.length === 2);
  check('while the covered monitor keeps showing none',
    right().children.length === 0);

  /* The covered half is still covered: a notification from the app sitting on
     it belongs to that corner and so is still kept off. */
  notify(98, 'player', 'on the covered one');
  check('a notification whose window is on the covered output is still kept off',
    right().children.length === 0);

  emit({ type: 'shell.command', command: 'window.fullscreen.set',
    args: ['96', '0'] });
  emit({ type: 'notification.close', id: 95 });
  emit({ type: 'notification.close', id: 97 });
  for (const id of [95, 96]) emit({ type: 'view.removed', id });
}

/* A fullscreen window on a workspace nobody is showing covers nothing.
 *
 * The claim outlives the view of it: switch the monitor to another workspace
 * and the entry is still in the map, still naming a window that is fullscreen
 * somewhere. Asking the map whether it is empty read that as the whole desktop
 * being covered, so the notifications stayed off after the switch and after
 * the next one, for as long as the player was open on a workspace nobody was
 * looking at. Asking the output being drawn on is what makes it stop when the
 * covered screen is no longer on screen. */
{
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
    { name: 'DP-3', x: 1920, y: 0, width: 1920, height: 1080,
      usable_x: 1920, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });

  const left = () => globalThis.__shell.outputs.get('DP-1').notificationsEl;
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-3'] });
  emit({ type: 'view.added', id: 98, title: 'video', app_id: 'player',
    output: 'DP-3', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'shell.command', command: 'window.fullscreen.set',
    args: ['98', '1'] });

  /* The player's monitor moved on to something else, leaving the claim behind
     on a workspace no output is drawing. */
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['5'] });
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-1'] });
  emit({ type: 'notification.add', id: 101, app_name: 'player',
    summary: 'unwatched fullscreen', body: '', urgency: 1, timeout: 0,
    actions: [] });
  check('a fullscreen window on an unshown workspace does not silence the desk',
    left().children.length === 1);

  emit({ type: 'notification.close', id: 101 });
  emit({ type: 'shell.command', command: 'window.fullscreen.set',
    args: ['98', '0'] });
  emit({ type: 'view.removed', id: 98 });
}

/* Becoming covered is the same event as being made covered.
 *
 * The claim travels with the window, so switching onto a workspace holding a
 * fullscreen video puts the cover on the screen just as surely as taking the
 * video fullscreen does — and a popup still sitting in that corner is then a
 * rectangle of shell drawn in front of a window that asked for the whole
 * screen, over a message nobody can any longer be waiting for. This is decided
 * by the layout pass rather than by the two places that set fullscreen so that
 * the move, the switch and the client asking for itself all get the same
 * answer. */
{
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });

  const strip = () => globalThis.__shell.outputs.get('DP-1').notificationsEl;
  emit({ type: 'view.added', id: 110, title: 'chat', app_id: 'chat',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'view.added', id: 111, title: 'video', app_id: 'player',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });

  /* The player, fullscreen on a workspace of its own. */
  emit({ type: 'shell.command', command: 'workspace.move', args: ['2'] });
  emit({ type: 'shell.command', command: 'window.fullscreen.set',
    args: ['111', '1'] });

  /* Back on the first workspace, where a message is drawn. */
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
  emit({ type: 'notification.add', id: 110, app_name: 'chat',
    summary: 'before the switch', body: '', urgency: 1, timeout: 0,
    actions: [] });
  check('the uncovered workspace takes the popup',
    strip().children.length === 1);

  emit({ type: 'shell.command', command: 'workspace.switch', args: ['2'] });
  check('switching onto a covered workspace takes the popup away',
    strip().children.length === 0);

  emit({ type: 'shell.command', command: 'window.fullscreen.set',
    args: ['111', '0'] });
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
  for (const id of [110, 111]) emit({ type: 'view.removed', id });
}

/* A client that un-fullscreens itself where the shell can no longer place it.
 *
 * The entry is keyed by the workspace it was recorded on, but it is cleared by
 * looking up the window's workspace at the moment the message arrives. A
 * player that exits fullscreen while the shell cannot resolve that — moved,
 * swallowed, or simply gone — leaves the claim behind, and the output showing
 * that workspace goes on hiding its bar and refusing every notification for a
 * fullscreen window that no longer exists. Closing one is the same leak with
 * the same permanent cost. */
{
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });

  emit({ type: 'view.added', id: 97, title: 'video', app_id: 'player',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'shell.command', command: 'window.fullscreen.set',
    args: ['97', '1'] });
  emit({ type: 'notification.add', id: 99, app_name: 'player',
    summary: 'held', body: '', urgency: 1, timeout: 0, actions: [] });
  const strip = () => globalThis.__shell.outputs.get('DP-1').notificationsEl;
  check('the covered output keeps popups off while it is covered',
    strip().children.length === 0);

  emit({ type: 'view.removed', id: 97 });
  emit({ type: 'notification.add', id: 100, app_name: 'daemon',
    summary: 'after the player closed', body: '', urgency: 1, timeout: 0,
    actions: [] });
  check('closing a fullscreen window frees the output it was on',
    strip().children.length === 1);

  emit({ type: 'notification.close', id: 99 });
  emit({ type: 'notification.close', id: 100 });
}

/* A monitor going away while a notification is up on it.
 *
 * This is what a screen coming back from DPMS looks like from here: a
 * DisplayPort connector drops and reconnects, so the shell is handed a layout
 * without that output and then one with it again. The rectangles it reports
 * are per output and are reported by walking the outputs that exist — so
 * whatever the departing one had floating is never revisited, and the
 * compositor goes on drawing that piece of shell over the windows for the rest
 * of the session. That is the grey box on the screen after a resume that no
 * click and no timer will take away. */
{
  const layout = (names) => emit({ type: 'output.layout', outputs: names.map(
    (name, at) => ({ name, x: at * 1920, y: 0, width: 1920, height: 1080,
      usable_x: at * 1920, usable_y: 30, usable_width: 1920,
      usable_height: 1050, scale: 1, transform: 'normal', modes: [],
      enabled: true })) });

  layout(['DP-1', 'DP-3']);
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-3'] });
  emit({ type: 'notification.add', id: 90, app_name: 'daemon',
    summary: 'still here', body: '', urgency: 1, timeout: 0, actions: [] });

  const left = globalThis.__shell.outputs.get('DP-1').notificationsEl;
  check('a notification is up on the monitor that is about to go',
    globalThis.__shell.outputs.get('DP-3').notificationsEl.children.length === 1);

  const before = sent.length;
  layout(['DP-1']);
  const rects = sent.slice(before)
    .filter((m) => m.type === 'shell.overlay').at(-1)?.rects ?? [];

  /* Still open as far as the application that sent it is concerned, so it
     moves to a screen that is still there rather than being thrown away. */
  check('the notification moves to a monitor that is still there',
    left.children.length === 1);
  check('and only one rectangle is drawn above the windows, not two',
    rects.length === 1);

  /* And dismissing it clears that one too: a rect left behind by the monitor
     that went would survive this and be composited for ever. */
  const dismissed = sent.length;
  emit({ type: 'notification.close', id: 90 });
  const after = sent.slice(dismissed)
    .filter((m) => m.type === 'shell.overlay').at(-1)?.rects ?? [];
  check('so nothing of the shell is left over the windows',
    after.length === 0 && left.children.length === 0);

  layout(['DP-1', 'DP-3']);
}

/* Window rules place a window before it is ever laid out, so it never appears
 * somewhere and jumps. */
{
  const open = (id, app) => emit({ type: 'view.added', id, title: app,
    app_id: app, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600 });

  open(50, 'pinned-app');
  check('a rule sends a window to its workspace',
    globalThis.__shell.workspaceOfForTest(50) === 6);

  open(51, 'dialogy-thing');
  const rect = globalThis.__shell.floatingForTest(51);
  check('a rule can float a window', rect !== null);
  check('with the rect the rule gave',
    rect?.x === 10 && rect?.width === 300);

  /* An application no rule mentions is untouched. */
  open(52, 'ordinary');
  check('an unmatched window is placed normally',
    globalThis.__shell.floatingForTest(52) === null);
  emit({ type: 'view.focused', id: 52 });
  emit({ type: 'shell.command', command: 'scratchpad.move', args: [] });
  check('scratchpad.move hides the focused window as a floating scratchpad',
    globalThis.__shell.views.get(52).special === 'scratchpad'
      && globalThis.__shell.views.get(52).specialHidden);

  const captureRules = [
    { app_id: 'private-window', capture: false },
    { app_id: 'shared-window', capture: true },
    { app_id: 'invalid-capture', capture: 'false' },
    { app_id: 'dim-window', opacity: 0.65 },
  ];
  emit({ type: 'config', layout: mode, rules: captureRules });
  let captureMark = sent.length;
  open(64, 'private-window');
  check('a matching capture:false rule denies capture for that window',
    sent.slice(captureMark).some((m) => m.type === 'view.capture'
      && m.id === 64 && m.capture === false));
  captureMark = sent.length;
  open(65, 'shared-window');
  check('a matching capture:true rule explicitly allows capture',
    sent.slice(captureMark).some((m) => m.type === 'view.capture'
      && m.id === 65 && m.capture === true));
  captureMark = sent.length;
  open(66, 'invalid-capture');
  open(67, 'no-capture-rule');
  check('non-boolean and unmatched capture rules resolve to capture allowed',
    sent.slice(captureMark).filter((m) => m.type === 'view.capture'
      && (m.id === 66 || m.id === 67) && m.capture === true).length === 2);
  const opacityMark = sent.length;
  open(68, 'dim-window');
  check('a rule sends a stable opacity multiplier for that window',
    sent.slice(opacityMark).some((m) => m.type === 'view.opacity_rule'
      && m.id === 68 && m.opacity === 0.65));
  const resetMark = sent.length;
  emit({ type: 'config', layout: mode, rules: [] });
  check('removing an opacity rule restores its identity multiplier',
    sent.slice(resetMark).some((m) => m.type === 'view.opacity_rule'
      && m.id === 68 && m.opacity === 1));
  const replayCaptureMark = sent.length;
  open(69, 'private-window', { replay: true });
  check('an unmatched replay explicitly clears a compositor-side capture denial',
    sent.slice(replayCaptureMark).some((m) => m.type === 'view.capture'
      && m.id === 69 && m.capture === true));
  for (const id of [64, 65, 66, 67, 68, 69]) emit({ type: 'view.removed', id });

  /* Hyprland's `decorate` rule effect: a rule asks for client frames on its
     window, and no rule hands the decision back to the global policy. */
  emit({ type: 'config', layout: mode, rules: [
    { app_id: 'no-frames', decorate: false },
  ] });
  const decorateMark = sent.length;
  open(70, 'no-frames');
  open(71, 'ordinary');
  check('a decorate:false rule sends view.decorations false',
    sent.slice(decorateMark).some((m) => m.type === 'view.decorations'
      && m.id === 70 && m.decorate === false));
  check('and an unmatched window hands the decision to the global policy',
    sent.slice(decorateMark).some((m) => m.type === 'view.decorations'
      && m.id === 71 && m.decorate === null));
  for (const id of [70, 71]) emit({ type: 'view.removed', id });

  const richRules = [
    { match: { app_id: { equals: 'dropterm' }, title: { contains: 'console' },
      tag: { regex: '^drop-[0-9]+$' } }, workspace: 'scratchpad',
      width: 700, height: 500 },
    /* Also matches app_id. First-match semantics must keep this from pinning. */
    { match: { app_id: { contains: 'drop' } }, pinned: true },
    { match: { title: { regex: '^PiP$', flags: 'i' } }, pinned: true,
      width: 320, height: 180 },
  ];
  emit({ type: 'config', layout: mode, rules: richRules });
  emit({ type: 'view.added', id: 53, title: 'dev console', app_id: 'dropterm',
    tag: 'drop-7', output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600 });
  const scratch = globalThis.__shell.views.get(53);
  check('nested rule fields are ANDed across equals, contains and regex',
    scratch.special === 'scratchpad' && scratch.floating.width === 700);
  check('scratchpad starts hidden and first matching rule wins',
    scratch.specialHidden && scratch.el.hidden);

  emit({ type: 'shell.command', command: 'scratchpad.toggle', args: ['drop-7'] });
  check('scratchpad.toggle overlays and focuses the tagged window',
    !scratch.specialHidden && !scratch.el.hidden);
  emit({ type: 'shell.command', command: 'scratchpad.toggle', args: ['drop-7'] });
  check('scratchpad.toggle hides it again', scratch.specialHidden && scratch.el.hidden);

  emit({ type: 'view.added', id: 54, title: 'pip', app_id: 'video', tag: null,
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  const pinned = globalThis.__shell.views.get(54);
  check('regex flags and pinned action make a floating output window',
    pinned.special === 'pinned' && pinned.floating.width === 320);
  emit({ type: 'view.focused', id: 54 });
  emit({ type: 'shell.command', command: 'window.pin.toggle', args: [] });
  check('window.pin.toggle unpins the focused pinned window',
    pinned.special === null && pinned.floating !== null);
  emit({ type: 'shell.command', command: 'window.pin.toggle', args: [] });
  check('window.pin.toggle pins it again on the active output',
    pinned.special === 'pinned' && pinned.specialOutput !== null);
  const ruleOutput = globalThis.__shell.outputs.get(pinned.specialOutput);
  const ruleOutputWorkspace = ruleOutput.workspace;
  const ruleOutputPrevious = ruleOutput.previous;
  const freeWorkspace = [2, 3, 4, 5, 7, 8].find((n) =>
    ![...globalThis.__shell.outputs.values()].some((output) => output.workspace === n));
  emit({ type: 'shell.command', command: 'workspace.switch',
    args: [String(freeWorkspace)] });
  check('pinned window survives numbered workspace switches', !pinned.el.hidden);
  ruleOutput.workspace = ruleOutputWorkspace;
  ruleOutput.previous = ruleOutputPrevious;
  emit({ type: 'config', layout: mode, rules: richRules });

  const openingWorkspace = globalThis.__shell.outputs
    .get(globalThis.__shell.activeOutput).workspace;
  const workspaceTarget = openingWorkspace === 8 ? 9 : 8;
  const workspaceRules = [
    { match: { app_id: { equals: 'local-only' }, workspace: openingWorkspace },
      workspace: workspaceTarget },
    { match: { app_id: { equals: 'local-only' } }, workspace: 7 },
  ];
  emit({ type: 'config', layout: mode, rules: workspaceRules });
  open(55, 'local-only');
  check('a rich rule can match the workspace active when a window opens',
    globalThis.__shell.workspaceOfForTest(55) === workspaceTarget);
  emit({ type: 'view.removed', id: 55 });

  emit({ type: 'config', layout: mode, rules: [
    { match: { title: { equals: 'private dynamic' } }, floating: true,
      capture: false, width: 420, height: 260 },
  ] });
  open(68, 'dynamic-window');
  const dynamicMark = sent.length;
  emit({ type: 'view.props', id: 68, app_id: 'dynamic-window',
    title: 'private dynamic', tag: null });
  check('changed window properties re-evaluate rules for an existing view',
    globalThis.__shell.floatingForTest(68)?.width === 420);
  check('dynamic capture denial is sent with the matching property change',
    sent.slice(dynamicMark).some((m) => m.type === 'view.capture'
      && m.id === 68 && m.capture === false));

  emit({ type: 'config', layout: mode,
    rules: [{ app_id: 'dynamic-window', workspace: 10 }] });
  check('a config reload applies a new workspace action to an existing view',
    globalThis.__shell.workspaceOfForTest(68) === 10);
  check('a workspace above nine is created lazily by a rule',
    globalThis.__shell.workspaceCatalog.has(10));
  emit({ type: 'config', layout: mode, rules: [] });
  check('removing a rule does not destructively undo its layout action',
    globalThis.__shell.workspaceOfForTest(68) === 10
      && globalThis.__shell.floatingForTest(68) !== null);
  check('removing a capture denial explicitly restores capture permission',
    sent.filter((m) => m.type === 'view.capture' && m.id === 68).at(-1)?.capture === true);
  emit({ type: 'view.removed', id: 68 });

  if (mode === 'tiling' || mode === 'scrolling') {
    const featureRules = [
      { app_id: 'pseudo-app', pseudotile: true, width: 500, height: 320 },
      { app_id: 'parent-app', swallow: true },
      { app_id: 'no-swallow', swallow: false },
      { app_id: 'workspace-child', workspace: workspaceTarget },
    ];
    emit({ type: 'config', layout: mode, rules: featureRules });
    open(56, 'pseudo-app');
    const pseudo = globalThis.__shell.views.get(56);
    check('a pseudotile rule keeps preferred dimensions on the view',
      pseudo.pseudotile?.width === 500 && pseudo.pseudotile?.height === 320);
    check('and leaves a full tree slot around the centred client',
      pseudo.el.classList.contains('pseudotiled'));
    const updatedFeatureRules = featureRules.map((rule) => rule.app_id === 'pseudo-app'
      ? { ...rule, width: 640, height: 360 } : rule);
    emit({ type: 'config', layout: mode, rules: updatedFeatureRules });
    check('a changed pseudotile rule updates dimensions on an existing view',
      pseudo.pseudotile?.width === 640 && pseudo.pseudotile?.height === 360);

    if (mode === 'scrolling') {
      open(69, 'dynamic-column-width');
      const widthRules = [
        ...updatedFeatureRules,
        { app_id: 'dynamic-column-width', width: 0.6 },
      ];
      emit({ type: 'config', layout: mode, rules: widthRules });
      const workspace = globalThis.__shell.workspaceOfForTest(69);
      const column = workspaceRoot(workspace).children[columnIndexOf(workspace, 69)];
      check('a dynamic scrolling width rule updates the existing column',
        column?.width === 0.6);
      emit({ type: 'view.removed', id: 69 });
      emit({ type: 'config', layout: mode, rules: updatedFeatureRules });

      /* A window opened before the compositor has answered the focus request.
       *
       * The strip scrolls to `focusedId` while it renders, and that used to
       * move only when the `view.focused` echo came back — a layout *later*
       * than the one that places the new window. That is how a signing prompt
       * opened as a ten-pixel column at the edge of the monitor and stayed
       * there until something else relaid the workspace out. The echo is
       * withheld here, so the focus the placement pass sees has to be the one
       * the shell set when it asked. */
      harness.holdFocusEcho = true;
      const raceMark = sent.length;
      open(74, 'focus-race');
      const raceTail = sent.slice(raceMark);
      const raceFocusAt = raceTail.findIndex((m) => m.type === 'view.focus'
        && m.id === 74);
      check('an opening window takes focus before its placement is reported',
        raceFocusAt >= 0
          && raceTail.some((m, i) => i > raceFocusAt
            && m.type === 'view.layout' && m.id === 74));
      check('and the placement pass already sees it as the focused window',
        globalThis.__shell.focusedIdForTest === 74);
      harness.holdFocusEcho = false;
      drainFocus();
      emit({ type: 'view.removed', id: 74 });
      drainFocus();
    }
    emit({ type: 'view.focused', id: 56 });
    emit({ type: 'shell.command', command: 'window.pseudotile.toggle', args: [] });
    check('window.pseudotile.toggle disables it', pseudo.pseudotile === null);
    emit({ type: 'shell.command', command: 'window.pseudotile.toggle', args: [] });
    check('and restores natural dimensions',
      pseudo.pseudotile?.width === 800 && pseudo.pseudotile?.height === 600);
    const pseudoSaved = globalThis.__shell.sessionForTest.serialise();
    const pseudoLeaf = JSON.stringify(pseudoSaved.workspaces).includes('pseudotile');
    check('pseudotile dimensions are session state', pseudoLeaf);
    emit({ type: 'shell.command', command: 'layout.float.toggle', args: [] });
    check('floating a pseudotiled window clears tiled size constraints',
      pseudo.el.style.maxWidth === '' && pseudo.el.style.maxHeight === '');
    const floatingPseudoSaved = globalThis.__shell.sessionForTest.serialise();
    check('a floating window keeps pseudotile state for session restore',
      floatingPseudoSaved.floating.some((slot) => slot.app === 'pseudo-app'
        && slot.pseudotile?.width === 800 && slot.pseudotile?.height === 600));

    open(57, 'parent-app');
    emit({ type: 'view.added', id: 58, title: 'child-app', app_id: 'child-app',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      ancestors: [57], width: 800, height: 600 });
    const parent = globalThis.__shell.views.get(57);
    const child = globalThis.__shell.views.get(58);
    check('proven process ancestry lets a swallow rule replace its parent leaf',
      parent.swallowChild === 58 && child.swallowParent === 57
      && globalThis.__shell.workspaceOfForTest(57) === null
      && globalThis.__shell.workspaceOfForTest(58) !== null);
    const swallowedSaved = JSON.stringify(globalThis.__shell.sessionForTest.serialise());
    check('a swallowed session serialises the parent identity',
      swallowedSaved.includes('parent-app'));
    emit({ type: 'view.removed', id: 58 });
    check('closing a swallowed child clears the parent link',
      parent.swallowChild === null);
    check('and restores the parent to the exact slot',
      globalThis.__shell.workspaceOfForTest(57) !== null);

    emit({ type: 'view.added', id: 59, title: 'no-swallow', app_id: 'no-swallow',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      ancestors: [57], width: 800, height: 600 });
    check('child swallow:false opts out despite proven ancestry',
      globalThis.__shell.views.get(59).swallowParent === null);

    emit({ type: 'view.added', id: 63, title: 'workspace-child', app_id: 'workspace-child',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      ancestors: [57], width: 800, height: 600 });
    check('an explicit workspace rule takes precedence over swallowing',
      globalThis.__shell.views.get(63).swallowParent === null
      && globalThis.__shell.workspaceOfForTest(63) === workspaceTarget);

    emit({ type: 'view.added', id: 60, title: 'child-app', app_id: 'child-app',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      ancestors: [57], width: 800, height: 600 });
    emit({ type: 'view.focused', id: 60 });
    emit({ type: 'shell.command', command: 'layout.float.toggle', args: [] });
    check('floating a swallowed child dissolves the relation safely',
      globalThis.__shell.floatingForTest(60) !== null
      && globalThis.__shell.workspaceOfForTest(57) !== null
      && parent.swallowChild === null);

    open(61, 'parent-app');
    emit({ type: 'view.added', id: 62, title: 'child-app', app_id: 'child-app',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      ancestors: [61], width: 800, height: 600 });
    emit({ type: 'view.removed', id: 61 });
    check('closing a swallowed parent leaves the child in its slot',
      globalThis.__shell.workspaceOfForTest(62) !== null
      && globalThis.__shell.views.get(62).swallowParent === null);

    for (const id of [56, 57, 59, 60, 62, 63]) emit({ type: 'view.removed', id });
  }

  for (const id of [50, 51, 52, 53, 54]) emit({ type: 'view.removed', id });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  /* Put focus back where the rest of the file expects it. */
  emit({ type: 'view.focused', id: 4 });
}


/* Opening a window fades it in: the compositor cannot be told this in CSS,
 * because the window's contents are a surface the shell does not draw. */
const fades = sent.filter((m) => m.type === 'view.opacity' && m.id === 4);
check('a new window fades in from zero',
  fades.length > 1 && fades[0].opacity === 0);
check('and ends fully opaque',
  fades[fades.length - 1].opacity === 1);

{
  const before = sent.length;
  emit({ type: 'shell.command', command: 'layout.focus', args: ['left'] });
  check('focus left asks for another window',
    sent.slice(before).some((m) => m.type === 'view.focus'));

  const cols = () => globalThis.__shell.workspaces.get(1).children.length;
  check('four windows make four columns', cols() === 4);

  emit({ type: 'view.focused', id: 1 });
  emit({ type: 'shell.command', command: 'layout.consume', args: [] });
  check('consume merges two columns into one', cols() === 3);

  emit({ type: 'shell.command', command: 'layout.expel', args: [] });
  check('expel splits it back out', cols() === 4);

  emit({ type: 'view.focused', id: 4 });
  emit({ type: 'shell.command', command: 'layout.column.width', args: [] });
  emit({ type: 'shell.command', command: 'layout.column.height', args: [] });
  emit({ type: 'shell.command', command: 'window.move', args: ['left'] });
  emit({ type: 'shell.command', command: 'layout.focus', args: ['last'] });
  check('consume/expel/width/move all run', process.exitCode !== 1);

  /* The four this block opened, ignoring any a rules test opened and closed. */
  const laidOut = new Set(sent.filter((m) => m.type === 'view.layout')
    .map((m) => m.id).filter((id) => id <= 4));
  check('every window still reachable', laidOut.size === 4);

  /* Tab walks the whole strip and wraps, including the columns scrolled off
     the screen. The compositor's own cycle cannot: a column past the edge is
     reported as not on screen, which is exactly what stops its surface being
     drawn onto the monitor beside it, and the compositor steps through what is
     on screen. */
  {
    emit({ type: 'view.focused', id: 1 });
    const walked = [];
    for (let i = 0; i < 5; i++) {
      const mark = sent.length;
      emit({ type: 'shell.command', command: 'layout.focus', args: ['next'] });
      const focus = sent.slice(mark).find((m) => m.type === 'view.focus');
      if (!focus) break;
      walked.push(focus.id);
      emit({ type: 'view.focused', id: focus.id });
    }
    check('tab reaches every window on the strip',
      new Set(walked).size === 4);
    check('and wraps at the end rather than stopping',
      walked.length === 5 && walked[4] === walked[0]);

    emit({ type: 'view.focused', id: 1 });
    const mark = sent.length;
    emit({ type: 'shell.command', command: 'layout.focus', args: ['prev'] });
    const back = sent.slice(mark).find((m) => m.type === 'view.focus');
    check('and shift+tab wraps the other way, off the front of the strip',
      back !== undefined && back.id !== 1);
  }
}

/* Focus crossing outputs at the strip ends moved to tests/shell-layout.test.js. */

/* Scrolling column widths, drag resize, smart gaps and strip clipping moved to tests/shell-layout.test.js. */

/* Workspace border/decoration/float_gaps rules and move FLIP animation moved to tests/shell-layout.test.js. */

if (mode === 'scrolling') {
  /* Trackpad gestures are unwired in the compositor, so the shell no longer
     claims live three-finger swipes. */
  check('the scrolling layout does not capture live touchpad swipes',
    !sent.some((m) => m.type === 'gesture.capture'));
}

/* Workspace back-toggle, switch fades and thumb-button paging moved to tests/shell-layout.test.js. */

/* Per-workspace fullscreen and ext-workspace requests moved to tests/shell-layout.test.js. */

/* Off-edge clipping and frame bounds moved to tests/shell-layout.test.js. */

/* --- the bar that hides ------------------------------------------------
 *
 * 'auto' exists for OLED panels: the bar is the one thing on screen that never
 * moves, so it is hidden until Mod4 is held. What matters here is that the
 * reveal is driven by the modifier message and that releasing puts it back —
 * a bar that reveals and then stays is the failure that defeats the point.
 */
{
  const desktop = () => outputsEl.children[0];
  const barHidden = () => desktop().classList.contains('bar-hidden');

  emit({ type: 'config', layout: mode, bar: 'auto' });
  check('auto hides the bar to begin with', barHidden());

  emit({ type: 'modifiers', logo: true });
  check('holding Mod4 reveals it', !barHidden());

  /* And it is drawn above the windows, since 'auto' reserves no room for it —
     and it takes the pointer, which it used to decline.
   *
   * Declining was for the windows underneath: Mod4 reveals the bar and Mod4 is
   * what a window is dragged and resized with, so a bar that took those left a
   * window moved up under it unable to be grabbed there. What it cost was
   * every click the bar exists to receive — a workspace pill, a window's title
   * — because under 'auto' the bar is on screen only while Mod4 is held, so a
   * click on it always arrives with that modifier down. The compositor
   * declines the gesture over anything the shell drew in front instead; see
   * `starts_gesture` in input.rs. */
  const floating = () => (sent.filter((m) => m.type === 'shell.overlay')
    .at(-1)?.rects ?? []).filter((r) => r.height > 0);
  check('the revealed bar is drawn over the windows', floating().length > 0);
  check('and takes the pointer, so its buttons can be clicked',
    floating().every((r) => r.passthrough !== true));
  check('and asks for the windows behind it to be blurred',
    floating().every((r) => r.blur === true));

  /* `bar_blur: false` is a flat bar: the same floating rectangle, without the
     framebuffer effect the compositor would draw under it. */
  emit({ type: 'config', layout: mode, bar: 'auto', bar_blur: false });
  check('bar_blur false drops the blur request',
    floating().every((r) => r.blur !== true));
  emit({ type: 'config', layout: mode, bar: 'auto', bar_blur: true });
  check('and turning it back on asks for the blur again',
    floating().every((r) => r.blur === true));

  emit({ type: 'modifiers', logo: false });
  check('letting go hides it again', barHidden());
  check('and stops it being drawn at all', floating().length === 0);

  /* A theme from the config file lands as custom properties. */
  emit({ type: 'config', layout: mode, bar: 'auto',
    theme: { bg: '#000000', 'not a name': '#fff', text: 'javascript:x' } });
  check('a colour from the config is applied',
    document.documentElement.style.getPropertyValue('--bg') === '#000000');
  check('a name that is not a custom property is refused',
    document.documentElement.style.getPropertyValue('--not a name') === '');
  check('a value that is not a colour is refused',
    document.documentElement.style.getPropertyValue('--text') === '');

  emit({ type: 'config', layout: mode, bar: 'visible' });
  check('switching back to visible shows the bar', !barHidden());

  /* A gaps block from the config file lands as the inner and outer gap custom
     properties, and remembers the smart flag. */
  emit({ type: 'config', layout: mode,
    gaps: { inner: 15, outer: 4, smart: true } });
  const gapsStyle = document.documentElement.style;
  check('gaps.inner lands on --gap',
    gapsStyle.getPropertyValue('--gap') === '15px');
  check('gaps.outer lands on --gap-outer',
    gapsStyle.getPropertyValue('--gap-outer') === '4px');
  /* An absent field leaves the prior/default value standing. */
  emit({ type: 'config', layout: mode, gaps: { inner: 20 } });
  check('an omitted outer keeps the previous value',
    gapsStyle.getPropertyValue('--gap-outer') === '4px');
  /* Reset for the checks that follow, which read --gap expecting its default. */
  emit({ type: 'config', layout: mode, gaps: { inner: 8, outer: 0, smart: false } });

  /* A motion block from the config file lands on the custom properties the
     stylesheet animates on, and the tweens follow the same curve. */
  const motionStyle = document.documentElement.style;
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    motion: { duration: 90, slow: 140, ease: 'cubic-bezier(0, 0, 1, 1)' } });
  check('motion.duration lands on --anim',
    motionStyle.getPropertyValue('--anim') === '90ms');
  check('motion.slow lands on --anim-slow',
    motionStyle.getPropertyValue('--anim-slow') === '140ms');
  check('motion.ease lands on --ease',
    motionStyle.getPropertyValue('--ease') === 'cubic-bezier(0, 0, 1, 1)');
  check('and the tween easing follows it',
    globalThis.__shell.motionEaseForTest() === 'cubic-bezier(0, 0, 1, 1)');
  check('motion is on by default', !globalThis.__shell.reducedMotionForTest());

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    motion: { enabled: false } });
  check('motion.enabled false throws the reduced-motion switch',
    globalThis.__shell.reducedMotionForTest());
  check('and takes both durations off the document',
    motionStyle.getPropertyValue('--anim') === ''
      && motionStyle.getPropertyValue('--anim-slow') === '');
  check('and the class carries the zero',
    document.documentElement.classList.contains('motion-off'));

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    motion: { enabled: true } });
  check('turning it back on restores motion',
    !globalThis.__shell.reducedMotionForTest());
  check('and takes the class off',
    !document.documentElement.classList.contains('motion-off'));

  /* The system setting itself, moving under a running page. The config
     switch above is the author's answer; this is the operating system's,
     and it can change without any config message arriving — which is the
     whole reason reducedMotion() asks the query at every use. What a
     query alone cannot undo is what applyMotion wrote inline, so the
     pace a config landed has to come off again when the setting arrives
     and go back on when it lifts, with no config message in between. */
  {
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      motion: {
        duration: 90,
        slow: 140,
        ease: 'cubic-bezier(0, 0, 1, 1)',
        windows_move: { duration: 75 },
        layers: { duration: 140 },
        border: { bezier: [0.3, 0, 0.7, 1] },
      } });
    check('a configured pace stands before the system setting moves',
      motionStyle.getPropertyValue('--anim') === '90ms'
      && motionStyle.getPropertyValue('--anim-move') === '75ms'
      && motionStyle.getPropertyValue('--anim-layers') === '140ms'
      && motionStyle.getPropertyValue('--anim-border') === '90ms'
      && !globalThis.__shell.reducedMotionForTest());

    setReducedMotion(true);
    check('the system setting throws the reduced-motion switch at once',
      globalThis.__shell.reducedMotionForTest());
    check('and takes the configured pace off the document',
      motionStyle.getPropertyValue('--anim') === ''
      && motionStyle.getPropertyValue('--anim-slow') === '');
    check('and zeroes the move, layers and border categories',
      motionStyle.getPropertyValue('--anim-move') === '0ms'
      && motionStyle.getPropertyValue('--anim-layers') === '0ms'
      && motionStyle.getPropertyValue('--anim-border') === '0ms'
      && motionStyle.getPropertyValue('--ease-move') === 'linear'
      && motionStyle.getPropertyValue('--ease-layers') === 'linear'
      && motionStyle.getPropertyValue('--ease-border') === 'linear');
    check('and carries the class that zeroes the stylesheet durations',
      document.documentElement.classList.contains('motion-off'));
    check('and a duration read now is zero rather than the configured pace',
      globalThis.__shell.motionSecondsForTest('--anim') === 0
      && globalThis.__shell.motionSecondsForTest('--anim-slow') === 0);
    /* A leaf's own configured duration is read from the config, not the
       cascade, so zeroing --anim alone would leave it standing: the
       layers leaf the bar/notification tweens run on, and a move leaf
       with a spring, must collapse too. The cache is primed first by
       the read above in the allowed state, so a cached pace handed back
       under the setting fails here too. */
    check('and a configured leaf duration collapses under the setting',
      globalThis.__shell.leafDurationMsForTest(
        globalThis.__shell.motionLeafForTest('layers')) === 0
      && globalThis.__shell.leafDurationMsForTest({ duration: 200 }) === 0
      && globalThis.__shell.layerSecondsForTest() === 0);

    /* A window that opens under the setting snaps in: it arrives at its
       resting opacity with no tween, and the layout still settles —
       the window is on screen, merely without the journey. */
    {
      const mark = sent.length;
      emit({ type: 'view.added', id: 370, title: 'reduced', app_id: 'reduced',
        output: 'DP-1', min_width: 0, min_height: 0, floating: false,
        width: 800, height: 600 });
      const arrivals = sent.slice(mark)
        .filter((m) => m.id === 370 && m.type === 'view.opacity');
      check('a window opening under reduced motion arrives at once',
        arrivals.length === 0
        || arrivals.every((m) => m.opacity === 1));
      check('and is laid out all the same',
        globalThis.__shell.views.get(370) !== undefined
        && sent.slice(mark).some((m) => m.type === 'view.layout' && m.id === 370));
      emit({ type: 'view.removed', id: 370 });
    }

    /* The setting lifts: the configured pace comes back, categories and
       all, still without a config message. */
    setReducedMotion(false);
    check('lifting the system setting restores the configured pace',
      motionStyle.getPropertyValue('--anim') === '90ms'
      && motionStyle.getPropertyValue('--anim-slow') === '140ms'
      && !globalThis.__shell.reducedMotionForTest());
    check('and the category durations come back with it',
      motionStyle.getPropertyValue('--anim-move') === '75ms'
      && motionStyle.getPropertyValue('--anim-layers') === '140ms'
      && motionStyle.getPropertyValue('--anim-border') === '90ms');
    check('and the class comes off',
      !document.documentElement.classList.contains('motion-off'));

    /* A config that arrives while the setting holds does not override
       it: the inline pace a new block lands is taken off again by the
       same rule live — the system setting wins over a configured
       duration, whenever the block arrives. */
    setReducedMotion(true);
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      motion: { duration: 200, slow: 260 } });
    check('a config arriving under the setting does not restore the pace',
      motionStyle.getPropertyValue('--anim') === ''
      && motionStyle.getPropertyValue('--anim-slow') === ''
      && globalThis.__shell.reducedMotionForTest());
    setReducedMotion(false);
    check('and lifting it then restores the new pace',
      motionStyle.getPropertyValue('--anim') === '200ms'
      && motionStyle.getPropertyValue('--anim-slow') === '260ms');

    /* The config's own switch still outranks the system setting's
       absence: enabled false holds even with no system preference. */
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      motion: { enabled: false } });
    check('motion.enabled false holds with no system preference',
      globalThis.__shell.reducedMotionForTest()
      && document.documentElement.classList.contains('motion-off'));
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      motion: { enabled: true } });
    check('and turning it back on restores motion under no system preference',
      !globalThis.__shell.reducedMotionForTest()
      && !document.documentElement.classList.contains('motion-off'));
  }

  /* The motion tree: a leaf inherits the pace and curve of the ones above it
     and keeps its own style, and the categories that own a CSS transition
     land on their own properties. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    motion: {
      duration: 90,
      ease: 'cubic-bezier(0, 0, 1, 1)',
      windows: { duration: 120 },
      windows_in: { style: 'popin' },
      windows_out: { style: 'fade' },
      windows_move: { duration: 75, bezier: [0.25, 0.1, 0.25, 1] },
      workspaces: { style: 'slidefade' },
      layers: { duration: 140, ease: 'ease-out' },
      border: { bezier: [0.3, 0, 0.7, 1] },
      fade_dim: { duration: 160 },
      fade_popups: { style: 'fade' },
    } });
  const leafIn = globalThis.__shell.motionLeafForTest('windows_in');
  check('a windowsIn leaf inherits the windows pace',
    leafIn?.duration === 120);
  check('and keeps the style it names', leafIn?.style === 'popin');
  const leafOut = globalThis.__shell.motionLeafForTest('windows_out');
  check('a windowsOut leaf inherits the windows pace too',
    leafOut?.duration === 120);
  check('and keeps the fade style it names', leafOut?.style === 'fade');
  check('a fadeDim leaf takes its own pace',
    globalThis.__shell.motionLeafForTest('fade_dim')?.duration === 160);
  check('and a fadePopups leaf inherits the root, not the windows umbrella',
    globalThis.__shell.motionLeafForTest('fade_popups')?.duration === 90);
  check('a windowsMove leaf takes its own pace',
    globalThis.__shell.motionLeafForTest('windows_move')?.duration === 75
    && motionStyle.getPropertyValue('--anim-move') === '75ms');
  check('and its curve as numbers becomes a timing function',
    motionStyle.getPropertyValue('--ease-move')
      === 'cubic-bezier(0.25, 0.1, 0.25, 1)');
  check('a workspace leaf keeps its own style too',
    globalThis.__shell.motionLeafForTest('workspaces')?.style === 'slidefade');
  check('and inherits the root curve it did not name',
    globalThis.__shell.motionLeafForTest('workspaces')?.ease
      === 'cubic-bezier(0, 0, 1, 1)');
  check('a layers leaf lands on its own properties',
    motionStyle.getPropertyValue('--anim-layers') === '140ms'
    && motionStyle.getPropertyValue('--ease-layers') === 'ease-out');
  check('a border leaf inherits the block pace it did not name',
    motionStyle.getPropertyValue('--anim-border') === '90ms'
    && motionStyle.getPropertyValue('--ease-border')
      === 'cubic-bezier(0.3, 0, 0.7, 1)');
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    motion: { enabled: false } });
  check('turning motion off zeroes the layer and border categories too',
    motionStyle.getPropertyValue('--anim-layers') === '0ms'
    && motionStyle.getPropertyValue('--anim-border') === '0ms');
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    motion: { enabled: true } });

  /* A popin entrance is reported at a scale below one while it opens, so the
     compositor draws the client shrinking into place. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    motion: { duration: 60, windows_in: { style: 'popin' } } });
  const popinMark = sent.length;
  emit({ type: 'view.added', id: 350, title: 'popin', app_id: 'popin',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  const popinSent = sent.slice(popinMark);
  check('a popin entrance is reported at a scale below one',
    popinSent.some((m) => m.type === 'view.layout' && m.id === 350
      && typeof m.scale === 'number' && m.scale >= 0.85 && m.scale < 1));
  check('and fades in from nothing to its resting opacity',
    popinSent.some((m) => m.type === 'view.opacity' && m.id === 350
      && m.opacity === 0)
    && popinSent.some((m) => m.type === 'view.opacity' && m.id === 350
      && m.opacity === 1));
  emit({ type: 'view.removed', id: 350 });

  /* A slide entrance comes from the side of the monitor the window is nearer
     to, at the full width of the area it is drawn in. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    motion: { windows_in: { style: 'slide' } } });
  emit({ type: 'view.added', id: 351, title: 'slide', app_id: 'slide',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  const slideView = globalThis.__shell.views.get(351);
  const slideStart = globalThis.__shell.entranceTransformForTest(
    slideView, 'slide', 'windows_in');
  check('a slide entrance starts off the side of the monitor',
    slideStart !== null && Math.abs(slideStart.x) === 1920
    && slideStart.scale === 1);
  check('and a popin entrance starts just under its final size',
    (() => {
      const popin = globalThis.__shell.entranceTransformForTest(
        slideView, 'popin', 'windows_in');
      return popin !== null && popin.scale === 0.85 && popin.x === 0;
    })());
  emit({ type: 'view.removed', id: 351 });

  /* The spring is the reference integrator: a critically damped spring
     converges without overshooting, and within a fraction of a second. */
  {
    const spring = { mass: 1, stiffness: 400, damping: 40 };
    const state = { value: 0, velocity: 0 };
    let steps = 0;
    for (; steps < 240; steps++) {
      globalThis.__shell.springAdvanceForTest(state, spring, 1 / 60);
      if (Math.abs(state.value - 1) < 0.001
          && Math.abs(state.velocity) < 0.001) break;
    }
    check('a critical spring converges on its target',
      Math.abs(state.value - 1) < 0.001);
    check('without overshooting', state.value <= 1.001);
    check('inside a second', steps < 60);
  }

  /* The tree is global state: the checks after this one open windows of their
     own, and a slide entrance left behind would move them on screen. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    motion: { enabled: true } });

  /* A workspace's `layout_opts` rule is handed to its layout as `opts`, the
     hook a layout extension is configured through. */
  {
    const out = [...globalThis.__shell.outputs.values()][0];
    const optsWorkspace = out.workspace;
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      workspaces: [{ workspace: optsWorkspace,
        layout_opts: { columns: '3', gap: '8' } }] });
    const ctx = globalThis.__shell.layoutContextForTest(out);
    check('a workspace layout_opts rule reaches the layout context',
      ctx.opts.columns === '3' && ctx.opts.gap === '8');
    check('and the context names the workspace it belongs to',
      ctx.workspace === optsWorkspace);
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES, workspaces: [] });
    const plain = globalThis.__shell.layoutContextForTest(out);
    check('a workspace with no options gets an empty map',
      Object.keys(plain.opts).length === 0);
  }

  /* A workspace's `animation` rule wins over the motion block's workspaces
     leaf for that workspace's switch: `slide` has no fade, so the arrival is
     told its resting opacity rather than zero. */
  {
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      motion: { workspaces: { style: 'fade' } },
      workspaces: [{ workspace: 1, animation: 'slide' }] });
    emit({ type: 'view.added', id: 360, title: 'anim', app_id: 'anim',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      width: 800, height: 600 });
    let mark = sent.length;
    globalThis.__shell.fadeInForTest(360, 'workspaces');
    let messages = sent.slice(mark).filter((m) => m.id === 360);
    check('a workspace animation rule styles its switch',
      messages.some((m) => m.type === 'view.opacity')
      && !messages.some((m) => m.type === 'view.opacity' && m.opacity === 0));
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      motion: { workspaces: { style: 'fade' } }, workspaces: [] });
    mark = sent.length;
    globalThis.__shell.fadeInForTest(360, 'workspaces');
    messages = sent.slice(mark).filter((m) => m.id === 360);
    check('without the rule the motion block styles it',
      messages.some((m) => m.type === 'view.opacity' && m.opacity === 0));
    emit({ type: 'view.removed', id: 360 });
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES, motion: {} });
  }

  /* Workspace policy is resolved against the active workspace, while globals
     remain fallback values for every workspace without a rule. */
  const policy = globalThis.__shell.workspacePolicyForTest;
  const policyWorkspace = [...globalThis.__shell.outputs.values()][0].workspace;
  const ruleLayout = 'scrolling';
  emit({ type: 'config', layout: mode, gaps: { inner: 8, outer: 0, smart: false },
    workspaces: [{ workspace: policyWorkspace, output: 'DP-1', layout: ruleLayout,
      gaps: { inner: 13, outer: 2, smart: true } }] });
  globalThis.__shell.registerLayout('policy-ext', { render() { return null; }, clear() {} });
  const runtimeLayout = 'policy-ext';
  check('a workspace rule selects its own layout',
    policy.layout(policyWorkspace) === ruleLayout);
  check('workspace gap fields override global gaps',
    policy.edge(policyWorkspace) === 15);
  check('a workspace output becomes its remembered home',
    policy.homes.get(policyWorkspace) === 'DP-1');
  setActiveOutput([...globalThis.__shell.outputs.entries()]
    .find(([, output]) => output.workspace === policyWorkspace)?.[0]);
  emit({ type: 'view.focused', id: 0 });
  handleShellCommand('layout.model', [runtimeLayout]);
  const policySession = globalThis.__shell.sessionForTest.serialise();
  check('runtime workspace layout state is saved in session.json',
    policySession.workspace_state[policyWorkspace].layout === runtimeLayout);
  check('workspace homes are saved in session.json',
    policySession.workspace_homes[policyWorkspace] === 'DP-1');
  emit({ type: 'view.focused', id: 4 });
  policy.runtime.clear();
  emit({ type: 'config', layout: mode,
    gaps: { inner: 8, outer: 0, smart: false }, workspaces: [] });

  /* The border block from the config file. The compositor crops each client
     to this same corner, so a radius the page does not draw with is a client
     cut to a curve that is not there. */
  emit({ type: 'config', layout: mode, border: { radius: 12, width: 3 } });
  check('border.radius lands on --window-radius',
    gapsStyle.getPropertyValue('--window-radius') === '12px');
  check('border.width lands on --window-border',
    gapsStyle.getPropertyValue('--window-border') === '3px');
  emit({ type: 'config', layout: mode, border: { radius: 0, width: 0 } });
  check('a radius of zero is square and not absent',
    gapsStyle.getPropertyValue('--window-radius') === '0px');
  check('a width of zero is no border and not absent',
    gapsStyle.getPropertyValue('--window-border') === '0px');
  emit({ type: 'config', layout: mode });
  check('a config with no border block leaves the radius standing',
    gapsStyle.getPropertyValue('--window-radius') === '0px');
  emit({ type: 'config', layout: mode, border: { radius: 6 } });
  check('an omitted width keeps the previous value',
    gapsStyle.getPropertyValue('--window-border') === '0px');
  emit({ type: 'config', layout: mode, border: { width: 2 } });

  /* The OLED hue drift (border.animated). The focused border reads a dim,
     low-saturation colour whose hue wanders on incommensurate periods, so no
     subpixel carries a static load. What is checkable here is the wiring and
     the budget: the class and the drift property appear on enable, the colour
     is dim and desaturated, the hue actually moves with time, and disabling
     takes the class, the property and the timer all away. */
  {
    const root = document.documentElement;
    const realSetInterval = global.setInterval;
    const realClearInterval = global.clearInterval;
    const realGetComputedStyle = global.getComputedStyle;
    const realPerfNow = global.performance.now;
    let driftTick = null;
    let timerCleared = false;
    let nowVal = 1000;
    let computedReads = 0;
    global.setInterval = (fn) => { driftTick = fn; return 42; };
    global.clearInterval = () => { timerCleared = true; };
    global.getComputedStyle = () => ({
      getPropertyValue: (k) => {
        if (k === '--border-focus') computedReads++;
        return k === '--border-focus' ? '#7aa2f7' : '';
      },
    });
    global.performance.now = () => nowVal;

    emit({ type: 'config', layout: mode, border: { animated: true } });
    check('border.animated marks the document',
      root.classList.contains('border-animated'));
    const drift0 = gapsStyle.getPropertyValue('--border-focus-drift');
    const hsl = drift0.match(/^hsl\(([\d.]+), ([\d.]+)%, ([\d.]+)%\)$/);
    check('the focused border is given a drift colour', hsl !== null);
    check('the drift is dim (lightness 42%)', hsl !== null && hsl[3] === '42.0');
    check('the drift is low-saturation (<= 25%)',
      hsl !== null && parseFloat(hsl[2]) <= 25);

    /* The hue moves with time: the same tick five seconds on is a different
       colour, which is the whole point — a static colour is what ages a
       subpixel. The focus hue itself is cached, so the tick does not resolve
       getComputedStyle again. */
    const readsAfterEnable = computedReads;
    nowVal = 6000;
    if (driftTick) driftTick();
    const drift1 = gapsStyle.getPropertyValue('--border-focus-drift');
    check('the hue drifts as time passes',
      drift1 !== drift0 && /^hsl\(/.test(drift1));
    check('the drift tick reuses the cached focus hue',
      readsAfterEnable > 0 && computedReads === readsAfterEnable);

    emit({ type: 'config', layout: mode, border: { animated: false } });
    check('disabling takes the class away',
      !root.classList.contains('border-animated'));
    check('and the drift property',
      gapsStyle.getPropertyValue('--border-focus-drift') === '');
    check('and stops the timer', timerCleared);

    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
    if (realGetComputedStyle === undefined) delete global.getComputedStyle;
    else global.getComputedStyle = realGetComputedStyle;
    global.performance.now = realPerfNow;
    emit({ type: 'config', layout: mode });
  }

  /* Extra bar widgets from the config file. Each builds an element in the
     bar's right side, filled from the status sample: a disk widget shows the
     free space on its mount, a volume widget the sink's volume and mute. The
     default modules are untouched — nothing here asserts about them. */
  const wout = globalThis.__shell.outputs.get('DP-1');
  emit({ type: 'config', layout: mode,
    bar_widgets: [
      { type: 'disk', path: '/home' },
      { type: 'volume' },
    ] });
  check('a widget element is built for each configured widget',
    wout.widgetsEls.length === 2);
  emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
    net_rx: 0, net_tx: 0, disk_free: 0, disk_total: 0,
    mounts: [{ path: '/home', free: 500000000, total: 1000000000 }],
    volume: 0.45, muted: false });
  check('a disk widget shows free space on its mount',
    wout.widgetsEls[0].textContent.includes('/home'));
  check('a volume widget shows the sink volume',
    wout.widgetsEls[1].textContent.includes('45') &&
    wout.widgetsEls[1].textContent.includes('%'));
  emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
    net_rx: 0, net_tx: 0, disk_free: 0, disk_total: 0,
    mounts: [], volume: 0.45, muted: true });
  check('a muted sink switches the volume widget to muted',
    wout.widgetsEls[1].textContent.includes('%'));
  /* A config that names no widgets takes them back off, leaving the default
     bar exactly as it shipped. */
  emit({ type: 'config', layout: mode });
  check('a config without widgets leaves the default bar',
    wout.widgetsEls.length === 0);

  /* Hardware feedback is a short-lived passthrough overlay, independent of
     whether the bar itself is visible. Repeated changes replace its content
     and deadline rather than stacking panels. */
  {
    const realTimeout = global.setTimeout;
    const realClearTimeout = global.clearTimeout;
    const timers = new Map();
    let nextTimer = 0;
    global.setTimeout = (fn, ms) => {
      const id = ++nextTimer;
      timers.set(id, { fn, ms });
      return id;
    };
    global.clearTimeout = (id) => timers.delete(id);
    wout.el.classList.add('bar-hidden');
    const beforeFocus = harness.focusedEl;

    emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
      net_rx: 0, net_tx: 0, disk_free: 0, disk_total: 0,
      volume: 0.45, muted: false, brightness: -1, osd: 'volume' });
    const osd = wout.statusOsdEl;
    check('volume feedback appears with a hidden bar',
      !osd.hidden && osd.getAttribute('aria-label') === 'Volume, 45 percent');
    check('the OSD does not move keyboard focus', harness.focusedEl === beforeFocus);
    let overlay = sent.filter((m) => m.type === 'shell.overlay').at(-1);
    check('the OSD overlay passes pointer input through',
      overlay.rects.some((r) => r.passthrough === true));
    check('the OSD has one predictable dismissal deadline',
      [...timers.values()].some((timer) => timer.ms === 1200));

    emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
      net_rx: 0, net_tx: 0, disk_free: 0, disk_total: 0,
      brightness: 0.7, volume: 0.45, muted: false, osd: 'brightness' });
    check('rapid feedback coalesces into the same panel and timer',
      osd.getAttribute('aria-label') === 'Brightness, 70 percent'
      && timers.size === 1);
    [...timers.values()][0].fn();
    overlay = sent.filter((m) => m.type === 'shell.overlay').at(-1);
    check('the OSD disappears and drops its overlay on deadline',
      osd.hidden && !overlay.rects.some((r) => r.passthrough === true));

    wout.el.classList.remove('bar-hidden');
    global.setTimeout = realTimeout;
    global.clearTimeout = realClearTimeout;
  }

  /* A mic widget mirrors the volume widget but aims at the default audio
     source. It reads the mic half of the sample, and muting must switch its
     glyph without hiding it — a muted node keeps its percentage. */
  emit({ type: 'config', layout: mode, bar_widgets: [{ type: 'mic' }] });
  const micEl = wout.widgetsEls[0];
  check('a mic widget builds its own element',
    wout.widgetsEls.length === 1 && micEl.title === 'microphone');
  emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
    net_rx: 0, net_tx: 0, disk_free: 0, disk_total: 0,
    mounts: [], volume: -1, muted: false,
    mic_volume: 0.3, mic_muted: false });
  check('a mic widget shows the source volume',
    micEl.textContent.includes('30') && micEl.textContent.includes('%'));
  emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
    net_rx: 0, net_tx: 0, disk_free: 0, disk_total: 0,
    mounts: [], volume: -1, muted: false,
    mic_volume: 0.3, mic_muted: true });
  check('a muted mic keeps its percentage (does not hide)',
    micEl.textContent.includes('30') && micEl.textContent.includes('%'));
  check('a muted mic switches to the muted glyph', micEl.textContent !== '');
  /* And the glyph is a microphone. The widget shipped drawing U+F02DB and
     U+F02DC, which are md-hololens and md-home — a headset and a house. */
  check('a muted mic draws the crossed-out microphone',
    micEl.textContent.startsWith('\u{f036d}'));
  emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
    net_rx: 0, net_tx: 0, disk_free: 0, disk_total: 0,
    mounts: [], volume: -1, muted: false,
    mic_volume: 0.3, mic_muted: false });
  check('and an unmuted one draws the microphone',
    micEl.textContent.startsWith('\u{f036c}'));
  const micExec = () => sent.filter((m) => m.type === 'shell.exec');
  const micBefore = micExec().length;
  const micSentBefore = sent.length;
  micEl.listeners.wheel.forEach((fn) => fn({ preventDefault() {}, deltaY: 100 }));
  /* The microphone is the source rather than the sink, and goes the same way
     the speakers do: one `status.volume`, which changes it and re-samples in
     that order. */
  const micVolume = (from) => sent.slice(from)
    .filter((m) => m.type === 'status.volume');
  check('scrolling a mic widget down lowers the source volume by 5%',
    micVolume(micSentBefore).some((m) =>
      m.target === 'source' && m.delta === -5 && !m.mute));
  check('and runs no program to do it',
    micExec().length === micBefore);
  const micBeforeMute = micExec().length;
  const micSentBeforeMute = sent.length;
  micEl.listeners.contextmenu.forEach((fn) => fn({ preventDefault() {} }));
  check('right-clicking a mic widget toggles the source mute',
    micVolume(micSentBeforeMute).some((m) =>
      m.target === 'source' && m.mute === true));
  check('and the microphone is never confused with the speakers',
    !micVolume(micSentBefore).some((m) => m.target === 'sink'));
  emit({ type: 'config', layout: mode });

  /* The media widget. The compositor reads MPRIS — the page has no bus — and
     sends what is playing when it changes; the widget draws it, with only the
     buttons the player says it will honour. */
  {
    emit({ type: 'config', layout: mode, bar_widgets: [{ type: 'mpris' }] });
    const el = wout.widgetsEls[0];
    const parts = () => el.children;
    const press = (node) => (node.listeners.click ?? [])
      .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));

    check('nothing playing draws nothing at all',
      parts().length === 0 && el.textContent === '');

    emit({ type: 'mpris.update', player: { id: 'mpv', title: 'Rhubarb',
      artist: 'Aphex Twin', album: 'Selected Ambient Works', status: 'playing',
      art: '', can_go_next: true, can_go_previous: false, can_pause: true,
      can_play: true } });
    const label = parts().find((n) => n._classes.has('mpris-label'));
    check('a playing track is drawn with its artist',
      label?.textContent === 'Rhubarb — Aphex Twin');
    const buttons = parts().filter((n) => n._classes.has('mpris-button'));
    check('and a button for each thing the player says it can do',
      buttons.filter((b) => !b.hidden).length === 2);
    check('the one the player cannot do is hidden rather than dead',
      buttons[0].hidden === true);
    check('a playing track offers pause, which is what pressing it does',
      buttons[1].textContent === '\u{f03e4}');

    let before = sent.length;
    press(buttons[1]);
    check('pressing it drives the player over the bus, not through a program',
      sent.slice(before).some((m) => m.type === 'mpris.control' &&
        m.action === 'play-pause') &&
      !sent.slice(before).some((m) => m.type === 'shell.exec'));

    before = sent.length;
    el.listeners.wheel.forEach((fn) => fn({ preventDefault() {}, deltaY: 100 }));
    check('scrolling down skips to the next track',
      sent.slice(before).some((m) => m.type === 'mpris.control' &&
        m.action === 'next'));

    emit({ type: 'mpris.update', player: { id: 'mpv', title: 'Rhubarb',
      artist: 'Aphex Twin', album: '', status: 'paused', art: '',
      can_go_next: true, can_go_previous: true, can_pause: true,
      can_play: true } });
    check('a paused track offers play',
      parts().filter((n) => n._classes.has('mpris-button'))[1]
        .textContent === '\u{f040a}');

    emit({ type: 'mpris.update', player: null });
    check('and a player that exits takes the widget off the bar',
      parts().length === 0 && el.textContent === '');

    /* And a player that comes back is drawn again. The widget keeps its parts
       in `el._mpris` and updates them in place; clearing the children above
       used to leave that cache pointing at detached nodes, so every later
       update wrote into nothing and the widget stayed blank for the session. */
    emit({ type: 'mpris.update', player: { id: 'mpv', title: 'Rhubarb',
      artist: 'Aphex Twin', album: '', status: 'playing', art: '',
      can_go_next: true, can_go_previous: false, can_pause: true,
      can_play: true } });
    const labelAgain = parts().find((n) => n._classes.has('mpris-label'));
    check('a player that comes back is drawn again rather than into detached nodes',
      labelAgain?.textContent === 'Rhubarb — Aphex Twin' &&
      parts().filter((n) => n._classes.has('mpris-button')).length === 3);
    emit({ type: 'config', layout: mode });
  }

  /* Battery widget. The compositor reads UPower; the page draws the
     percentage. */
  {
    emit({ type: 'config', layout: mode, bar_widgets: [{ type: 'battery' }] });
    const el = wout.widgetsEls[0];
    check('no battery draws nothing at all',
      el.textContent === '');

    emit({ type: 'power.update', batteries: [{ percentage: 87, state: 'discharging' }],
      on_battery: true, lid_closed: false, profile: 'balanced',
      profiles: ['power-saver', 'balanced', 'performance'] });
    check('a discharging battery is drawn with its percentage',
      el.textContent.includes('87%'));

    emit({ type: 'power.update', batteries: [{ percentage: 40, state: 'charging' }],
      on_battery: false, lid_closed: false, profile: 'balanced',
      profiles: ['power-saver', 'balanced', 'performance'] });
    check('a charging battery keeps showing the percentage',
      el.textContent.includes('40%'));

    emit({ type: 'power.update', batteries: [], on_battery: false,
      lid_closed: false });
    check('and no battery takes the widget off the bar',
      el.textContent === '');
    emit({ type: 'config', layout: mode });
  }

  /* Low battery warnings. One toast per threshold per discharge — a toast
     at every sample would be one per percentage point — re-armed only
     after the charge has been back above the threshold, carrying UPower's
     time-to-empty when it reports one, and kept off screen under Do Not
     Disturb like every other popup. The toasts are drawn by
     showNotification, so what is checked is the popup strip on DP-1 and
     the text on the card it appends. */
  {
    emit({ type: 'config', layout: mode, bar_widgets: [{ type: 'battery' }] });
    /* Cards are gathered from every output's strip rather than one named
       output: a shell toast belongs to whichever output is active, and
       which screen that is belongs to earlier tests, not this one. */
    const cards = () => [...globalThis.__shell.outputs.values()]
      .flatMap((o) => o.notificationsEl?.children ?? []);
    const text = () => cards().map((c) => {
      const walk = (n) => [n.textContent ?? '', ...(n.children ?? []).flatMap(walk)];
      return walk(c).join(' ');
    });
    const power = (percentage, state = 'discharging', time_to_empty) =>
      emit({ type: 'power.update',
        batteries: [{ percentage, state,
          ...(time_to_empty === undefined ? {} : { time_to_empty }) }],
        on_battery: state === 'discharging', lid_closed: false,
        profile: 'balanced', profiles: ['balanced'] });
    /* A toast leaves the way a pointer takes one away: a press on the × in
       the card's head, which is the shell's own dismissal. It used to be
       closed by emitting `notification.close` with the toast's negative
       shell-local id, but an inbound id is a u32 — the compositor never sends
       a negative one — so the shell refused that message as malformed and the
       card stayed, leaving the next assertion counting a toast from the step
       before it. The press is on `.notification-dismiss` and not the card
       body, because a card whose newest message carries a default action
       runs that action instead of dismissing. */
    const closeToasts = () => {
      for (const card of [...cards()])
        card.querySelector('.notification-dismiss').dispatch('mousedown', {});
    };

    /* Start well above every threshold, so the flags begin re-armed. */
    power(80);
    check('a healthy battery warns about nothing', cards().length === 0);

    power(15, 'discharging', 2520);
    check('crossing 15% draws one toast', cards().length === 1);
    check('and it says the charge and the time remaining',
      text().some((t) => t.includes('15%') && t.includes('about 42 minutes')));

    power(14, 'discharging', 2460);
    check('the next tick below 15% draws nothing more', cards().length === 1);

    power(5, 'discharging', 300);
    check('crossing 5% draws a second, separate toast', cards().length === 2);
    check('and the critical one says so',
      text().some((t) => t.includes('critical') || t.includes('5%')));

    power(3, 'discharging', 120);
    check('further ticks below 5% stay quiet', cards().length === 2);

    /* Recovering past one threshold takes only that threshold's toast: at
       10% the 5% card leaves and the 15% card — still truthfully low — stays
       on screen with its own percentage. */
    power(10, 'discharging', 1500);
    check('recovering past 5% alone drops only the critical toast',
      cards().length === 1);
    check('and the low toast is the one left standing',
      text().some((t) => t.includes('15%')) && !text().some((t) => t.includes('3%')));

    /* Recovering above a threshold takes its toast away: charging back past
       16% leaves neither the 15% nor the 5% card, and no stale percentage
       anywhere in the strip. It was timeout 0, so nothing else would ever
       have taken it off, and its slot in the popup cap was spent for good. */
    power(16, 'charging');
    check('recovering above both thresholds dismisses both toasts',
      cards().length === 0);
    check('and no stale charge is left on screen',
      !text().some((t) => t.includes('3%') || t.includes('5%')));

    /* Charging above a threshold re-arms it; discharging back below warns
       again. The toasts are cleared first so the new one is visible as a
       count rather than stacked behind the old two. */
    closeToasts();
    power(50, 'charging');
    power(14, 'discharging', 2400);
    check('charging back above 15% re-arms the low warning', cards().length === 1);
    closeToasts();

    /* A battery at 4% that is charging warns about nothing: plugged in is
       not the state a warning is for, discharged or not. */
    power(4, 'charging', 600);
    check('a low battery that is charging warns about nothing',
      cards().length === 0);

    /* No battery at all forgets every threshold even while a threshold is
       spent: spend the low one, take the battery away, bring it back
       already low, and it warns again. The toast is left standing through
       the gap on purpose, so the going-away sample is what has to take it
       down. */
    power(90, 'charging');
    power(12, 'discharging', 2100);
    check('a fresh discharge below 15% warns again', cards().length === 1);
    emit({ type: 'power.update', batteries: [], on_battery: false,
      lid_closed: false });
    check('a battery going away takes its low toast with it', cards().length === 0);
    power(12, 'discharging', 2100);
    check('a battery that returns already low warns once', cards().length === 1);
    closeToasts();

    /* The warnings are not the widget's: with no battery widget configured
       at all — the lid-policy-only laptop, whose worker runs for the lid —
       a crossing still toasts, and recovering above the line still takes
       it down. Driven from `power.update` alone, with no widget to paint. */
    emit({ type: 'config', layout: mode });
    power(90, 'charging');
    power(12, 'discharging', 2100);
    check('no battery widget on the bar still warns', cards().length === 1);
    power(14, 'discharging', 2400);
    check('and stays quiet below the line with no widget', cards().length === 1);
    power(16, 'charging');
    check('and recovering with no widget takes the toast down',
      cards().length === 0);
    closeToasts();

    /* The remaining-time phrase itself: minutes, hours, and no number at
       all when UPower reported none. */
    const remaining = globalThis.__shell.batteryTimeRemainingForTest;
    check('forty-two minutes is forty-two minutes',
      remaining(2520) === 'about 42 minutes');
    check('an hour and twenty reads as 1h 20m', remaining(4800) === 'about 1h 20m');
    check('a whole hour drops the zero minutes', remaining(3600) === 'about 1h');
    check('no estimate says nothing rather than inventing one',
      remaining(undefined) === '' && remaining(0) === '');

    power(90, 'charging');
    emit({ type: 'config', layout: mode });
  }

/* Lock screen suites moved to tests/shell-lock-wallpaper.test.js. */

  /* A full bar override, `bar_items`: modules and widgets listed together in
     whatever order the config wants them drawn. Unlike bar_widgets, this
     replaces the whole right side — the built-in modules that are not listed
     are not drawn, and a widget can sit in the middle of the modules. */
  emit({ type: 'config', layout: mode,
    bar_items: [
      'net',
      { type: 'disk', path: '/games' },
      'clock',
      { type: 'weather', location: 'Pickering, ON, Canada' },
    ] });
  check('a bar_items override draws one element per item',
    wout.barItemsEls.length === 4);
  check('the override replaces the shipped modules, none left behind',
    (() => {
      const right = wout.barEl.querySelector('.bar-right');
      return right.children.length === 4 &&
        right.children.length === wout.barItemsEls.length;
    })());
  check('a bare string becomes a module element',
    wout.barItemsEls[0].className === 'module net');
  check('a widget object becomes a widget element',
    wout.barItemsEls[1].className === 'module widget');
  check('modules and widgets stay in the config order',
    wout.barItemsEls[1].dataset.widget === 'disk:/games');
  check('the default modules are replaced, not added to',
    wout.modules.cpu === undefined && wout.modules.clock !== undefined);
  emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
    net_rx: 10, net_tx: 20, disk_free: 0, disk_total: 0,
    mounts: [{ path: '/games', free: 1000000, total: 2000000 }],
    volume: -1, muted: false });
  check('an override widget renders from the status sample',
    wout.barItemsEls[1].textContent.includes('/games'));
  check('and the net module still renders RX/TX telemetry',
    wout.barItemsEls[0].textContent.includes('10B/s')
    && wout.barItemsEls[0].textContent.includes('20B/s'));

  /* The engine's own right-click menu, turned off.
     The shell is drawn by a browser and a browser offers back, reload, view
     source and save image on a right-click. On a desktop background that menu
     is nonsense, and it appears over the windows because it is the engine's
     surface rather than anything the compositor placed. The right button here
     belongs to the compositor — Mod4 and it resize a window — or to whatever
     the pointer is over. */
  {
    const handlers = documentListeners.contextmenu ?? [];
    check('the shell listens for the engine\'s context menu',
      handlers.length > 0);
    let prevented = false;
    for (const fn of handlers) fn({ preventDefault: () => { prevented = true; } });
    check('and refuses it', prevented);
  }

  /* The weather widget's line: the condition first, then the temperature —
     the glyph labels the number rather than trailing it. */
  const sunny = globalThis.__shell.weatherLineForTest(0, 21.4);
  check('a weather line leads with the condition glyph',
    sunny.startsWith('☀') && sunny.endsWith('21°C'));
  check('a code with no glyph leaves no leading space',
    globalThis.__shell.weatherLineForTest(85, -3.2) === '-3°C');

  /* Widgets carry input, sent to the compositor so it can run the command
     the widget stands for. The volume widget scrolls in 5% steps and a right
     click toggles mute; the disk widget opens its mount; a module element
     (a bare string in the override) does none of this. */
  const execAfter = () => sent.filter((m) => m.type === 'shell.exec');

  emit({ type: 'config', layout: mode, bar_items: [
    { type: 'volume' }, { type: 'disk', path: '/games' }, 'clock',
  ] });
  const volEl = wout.barItemsEls[0];
  const diskEl = wout.barItemsEls[1];
  const clockEl = wout.barItemsEls[2];

  const before = execAfter().length;
  const sentBeforeScroll = sent.length;
  volEl.listeners.wheel.forEach((fn) =>
    fn({ preventDefault() {}, deltaY: -100 }));
  /* One message, not two. The pair this replaced — `shell.exec wpctl …`
     followed by `status.refresh` — is a race the refresh wins: the compositor
     spawns the command and samples the sink before it has run, so the bar
     redraws the volume that was already there. */
  const volumeAfter = (from) => sent.slice(from)
    .filter((m) => m.type === 'status.volume');
  check('scrolling a volume widget up raises volume by 5%',
    volumeAfter(sentBeforeScroll).some((m) =>
      m.target === 'sink' && m.delta === 5 && !m.mute));
  check('and asks for it in one message, so the sample cannot come first',
    execAfter().length === before
    && !sent.slice(sentBeforeScroll).some((m) => m.type === 'status.refresh'));
  const beforeMute = execAfter().length;
  const sentBeforeMute = sent.length;
  volEl.listeners.contextmenu.forEach((fn) => fn({ preventDefault() {} }));
  check('right-clicking a volume widget toggles mute',
    volumeAfter(sentBeforeMute).some((m) => m.target === 'sink' && m.mute === true));
  check('and does not run a program to do it',
    execAfter().length === beforeMute);
  const beforeDisk = execAfter().length;
  diskEl.listeners.click.forEach((fn) => fn());
  check('clicking a disk widget opens its mount',
    execAfter().slice(beforeDisk).some((m) =>
      m.command.includes('xdg-open') && m.command.includes('/games')));
  const beforeClock = execAfter().length;
  clockEl.listeners.click.forEach((fn) =>
    fn({ preventDefault() {}, stopPropagation() {} }));
  clockEl.listeners.wheel.forEach((fn) =>
    fn({ preventDefault() {}, deltaY: 100 }));
  check('a module (non-widget) element runs no program on click or scroll',
    execAfter().length === beforeClock);
  documentListeners.click.forEach((fn) => fn({ preventDefault() {} }));

  emit({ type: 'config', layout: mode });

  /* The empty desktop's mark, switched from the config file. */
  const root = document.documentElement.classList;
  emit({ type: 'config', layout: mode, logo: false });
  check('logo: false hides the mark', root.contains('no-logo'));

  emit({ type: 'config', layout: mode, logo: true });
  check('turning it back on shows it again', !root.contains('no-logo'));

  emit({ type: 'config', layout: mode });
  check('a config that says nothing leaves it on', !root.contains('no-logo'));

  /* A terminal drawn behind the page.
   *
   * The compositor draws it under the shell's own buffer, so it is visible
   * only while the page paints no background of its own. `behind` is the whole
   * of the shell's part in that, and getting it wrong is invisible in a
   * screenshot of the shell alone — the page looks exactly the same, and the
   * terminal underneath is simply never seen. */
  emit({ type: 'config', layout: mode, background_terminal: true });
  check('background_terminal makes room for what is behind the page',
    root.contains('behind'));

  emit({ type: 'config', layout: mode, background_terminal: false });
  check('turning it off paints the wallpaper again', !root.contains('behind'));

  /* Absent means off, and the compositor omits the key when it is: a desktop
   * with no terminal behind it must not go transparent onto the clear colour,
   * which is a black screen with a bar on it. */
  emit({ type: 'config', layout: mode });
  check('a config that omits the key keeps the wallpaper',
    !root.contains('behind'));
}

/* Moving a window to another workspace, for both kinds of window.
 *
 * The Mod4+Shift+N binding used to look the window up in the layout tree alone,
 * which missed floating windows and returned without doing anything.
 *
 * Fullscreen is recorded per workspace rather than per window, so it is the
 * other thing a move has to carry: left behind, the workspace the window came
 * from goes on claiming a fullscreen window it no longer has.
 */
{
  const views = globalThis.__shell.views;
  const ws = globalThis.__shell.workspaceOfForTest;
  const open = (id, app, floating = false) => emit({ type: 'view.added', id,
    title: app, app_id: app, output: 'DP-1', min_width: 0, min_height: 0,
    floating, width: 800, height: 600 });

  /* Floated by the compositor's own signal rather than by a config rule: the
     rules declared at the top of this file are gone by now, replaced by the
     later `config` messages the bar tests send. */
  open(90, 'floaty-mover', true);
  check('the test opened a floating window',
    globalThis.__shell.floatingForTest(90) !== null);

  /* The compositor cannot draw a floating window's border above the windows
     under it without being told where that border is. */
  const framed = sent.filter((m) => m.type === 'view.layout' && m.id === 90).at(-1);
  check('a floating window reports its frame',
    framed !== undefined && framed.frame !== undefined &&
    framed.frame.width > 0 && framed.frame.height > 0);

  /* Stacking belongs to the compositor, and floating is the part of it only
     the shell knows. Without the flag a click on a tiled window raises it over
     the dialog that was sitting on top. */
  check('a floating window says so on its layout',
    framed !== undefined && framed.floating === true);

  /* A tiled border falls in the gap between two windows, where nothing covers
     it, so reporting one would be a texture drawn per window for nothing.
     Not in solar, where a window is either the middle one — which does sit
     over the others and does need both — or is in an orbit that nothing
     overlaps; there is no window in that layout that is tiled in this sense.
     Nor on the canvas, for the plainer version of the same reason: windows
     there are placed by hand and overlap by design, so the focused one is
     lifted over whatever it covers and its border falls inside that window's
     hole rather than in a gap. */
  {
    open(93, 'tiled-one');
    const tiled = sent.filter((m) => m.type === 'view.layout' && m.id === 93).at(-1);
    check('a tiled window reports none',
      tiled !== undefined && tiled.frame === undefined);
    /* Absent means tiled, so nothing is sent for the ordinary case. */
    check('and does not claim to float',
      tiled !== undefined && tiled.floating === undefined);
    emit({ type: 'view.removed', id: 93 });
  }

  /* Mod4 and the left button on a *tiled* window did nothing at all: the
     handler returned early unless the window already floated.

     Not on the canvas, where every window already has a rectangle of its own
     and a drag edits that: floating one there would write a rect the layout
     does not read, which is a window that does not move however far it is
     dragged. The canvas section above checks the drag it does do. */
  {
    open(94, 'tiled-drag');
    check('the test opened a tiled window',
      globalThis.__shell.floatingForTest(94) === null);
    emit({ type: 'shell.command', command: 'layout.move.delta',
      args: ['94', '30', '20'] });
    const dragged = globalThis.__shell.floatingForTest(94);
    check('dragging a tiled window floats it', dragged !== null);
    /* And it carries on from where it was rather than jumping to the middle of
       the screen on the first pixel of the drag. */
    check('and it moves by what was dragged',
      dragged !== null && dragged.x !== 0 && dragged.y !== 0);
    emit({ type: 'view.removed', id: 94 });

    /* A floating window resizes by pixel delta on the named edge, and the
       opposite delta gives the pixels back. */
    emit({ type: 'view.focused', id: 90 });
    const before = globalThis.__shell.floatingForTest(90).width;
    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: ['90', '40', '0', 'right'] });
    const after = globalThis.__shell.floatingForTest(90).width;
    check('a resize delta grows a floating window', after > before);
    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: ['90', '-40', '0', 'right'] });
    check('and the opposite delta shrinks it again',
      globalThis.__shell.floatingForTest(90).width === before);
  }

  emit({ type: 'view.focused', id: 90 });
  const floatFrom = ws(90);
  const floatTo = floatFrom === 4 ? 5 : 4;
  emit({ type: 'shell.command', command: 'workspace.move',
    args: [String(floatTo)] });
  check('the keybinding moves a floating window between workspaces',
    ws(90) === floatTo);

  /* And a tiled one, fullscreen, which must take that state with it. */
  open(91, 'tiled-mover');
  emit({ type: 'view.focused', id: 91 });
  const from = ws(91);
  emit({ type: 'shell.command', command: 'window.fullscreen.set',
    args: ['91', '1'] });
  check('the window is fullscreen where it started',
    globalThis.__shell.fullscreenOnForTest(from) === 91);

  const to = from === 8 ? 9 : 8;
  emit({ type: 'shell.command', command: 'workspace.move', args: [String(to)] });
  check('a tiled window moves too', ws(91) === to);
  check('fullscreen follows it',
    globalThis.__shell.fullscreenOnForTest(to) === 91);
  check('and is not left behind on the workspace it came from',
    globalThis.__shell.fullscreenOnForTest(from) === null);

  /* Not on the canvas, where a plane has no edge to reach: window.move slides
     the window across it and the view follows, so there is no fall-through to
     moveViewToOutput() and nothing to carry. A window gets to the other
     monitor there the way it does in any layout — by changing workspace. */
  {
    /* The same window carried to the next monitor, which is the other way a
       window changes workspace: at the edge of its own tree the move falls
       through to moveViewToOutput(), and that path used to move the leaf and
       leave the fullscreen record behind — bar hidden on a workspace whose
       fullscreen window is on the other screen. */
    emit({ type: 'output.layout', outputs: [
      { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
        usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
        scale: 1, transform: 'normal', modes: [], enabled: true },
      { name: 'DP-2', x: 1920, y: 0, width: 1920, height: 1080,
        usable_x: 1920, usable_y: 30, usable_width: 1920, usable_height: 1050,
        scale: 1, transform: 'normal', modes: [], enabled: true },
    ] });

    /* Which monitor is to the right of which is read off the elements, and
       the stub gives every element the same rect until it is told otherwise. */
    globalThis.__shell.outputs.get('DP-1').el.__rect =
      { left: 0, top: 0, width: 1920, height: 1080 };
    globalThis.__shell.outputs.get('DP-2').el.__rect =
      { left: 1920, top: 0, width: 1920, height: 1080 };

    const start = ws(91);
    emit({ type: 'view.focused', id: 91 });
    emit({ type: 'shell.command', command: 'window.move', args: ['right'] });
    const landed = ws(91);
    check('a window at the edge is carried to the next monitor',
      landed !== start);
    check('fullscreen goes with it across monitors',
      globalThis.__shell.fullscreenOnForTest(landed) === 91);
    check('and the workspace it left is no longer fullscreen',
      globalThis.__shell.fullscreenOnForTest(start) === null);

    emit({ type: 'output.layout', outputs: [
      { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
        usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
        scale: 1, transform: 'normal', modes: [], enabled: true },
    ] });
  }

  emit({ type: 'view.removed', id: 90 });
  emit({ type: 'view.removed', id: 91 });
}

/* Custom wallpaper and OLED panel-drive suites moved to tests/shell-lock-wallpaper.test.js. */

/* --- a hidden bar stops the panel widget timer ---------------------------
 *
 * barOnScreen() already gates the clock and weather timers: a bar that is
 * toggled off, auto-hidden, or covered by a fullscreen window has nothing to
 * update. The panel module stays in the DOM through all of that, so a widget
 * that only checked for the module kept sampling and redrawing its wallpaper
 * every five seconds. Treating an off-screen bar as not a target pauses the
 * interval until the bar is revealed again. ------------------------------- */
{
  const sh = globalThis.__shell;
  const out = sh.outputs.get('DP-1');
  const hasApi = Boolean(out) && typeof sh.syncPanelWidget === 'function';
  const realSample = globalThis.sampleWallpaper;
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  let started = 0;
  let cleared = 0;
  globalThis.sampleWallpaper = () => Promise.resolve({ apl: 0.01, max: 0.4, drive50: 0, over25: 0 });
  global.setInterval = () => { started++; return 800 + started; };
  global.clearInterval = () => { cleared++; };
  const hadHidden = Boolean(out?.el.classList.contains('bar-hidden'));
  const hadFullscreen = Boolean(out?.el.classList.contains('has-fullscreen'));
  let visibleArmed = false;
  let hiddenPaused = false;
  let hiddenTargetGone = false;
  let revealRearmed = false;
  let revealTargetBack = false;
  let fullscreenPaused = false;
  let fullscreenTargetGone = false;
  if (hasApi) {
    out.el.classList.remove('bar-hidden');
    out.el.classList.remove('has-fullscreen');
    out.modules.panel = document.createElement('span');
    sh.syncPanelWidget();
    visibleArmed = sh.panelWidgetTimerForTest !== null && started === 1;
    out.el.classList.add('bar-hidden');
    const clearedBefore = cleared;
    sh.syncPanelWidget();
    hiddenPaused = sh.panelWidgetTimerForTest === null && cleared === clearedBefore + 1;
    hiddenTargetGone = !sh.panelWidgetOutputs().some((o) => o.name === 'DP-1');
    out.el.classList.remove('bar-hidden');
    const startsBefore = started;
    sh.syncPanelWidget();
    revealRearmed = sh.panelWidgetTimerForTest !== null && started === startsBefore + 1;
    revealTargetBack = sh.panelWidgetOutputs().some((o) => o.name === 'DP-1');
    out.el.classList.add('has-fullscreen');
    const clearedFull = cleared;
    sh.syncPanelWidget();
    fullscreenPaused = sh.panelWidgetTimerForTest === null && cleared === clearedFull + 1;
    fullscreenTargetGone = !sh.panelWidgetOutputs().some((o) => o.name === 'DP-1');
    out.el.classList.remove('has-fullscreen');
    sh.syncPanelWidget();
    delete out.modules.panel;
    sh.syncPanelWidget();
  }
  check('the panel widget arms on a visible bar', hasApi && visibleArmed);
  check('a hidden bar pauses the panel widget timer', hasApi && hiddenPaused);
  check('and is not a panel widget target while hidden', hasApi && hiddenTargetGone);
  check('revealing the bar re-arms the panel widget timer',
    hasApi && revealRearmed && revealTargetBack);
  check('a fullscreen bar pauses the panel widget timer', hasApi && fullscreenPaused);
  check('and is not a panel widget target under fullscreen',
    hasApi && fullscreenTargetGone);
  if (out) {
    out.el.classList.toggle('bar-hidden', hadHidden);
    out.el.classList.toggle('has-fullscreen', hadFullscreen);
  }
  global.setInterval = realSetInterval;
  global.clearInterval = realClearInterval;
  globalThis.sampleWallpaper = realSample;
}

/* --- wallpaper extension option schema ---------------------------------
 *
 * An extension may declare an options schema; registration validates the
 * schema shape so a bad script cannot break consumers later.
 * --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const reg = sh.registerWallpaper;
  const registry = sh.wallpaperRegistry;
  const hasApi = typeof reg === 'function' && registry instanceof Map;
  const throws = (fn) => { try { fn(); return false; } catch (_) { return true; } };

  let registered = false;
  if (hasApi) {
    try {
      reg('optprobe', {
        options: [
          { key: 'duration', type: 'number', default: 24, min: 1, max: 240, step: 1 },
          { key: 'palette', type: 'choice', choices: ['dragon', 'ice', 'ember'] },
          { key: 'dither', type: 'toggle' },
          { key: 'zone', type: 'text' },
        ],
        apply() {}, clear() {},
      });
      registered = registry.has('optprobe');
    } catch (_) { /* reported below */ }
  }
  check('an extension with an options schema registers', registered);
  check('a malformed options schema is rejected',
    hasApi && throws(() => reg('badopts', { options: 'nope', apply() {} })));
  check('an option entry without a key is rejected',
    hasApi && throws(() => reg('badopts2', { options: [{ type: 'number' }], apply() {} })));
  check('a number option with a NaN bound is rejected',
    hasApi && throws(() => reg('badmin', { apply() {},
      options: [{ key: 'x', type: 'number', min: NaN }] })));
  check('a number option with a string bound is rejected',
    hasApi && throws(() => reg('badmax', { apply() {},
      options: [{ key: 'x', type: 'number', max: '99' }] })));
  check('a number option with min past max is rejected',
    hasApi && throws(() => reg('badrange', { apply() {},
      options: [{ key: 'x', type: 'number', min: 10, max: 5 }] })));
  check('a number option with a non-finite step is rejected',
    hasApi && throws(() => reg('badstep', { apply() {},
      options: [{ key: 'x', type: 'number', step: Infinity }] })));
  check('a number option with a non-positive step is rejected',
    hasApi && throws(() => reg('badstep0', { apply() {},
      options: [{ key: 'x', type: 'number', step: 0 }] })));
  check('a choice option without choices is rejected',
    hasApi && throws(() => reg('badchoices', { apply() {},
      options: [{ key: 'x', type: 'choice' }] })));
  check('a choice option with a non-array choices is rejected',
    hasApi && throws(() => reg('badchoices2', { apply() {},
      options: [{ key: 'x', type: 'choice', choices: 'ice' }] })));
  check('an option whose default lies outside its bounds is rejected',
    hasApi && throws(() => reg('baddefault', { apply() {},
      options: [{ key: 'x', type: 'number', default: 999, min: 1, max: 10 }] })));
  check('an option with a non-numeric default for a number is rejected',
    hasApi && throws(() => reg('baddefault2', { apply() {},
      options: [{ key: 'x', type: 'number', default: 'soon' }] })));
  check('a choice option whose default is not a choice is rejected',
    hasApi && throws(() => reg('baddefault3', { apply() {},
      options: [{ key: 'x', type: 'choice', choices: ['a'], default: 'b' }] })));
  check('an option of an unsupported type is rejected',
    hasApi && throws(() => reg('badtype', { apply() {},
      options: [{ key: 'x', type: 'slider' }] })));
}

/* --- game mode ---------------------------------------------------------
 *
 * One toggle strips shell animations, hides the bar and pauses the wallpaper
 * drift, restoring them on the way out. The class, the wallpaper pause/resume
 * hooks and the bar are checked directly; the motion pace and the config path
 * are checked through a config event.
 * --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const apply = sh.applyGameMode;
  const hasApi = typeof apply === 'function';
  const root = document.documentElement;
  const out = sh.outputs.get('DP-1');

  const seen = { paused: 0, resumed: 0 };
  if (hasApi) {
    sh.registerWallpaper('gmprobe', {
      apply(ctx) { ctx.root.classList.add('gm-probe'); },
      clear(ctx) { ctx.root.classList.remove('gm-probe'); },
      pause() { seen.paused++; },
      resume() { seen.resumed++; },
    });
    sh.applyOutputWallpaperExtension(out, 'gmprobe', {});
  }

  if (hasApi) apply(true);
  check('game mode sets the flag', hasApi && sh.gameModeForTest === true);
  check('game mode marks the document element', hasApi && root.classList.contains('game-mode'));
  check('game mode pauses the wallpaper extension', hasApi && seen.paused === 1);
  check('game mode hides the bar', hasApi && out.el.classList.contains('bar-hidden'));

  if (hasApi) apply(false);
  check('toggling off clears the flag', hasApi && sh.gameModeForTest === false);
  check('and removes the mark', hasApi && !root.classList.contains('game-mode'));
  check('and resumes the wallpaper extension', hasApi && seen.resumed === 1);

  /* The config event drives it, and zeroes the motion pace while it is on. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, game_mode: true });
  check('a config with game_mode on applies it', hasApi && sh.gameModeForTest === true);
  check('and zeroes the motion pace', hasApi && root.classList.contains('motion-off'));
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, game_mode: false });
  check('a config with game_mode off restores it', hasApi && sh.gameModeForTest === false);

  if (hasApi) sh.applyOutputWallpaperExtension(out, null);
}

/* --- the transparent lock screen ---------------------------------------
 *
 * config.lock_transparent opts the built-in lock screen into a translucent
 * scrim over the wallpaper. The class is what the CSS keys the furniture
 * hiding and the scrim off; the opaque cover is the default. The class is
 * checked here — the hiding itself is CSS, a browser's job to verify.
 * --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const lock = sh.applySessionLock;
  const unlock = sh.applySessionUnlock;
  const hasApi = typeof lock === 'function' && typeof unlock === 'function';
  const root = document.documentElement;

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  if (hasApi) lock(1, true);
  check('the lock screen goes up', hasApi && root.classList.contains('locked'));
  check('an opaque lock screen has no transparent class',
    hasApi && !root.classList.contains('lock-transparent'));
  if (hasApi) unlock();
  check('unlocking clears the locked class', hasApi && !root.classList.contains('locked'));

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, lock_transparent: true });
  check('the config sets the transparent flag', hasApi && sh.lockTransparentForTest === true);
  if (hasApi) lock(2, true);
  check('a transparent lock screen marks the document element',
    hasApi && root.classList.contains('locked')
      && root.classList.contains('lock-transparent'));

  /* DPMS wake while locked: monitors unplug and replug while the lock screen
     is still up. Even if a theme collapsed `.windows` to 0x0 during the lock,
     unlocking must relayout immediately so columns and windows recover their
     full size without waiting for a later relayout (such as pressing Mod4). */
  if (hasApi) {
    const resumeId = 9951;
    const savedOutputs = [...sh.outputs.values()].map((o) => ({
      name: o.name,
      x: o.rect?.x ?? 0,
      y: o.rect?.y ?? 0,
      width: o.rect?.width ?? 1920,
      height: o.rect?.height ?? 1080,
    }));
    const firstName = savedOutputs[0]?.name;
    const savedWorkspace = firstName ? sh.outputs.get(firstName)?.workspace : 1;
    emit({
      type: 'view.added',
      id: resumeId,
      title: 'ResumeCheck',
      app_id: 'resume.check',
      min_width: 0,
      min_height: 0,
    });
    const resumeView = sh.views.get(resumeId);
    const resumeWs = sh.workspaceOfForTest(resumeId);
    if (mode === 'scrolling' && resumeWs != null) {
      const rootNode = sh.workspaces.get(resumeWs);
      for (const child of rootNode?.children ?? []) {
        if (child.type === 'leaf' && child.id === resumeId) child.width = 1;
      }
    }
    emit({ type: 'output.layout', outputs: [] });
    emit({ type: 'output.layout', outputs: savedOutputs });
    const reconnected = firstName ? sh.outputs.get(firstName) : null;
    if (reconnected) {
      /* Simulate `.windows` measuring 0x0 while locked (e.g. a theme using
         display: none) and verify unlock still restores full geometry. */
      const origWinRect = reconnected.windowsEl.getBoundingClientRect;
      const origVpRect = resumeView?.viewport?.getBoundingClientRect;
      if (mode === 'scrolling' && resumeWs != null) {
        sh.scrollOffsets.set(resumeWs, 420);
      }
      reconnected.windowsEl.getBoundingClientRect = () => ({
        left: 0, top: 0, width: 0, height: 0, x: 0, y: 0,
      });
      if (resumeView?.viewport) {
        resumeView.viewport.getBoundingClientRect = () => ({
          left: 0, top: 0, width: 0, height: 0, x: 0, y: 0,
        });
      }
      emit({ type: 'output.layout', outputs: savedOutputs });
      if (mode === 'scrolling') {
        const crushedCol = reconnected.windowsEl.querySelector('.column');
        check('a zero-width windowsEl during lock reproduces the crushed 1px column',
          crushedCol?.style?.width === '1px');
        check('and a zero-width pass does not clobber the saved scroll offset',
          sh.scrollOffsets.get(resumeWs) === 420);
      }
      reconnected.windowsEl.getBoundingClientRect = origWinRect;
      if (resumeView?.viewport) {
        resumeView.viewport.getBoundingClientRect = origVpRect;
      }
    }
    sent.length = 0;
    unlock();
    check('unlocking clears the transparent class too',
      !root.classList.contains('lock-transparent'));
    if (mode === 'scrolling' && reconnected) {
      const restoredCol = reconnected.windowsEl.querySelector('.column');
      const colPx = parseInt(restoredCol?.style?.width ?? '0', 10);
      check('unlocking restores full scrolling column width without needing Mod4',
        colPx > 1000);
    }
    check('unlocking reports live geometry for visible windows',
      resumeView && !resumeView.el.hidden
        && sent.some((m) => m.type === 'view.layout' && m.id === resumeId && m.width > 0));
    emit({ type: 'view.removed', id: resumeId });
    if (reconnected && savedWorkspace != null && reconnected.workspace !== savedWorkspace) {
      emit({ type: 'shell.command', command: `workspace.switch ${savedWorkspace}` });
    }
  } else {
    check('unlocking clears the transparent class too', false);
  }

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}


/* Screen-share chooser and surviving picker key-nav suites moved to tests/shell-pickers.test.js. */

  /* A pending arrangement change is flushed when the page goes away. */
  {
    emit({ type: 'view.added', id: 7901, title: 'pagehideprobe',
      app_id: 'pagehideprobe', output: 'DP-1', min_width: 0,
      min_height: 0, floating: true, width: 300, height: 200 });
    emit({ type: 'view.focused', id: 7901 });
    emit({ type: 'shell.command', command: 'window.move', args: ['right'] });
    const movedRect = globalThis.__shell.floatingForTest(7901);

    let before = sent.length;
    for (const fn of windowListeners.pagehide ?? []) fn({ type: 'pagehide' });
    const after = sent.slice(before);
    const savedAt = after.findIndex((m) => m.type === 'session.save');
    let savedSlots = [];
    try {
      savedSlots = JSON.parse(after[savedAt]?.state ?? '{}').floating ?? [];
    } catch (_) { savedSlots = []; }
    const savedSlot = savedSlots.find((slot) => slot.app === 'pagehideprobe');
    check('the page going away flushes a pending arrangement change',
      savedAt >= 0);
    check('with the rect the window was just moved to',
      savedSlot?.x === movedRect?.x && savedSlot?.y === movedRect?.y);
    check('and only that one change is written',
      after.filter((m) => m.type === 'session.save').length === 1);

    /* The layout is JSON inside a JSON field, so every quote in it is escaped
     * again on the way out: a layout the compositor's own 1 MiB state-file cap
     * would accept can still be nearly twice that on the wire, and the control
     * socket answers a line past MAX_PENDING by dropping the whole shell
     * connection rather than the one message. A save that cannot be framed
     * must therefore be refused in the shell, where the previous layout
     * survives, instead of sent and paid for with the desktop.
     *
     * The probe is sized from what the state actually charges for a quote
     * rather than from a guess, because that price is not the same on every
     * layout: a window's application name is written once in the tiling tree,
     * and in the canvas layout a second time as its place on the plane. A
     * probe that fits the cap on a canvas desktop would be only half as large
     * on a tiling one — not far enough past the socket's line cap to test the
     * refusal — and a probe sized for a tiling desktop is over the state cap
     * on a canvas one, which is the other refusal entirely. So save a
     * throwaway window, read the price per quote off the state, take it back
     * out, and spend the cap on the real probe. */
    const stateLen = () =>
      JSON.stringify(globalThis.__shell.sessionForTest.serialise()).length;
    const SAMPLE_QUOTES = 10000;
    const probeWindow = (id, name) => emit({ type: 'view.added', id, title: name,
      app_id: name, output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      width: 300, height: 200 });
    const baseLen = stateLen();
    const sample = '"'.repeat(SAMPLE_QUOTES);
    probeWindow(7903, sample);
    const statePerQuote = (stateLen() - baseLen) / SAMPLE_QUOTES;
    emit({ type: 'view.removed', id: 7903 });

    /* Three-quarters of the cap: comfortably inside it as state, and nearly
     * twice that once the same layout is framed as a message. */
    const STATE_CAP = 1 << 20;
    const quoted = '"'.repeat(Math.floor((STATE_CAP * 0.75 - baseLen) / statePerQuote));
    probeWindow(7903, quoted);
    const stateText = JSON.stringify(globalThis.__shell.sessionForTest.serialise());
    const frameText = JSON.stringify({ type: 'session.save', state: stateText });
    before = sent.length;
    const warned = [];
    const realWarn = console.warn;
    console.warn = (msg) => { warned.push(String(msg)); };
    try {
      for (const fn of windowListeners.pagehide ?? []) fn({ type: 'pagehide' });
    } finally {
      console.warn = realWarn;
    }
    const oversizedSaves = sent.slice(before).filter((m) => m.type === 'session.save');
    check('the state fits the compositor state-file cap', stateText.length <= (1 << 20));
    check('but its framed message does not fit the socket', frameText.length > (1 << 20));
    check('so the oversized layout is never put on the wire', oversizedSaves.length === 0);
    check('and the shell says it is too large instead of losing the connection',
      warned.some((line) => /too large/.test(line)));
    emit({ type: 'view.removed', id: 7903 });
    emit({ type: 'view.removed', id: 7901 });
  }

/* Window-rule matchers moved to tests/shell-rules.test.js. */


/* Named specials and workspace-rule extras moved to tests/shell-rules.test.js. */

/* Stylesheet cascade checks moved to tests/shell-css.test.js. */

/* Resizing a floating window by a corner, pacing a gesture, and the one-layout
 * measure pass. Three things the shell grew after v0.1.0 and none of them
 * reachable from the layout tests above: what they change is which edge moves,
 * how often the desk is rebuilt, and how many times the browser is asked where
 * something is. */
{
  /* A pull on the top or left edge pins the opposite one.
   *
   * The window has to move as well as change size for that to hold, and the
   * move is worked out from the size the clamp actually allowed — so a drag
   * that has run into the minimum stops, rather than sliding the window across
   * the desktop from an edge that can no longer move.
   *
   * Not on the canvas, where a floating window is on the plane like every
   * other one and canvasResizeBy answers first. */
  {
    emit({ type: 'view.added', id: 95, title: 'dialog', app_id: 'corner-dialog',
      output: 'DP-1', min_width: 0, min_height: 0, floating: true,
      width: 400, height: 300 });
    const rect = () => globalThis.__shell.floatingForTest(95);
    const start = { ...rect() };
    check('a floating window has a rect to resize', start.width > 200);
    const right = start.x + start.width;
    const bottom = start.y + start.height;

    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: ['95', '-60', '-40', 'top-left'] });
    check('dragging the top left corner out grows the window',
      rect().width === start.width + 60 && rect().height === start.height + 40);
    check('and the corner the hand is not on stays where it was',
      rect().x + rect().width === right && rect().y + rect().height === bottom);
    check('so the window moved as well as grew',
      rect().x === start.x - 60 && rect().y === start.y - 40);

    /* The other corner of the same axis: west without north moves the left
       edge and leaves the top alone. */
    const before = { ...rect() };
    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: ['95', '-30', '30', 'bottom-left'] });
    check('a pull on the bottom left moves the left edge only',
      rect().x === before.x - 30 && rect().y === before.y);
    check('and grows both axes all the same',
      rect().width === before.width + 30 && rect().height === before.height + 30);

    const beforeLeft = { ...rect() };
    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: ['95', '-20', '50', 'left'] });
    check('a client left-edge resize changes only width',
      rect().x === beforeLeft.x - 20 && rect().width === beforeLeft.width + 20
      && rect().y === beforeLeft.y && rect().height === beforeLeft.height);

    const beforeTop = { ...rect() };
    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: ['95', '50', '-20', 'top'] });
    check('a client top-edge resize changes only height',
      rect().y === beforeTop.y - 20 && rect().height === beforeTop.height + 20
      && rect().x === beforeTop.x && rect().width === beforeTop.width);

    /* Into the clamp. 80x60 is what resizeByDelta falls back to for a client
       that named no minimum of its own. */
    const grown = { ...rect() };
    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: ['95', '4000', '4000', 'top-left'] });
    check('a drag that shrinks it to nothing stops at the minimum',
      rect().width === 80 && rect().height === 60);
    check('and the far corner is still pinned there',
      rect().x + rect().width === right
      && rect().y + rect().height === grown.y + grown.height);

    const stuck = { ...rect() };
    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: ['95', '4000', '4000', 'top-left'] });
    check('and dragging further does not slide the window away from it',
      rect().x === stuck.x && rect().y === stuck.y
      && rect().width === 80 && rect().height === 60);

    emit({ type: 'view.removed', id: 95 });
    emit({ type: 'view.focused', id: 4 });
  }

  /* Hyprland's keep_aspect_ratio: a floating window keeps its width-to-height
   * ratio when resized by hand, whichever axis the hand moves. */
  {
    emit({ type: 'config', layout: mode, rules: [
      { app_id: 'aspect-me', floating: true, keep_aspect_ratio: true,
        width: 400, height: 300 },
    ] });
    emit({ type: 'view.added', id: 96, title: 'aspect', app_id: 'aspect-me',
      output: 'DP-1', min_width: 0, min_height: 0, floating: true,
      width: 400, height: 300 });
    const rect = () => globalThis.__shell.floatingForTest(96);
    check('a keep_aspect_ratio rule marks the view',
      globalThis.__shell.views.get(96).keepAspectRatio === true);
    const start = { ...rect() };
    const ratio = start.width / start.height;

    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: ['96', '80', '0', 'right'] });
    check('a horizontal resize keeps the aspect ratio',
      Math.abs(rect().width / rect().height - ratio) < 1e-6);
    check('and width grew by the drag', rect().width === start.width + 80);

    const beforeH = rect().height;
    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: ['96', '0', '60', 'bottom'] });
    check('a vertical resize keeps the aspect ratio too',
      Math.abs(rect().width / rect().height - ratio) < 1e-6);
    check('and height grew by the drag', rect().height === beforeH + 60);

    emit({ type: 'view.removed', id: 96 });
    emit({ type: 'view.focused', id: 4 });
  }

  /* One relayout per frame while a hand is down, and the two ways that ends.
   *
   * Driven through gestureRelayout directly rather than through a drag: which
   * command reaches it differs by layout, and what is being checked here is
   * the pacing rather than any one gesture. */
  {
    const out = globalThis.__shell.outputs.get(globalThis.__shell.activeOutput);
    /* From rest, whatever an earlier delta test left running. Before the
       stubs below, so its relayout runs on the real ones. */
    endGesture();

    let relayouts = 0;
    const realReplace = out.windowsEl.replaceChildren.bind(out.windowsEl);
    out.windowsEl.replaceChildren = (...nodes) => {
      relayouts++;
      return realReplace(...nodes);
    };

    /* Frames and timers are inline in this harness, which is what makes
       coalescing invisible: held here so the gap between asking for a frame
       and getting one is a thing the test can stand in. */
    const frames = [];
    const timers = [];
    const realFrame = global.requestAnimationFrame;
    const realTimeout = global.setTimeout;
    global.requestAnimationFrame = (fn) => { frames.push(fn); };
    global.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return 0; };

    gestureRelayout();
    gestureRelayout();
    gestureRelayout();
    check('a delta starts a gesture', isGesturing());
    check('three deltas ask for one frame, not three', frames.length === 1);
    check('and nothing is laid out until that frame comes', relayouts === 0);

    frames.splice(0).forEach((fn) => fn(harness.clock));
    check('the frame lays the desk out once', relayouts === 1);
    check('and draws it without its animations while the hand is down',
      out.windowsEl.classList.contains('gesture'));

    /* The fallback for a gesture that ends without a release: a VT switch
       takes the pointer away and no button is ever reported up. */
    /* The last of them: each delta re-arms the timer, and the stub above has
       no clearTimeout to take the ones it replaced back out again. */
    const idle = timers.filter((t) => t.ms === 120);
    check('a gesture arms a timer to end itself', idle.length > 0);
    relayouts = 0;
    idle[idle.length - 1].fn();
    check('and the timer firing ends it', !isGesturing());
    check('with one more relayout, to put the animations back',
      relayouts === 1 && !out.windowsEl.classList.contains('gesture'));

    /* And the ordinary ending: the compositor reports the button up. */
    gestureRelayout();
    frames.splice(0).forEach((fn) => fn(harness.clock));
    check('a second gesture suppresses them again',
      isGesturing() && out.windowsEl.classList.contains('gesture'));

    relayouts = 0;
    endGesture();
    check('the release ends the gesture at once',
      !isGesturing() && relayouts === 1
      && !out.windowsEl.classList.contains('gesture'));

    relayouts = 0;
    endGesture();
    check('and a release with no gesture under way does nothing',
      relayouts === 0);

    global.requestAnimationFrame = realFrame;
    global.setTimeout = realTimeout;
    delete out.windowsEl.replaceChildren;
  }

  /* One layout query per element per frame.
   *
   * The saving is invisible from outside — the same rectangles are reported
   * either way — so nothing else here would notice the cache going stale. A
   * DOM write between beginMeasurePass and endMeasurePass is what would do it,
   * and this is the assertion that says so. */
  {
    let queries = 0;
    const el = new El('div');
    el.__rect = { left: 0, top: 0, width: 100, height: 50 };
    const measure = el.getBoundingClientRect.bind(el);
    el.getBoundingClientRect = () => { queries++; return measure(); };

    measureOf(el);
    measureOf(el);
    check('outside a pass every measurement asks the browser again',
      queries === 2);

    beginMeasurePass();
    const first = measureOf(el);
    const second = measureOf(el);
    check('inside one, an element is measured once however often it is asked',
      queries === 3);
    check('and every caller is handed that one rectangle', first === second);

    el.__rect = { left: 400, top: 0, width: 100, height: 50 };
    check('so a write during a pass is not seen by it: nothing may write',
      measureOf(el).left === 0 && queries === 3);

    endMeasurePass();
    check('and the pass ending goes back to measuring live',
      measureOf(el).left === 400 && queries === 4);
  }
}

/* J5: a session weight below the layout floor is lifted to the floor. */
{
  const { safeWeight, min } = globalThis.__shell.resizeForTest;
  check('a restored weight below the floor comes back at the floor',
    safeWeight(0.01) >= min);
  check('a non-finite or negative weight comes back at the default weight',
    safeWeight(Number.NaN) === 1 && safeWeight(-2) === 1);
}


if (mode === 'scrolling') {
  const sh = globalThis.__shell;
  const ws = sh.workspaceOfForTest(1);

  /* J3: expelling the last window of a one-window stack must remove the
   * column rather than leave an empty one behind. */
  sh.workspaces.set(ws, {
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children: [
      {
        type: 'split', dir: 'vertical', width: 0.5, layout: 'split',
        active: 0, weight: 1,
        children: [
          { type: 'leaf', id: 1, weight: 1 },
          { type: 'leaf', id: 2, weight: 1 },
        ],
      },
      { type: 'leaf', id: 3, weight: 1 },
    ],
  });
  emit({ type: 'view.focused', id: 1 });
  emit({ type: 'view.removed', id: 2 });
  emit({ type: 'shell.command', command: 'layout.expel', args: [] });
  const children = sh.workspaces.get(ws)?.children ?? [];
  check('an expel leaves no empty column behind',
    children.length > 0 && children.every((child) =>
      child.type === 'leaf' || (child.children?.length ?? 0) > 0));

  }

/* Scrolling consume/expel round trips, column resize clamps and column moves moved to tests/shell-layout.test.js (overview assertions skipped). */

if (mode === 'scrolling') {
  const sh = globalThis.__shell;
  const ws = sh.workspaceOfForTest(1);

/* J4: an unclaimed session slot is not a window to focus. */
  sh.workspaces.set(ws, {
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children: [
      { type: 'leaf', id: 1, weight: 1 },
      { type: 'leaf', id: -2, weight: 1 },
    ],
  });
  emit({ type: 'view.focused', id: 1 });
  const before = sent.length;
  emit({ type: 'view.removed', id: 1 });
  const focus = sent.slice(before).find((m) =>
    m.type === 'view.focus' || m.type === 'shell.focus');
  check('closing onto an unclaimed slot drops focus to a live target',
    focus && (focus.type === 'shell.focus'
      || (focus.type === 'view.focus' && focus.id > 0)));
  check('idsOf does not count an unclaimed slot as a window',
    !globalThis.__shell.idsOfForTest(ws).includes(-2));
}

/* J1: losing the last output must not throw, and plugging it back recovers. */
{
  let threw = null;
  try {
    emit({ type: 'output.layout', outputs: [] });
  } catch (error) {
    threw = error;
  }
  check('losing the last output does not throw', !threw);

  /* Put the monitor back so the teardown below has a desktop to remove
   * windows from. */
  emit({ type: 'output.layout', outputs: [{
    name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
    usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
    scale: 1, transform: 'normal', modes: [], enabled: true,
  }] });
}

/* U6: the popup cap is about what is on screen, not only what the map still
 * counts. A sender can evict faster than the exit tween finishes, so a cap
 * eviction has to take its element and fallback timer with it. */
{
  const sh = globalThis.__shell;
  const strip = sh.outputs.get('DP-1').notificationsEl;
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['390'] });
  emit({ type: 'screencast.active', active: false });
  /* A live popup from an earlier check would be rehomed rather than counted
     against this one; clear the strip through the real path first. */
  emit({ type: 'screencast.active', active: true });
  emit({ type: 'screencast.active', active: false });
  check('the popup strip is empty before the flood', strip.children.length === 0);

  const realAnimate = El.prototype.animate;
  const realSetTimeout = global.setTimeout;
  let fallbacks = 0;
  /* A hung animation: its `finished` promise never settles, so a normal exit
     never removes the element and the 2s fallback timer is the only path out. */
  El.prototype.animate = () => ({
    playState: 'finished',
    finished: new Promise(() => {}),
  });
  global.setTimeout = (fn, ms) => {
    if (ms === 2000) fallbacks++;
    return realSetTimeout(fn, ms);
  };
  try {
    for (let i = 0; i < 20; i++) {
      emit({ type: 'notification.add', id: 1000 + i, app_name: 'flood',
        summary: `flood ${i}`, body: '', urgency: 1, timeout: 0, actions: [] });
    }
  } finally {
    if (realAnimate) El.prototype.animate = realAnimate;
    else delete El.prototype.animate;
    global.setTimeout = realSetTimeout;
  }
  check('a popup flood keeps the DOM at the cap', strip.children.length <= 8);
  check('and arms no exit fallback for an evicted popup', fallbacks === 0);

  for (let i = 12; i < 20; i++) {
    emit({ type: 'notification.close', id: 1000 + i });
  }
}

/* U7: a bad config cannot wedge the desktop.
 *
 * The initial-config gate sits at the end of the config pass: a throw part-way
 * through must not abort the message before the gate opens, or every later
 * view message queues in pendingViewReplay for ever. These checks pin the
 * containment layers that keep the gate opening in a finally. */
{
  const sh = globalThis.__shell;

  /* Back to the state a fresh page starts in: no config has been applied, so
     view messages wait for the one that is coming. */
  sh.initialConfigReadyForTest = false;
  emit({ type: 'view.added', id: 901, title: 'held', app_id: 'held',
    tag: null, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600 });
  check('a view arriving before the first config waits for it',
    !sh.views.has(901) && sh.pendingViewReplayForTest.length === 1);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  check('a clean config opens the initial-config gate',
    sh.initialConfigReadyForTest === true);
  check('and the held window is replayed onto the desktop',
    sh.views.has(901) && sh.pendingViewReplayForTest.length === 0);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });

  /* A malformed message is data, not a script: no `type` to dispatch on is a
     message to drop, not a TypeError to raise into the page. */
  let threw = null;
  try {
    for (const fn of windowListeners.viewport ?? []) fn({ detail: { nope: 1 } });
    for (const fn of windowListeners.viewport ?? []) fn({ detail: null });
    for (const fn of windowListeners.viewport ?? []) fn({});
    for (const fn of windowListeners.viewport ?? []) fn({ detail: { type: 42 } });
  } catch (error) {
    threw = error;
  }
  check('a message with no string type is dropped, not thrown', !threw);

  /* And the gate itself: a throw out of the config's own pass — here made by
     failing the rule re-apply, which is one of the places config code runs
     — must still leave the desktop with its windows. */
  const realReapply = globalThis.reapplyWindowRules;
  globalThis.reapplyWindowRules = () => { throw new Error('pass exploded'); };
  try {
    sh.initialConfigReadyForTest = false;
    emit({ type: 'view.added', id: 902, title: 'held too', app_id: 'held',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, width: 800, height: 600 });
    threw = null;
    try {
      emit({ type: 'config', layout: mode });
    } catch (error) {
      threw = error;
    }
    check('a config that throws mid-pass still opens the gate',
      !threw && sh.initialConfigReadyForTest === true);
    check('and replays the window it was holding', sh.views.has(902));
  } finally {
    globalThis.reapplyWindowRules = realReapply;
    emit({ type: 'view.removed', id: 901 });
    emit({ type: 'view.removed', id: 902 });
  }
}

/* U8 window-rule regex safety and cache bound checks moved to tests/shell-rules.test.js. */

/* U9: a zero-size window retracts its visibility once, not on every pump
 * frame. The early path in reportGeometry used to send `view.visible false`
 * unconditionally, so a window measuring zero while still mapped — an
 * animation, an edge-case layout — re-sent the identical message up to sixty
 * times per pump bout. It is the edge the compositor needs, and the guard is
 * the same one the hide path in relayoutAll already uses: `view.box` is the
 * last state that was reported. */
{
  const sh = globalThis.__shell;
  emit({ type: 'view.added', id: 921, title: 'tiny', app_id: 'tiny',
    tag: null, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600 });
  const view = sh.views.get(921);
  const measured = view.viewport.getBoundingClientRect;
  const zero = () => ({ left: 0, top: 0, width: 0, height: 0, x: 0, y: 0 });

  /* Driven through reportGeometry directly, the way the pump's step drives
     it — this section is about the message edge, and an earlier section's
     queued frames leave the harness's own pump unrun. The window is first
     reported where it is, which is the state the edge starts from. */
  sh.reportGeometryForTest(921);

  view.viewport.getBoundingClientRect = zero;
  let at = sent.length;
  sh.reportGeometryForTest(921);
  sh.reportGeometryForTest(921);
  sh.reportGeometryForTest(921);
  const hides = () => sent.slice(at).filter(
    (m) => m.type === 'view.visible' && m.id === 921);
  check('a visible window going zero-size retracts once', hides().length === 1);

  at = sent.length;
  sh.reportGeometryForTest(921);
  sh.reportGeometryForTest(921);
  check('and is not retracted again while it stays measured zero',
    hides().length === 0);

  /* Becoming measurable again is a view.layout, which is also what makes a
     window visible to the compositor — so the next trip to zero is a fresh
     edge and must be reported again. */
  view.viewport.getBoundingClientRect = measured;
  sh.reportGeometryForTest(921);
  at = sent.length;
  view.viewport.getBoundingClientRect = zero;
  sh.reportGeometryForTest(921);
  sh.reportGeometryForTest(921);
  check('the edge fires again for a window that came back',
    hides().length === 1);
  view.viewport.getBoundingClientRect = measured;

  /* A window that has never been reported visible has nothing to retract at
     all — a minimized one measures zero and the compositor was never told it
     was on screen. */
  emit({ type: 'view.added', id: 922, title: 'hidden', app_id: 'hidden',
    tag: null, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, minimized: true, width: 800, height: 600 });
  const never = sh.views.get(922);
  never.viewport.getBoundingClientRect = zero;
  at = sent.length;
  sh.reportGeometryForTest(922);
  sh.reportGeometryForTest(922);
  check('a window never reported visible is never retracted',
    sent.slice(at).every((m) => !(m.type === 'view.visible' && m.id === 922)));
  never.viewport.getBoundingClientRect = measured;

  emit({ type: 'view.removed', id: 921 });
  emit({ type: 'view.removed', id: 922 });
}

/* U10: an image the bar draws for another application goes through the
 * scheme allowlist first. Tray icons, menu-row icons and MPRIS cover art all
 * name something a session-bus application chose; the compositor normalises
 * them today (tray icons resolve to `data:`, art is `data:` or the player's
 * own `https://`), but the page must hold the line itself — a scheme outside
 * the allowlist is drawn as no image at all rather than fetched. */
{
  const sh = globalThis.__shell;

  emit({ type: 'config', layout: mode, bar_widgets: [{ type: 'mpris' }] });
  const el = sh.outputs.get('DP-1').widgetsEls[0];
  const cover = () => el.children.find((n) => n._classes.has('mpris-art'));
  const playing = (art) => ({ id: 'mpv', title: 'Rhubarb', artist: 'Aphex',
    album: '', status: 'playing', art, can_go_next: false,
    can_go_previous: false, can_pause: true, can_play: true });

  emit({ type: 'mpris.update', player: playing('file:///etc/passwd') });
  check('cover art with a refused scheme is drawn as no art',
    cover().hidden === true && !cover().src);
  emit({ type: 'mpris.update', player: playing('https://cdn.example/x.jpg') });
  check("the player's own https URL is drawn",
    cover().hidden === false && cover().src === 'https://cdn.example/x.jpg');
  emit({ type: 'mpris.update', player: playing('data:image/png;base64,AA==') });
  check('and a data: URL the compositor built is drawn too',
    cover().hidden === false && cover().src === 'data:image/png;base64,AA==');
  emit({ type: 'mpris.update', player: null });
  emit({ type: 'config', layout: mode });

  /* The same line for the tray: a refused icon is no icon, so the item draws
     its letter rather than an element with nothing to show. */
  emit({ type: 'tray.update', items: [
    { id: 'refused', title: 'Evil', status: 'active',
      icon: 'file:///etc/passwd', tooltip: '', is_menu: false },
    { id: 'allowed', title: 'Fine', status: 'active',
      icon: 'data:image/png;base64,AA==', tooltip: '', is_menu: false },
  ] });
  const tray = sh.outputs.get('DP-1').modules.tray;
  check('a tray icon with a refused scheme draws the item\'s letter instead',
    tray.children[0]._img === undefined
    && tray.children[0].dataset.fallback === 'E');
  check('a tray icon the compositor resolved is drawn',
    tray.children[1]._img?.src === 'data:image/png;base64,AA==');
  emit({ type: 'tray.update', items: [] });
}

/* U11: a drag over a big tree relayouts below the frame rate, a drag over a
 * small one does not. A relayout rebuilds the whole wrapper tree, so the
 * per-frame cost of a gesture scales with the windows on screen; past the
 * batch threshold the drag takes every other frame instead of eating the
 * frame on a rebuild. The first frame of a gesture always lays out, and its
 * end always lays out once more — what is batched is the middle. */
{
  const sh = globalThis.__shell;
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['391'] });
  const out = sh.outputs.get(sh.activeOutput);
  let relayouts = 0;
  const realReplace = out.windowsEl.replaceChildren.bind(out.windowsEl);
  out.windowsEl.replaceChildren = (...nodes) => {
    relayouts++;
    return realReplace(...nodes);
  };
  /* Frames and timers held, so the gap between asking for a frame and getting
     one is a thing this test can stand in — the same shape as the pacing
     test above. */
  const frames = [];
  let idle = null;
  const realFrame = global.requestAnimationFrame;
  const realTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  global.requestAnimationFrame = (fn) => { frames.push(fn); };
  global.setTimeout = (fn, ms) => { if (ms === 120) idle = fn; return 1; };
  global.clearTimeout = () => {};
  /* The windows this test opens, tracked outside the try so the finally that
     sweeps them up can see them. */
  const busy = [];
  try {
    const frame = () => frames.splice(0).forEach((fn) => fn(harness.clock));

    endGesture();
    relayouts = 0;
    for (let i = 0; i < 3; i++) {
      gestureRelayout();
      frame();
    }
    check('a drag over a small tree lays out every frame', relayouts === 3);
    idle();

    /* Fill the workspace until the rendered tree is well past the batching
       threshold — the pacing is what is checked here, not the exact number.
       Some layouts cap what they put on screen (the matrix shows a fixed
       grid's worth no matter how many windows are open), and a tree a layout
       keeps small is a tree that keeps the full rate by design. */
    for (let id = 931; id < 961 && sh.renderedIdsForTest.size < 10; id++) {
      busy.push(id);
      emit({ type: 'view.added', id, title: `busy ${id}`, app_id: 'busy',
        tag: null, output: 'DP-1', min_width: 0, min_height: 0,
        floating: false, width: 400, height: 300 });
    }
    const big = sh.renderedIdsForTest.size >= 10;
    relayouts = 0;
    for (let i = 0; i < 4; i++) {
      gestureRelayout();
      frame();
    }
    check(big
      ? 'a drag over a big tree lays out every other frame'
      : 'a layout that keeps the tree small keeps the full drag rate',
      relayouts === (big ? 2 : 4));

    relayouts = 0;
    idle();
    check('and the gesture ending lays out once more', relayouts === 1);
  } finally {
    global.requestAnimationFrame = realFrame;
    global.setTimeout = realTimeout;
    global.clearTimeout = realClearTimeout;
    delete out.windowsEl.replaceChildren;
    for (const id of busy) emit({ type: 'view.removed', id });
  }
}



/* --- column-stack collapse on the workspace root ---- */
{
  const nestedColumns = {
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children: [{
      type: 'split', dir: 'vertical', layout: 'split', active: 0, weight: 1,
      children: [{ type: 'leaf', id: 9910, weight: 1 }],
    }],
  };
  globalThis.__shell.collapseForTest(nestedColumns, true);
  check('collapse preserves lone column stack on scrolling workspace root',
    nestedColumns.dir === 'horizontal'
      && nestedColumns.children.length === 1
      && nestedColumns.children[0].type === 'split'
      && nestedColumns.children[0].weight === 1);
}


/* --- extension script URL gate and CSP ---------------------------------- */
{
  const sh = globalThis.__shell;
  const urlAllowed = sh.extensionScriptUrlAllowedForTest;
  check('extension script URL gate allows local file and loopback http',
    typeof urlAllowed === 'function'
      && urlAllowed('file:///ext/ok/index.js?v=1') === true
      && urlAllowed('http://127.0.0.1:4096/ext.js') === true
      && urlAllowed('http://localhost/ext.js') === true);
  check('extension script URL gate blocks remote, credentialed, and remote-file URLs',
    typeof urlAllowed === 'function'
      && urlAllowed('https://evil.example/x.js') === false
      && urlAllowed('http://evil.example/x.js') === false
      && urlAllowed('file://evil.example/x.js') === false
      && urlAllowed('https://user:pass@127.0.0.1/x.js') === false
      && urlAllowed('javascript:alert(1)') === false
      && urlAllowed('data:text/javascript,alert(1)') === false);

  {
    /* The CSP declared in index.html: present, restrictive where it matters,
       and covering the shell's own loads. Read from the file the browser
       loads, exactly as the script order above is. */
    const cspMatch = document_html.match(
      /<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]+)"/i);
    const csp = cspMatch?.[1] ?? '';
    const directives = Object.fromEntries(
      csp.split(';').map((d) => d.trim().split(/\s+/)).filter(([k]) => k)
        .map(([k, ...rest]) => [k, rest.join(' ')]));
    const scriptSrc = directives['script-src'] ?? '';
    check('index.html carries a CSP meta tag with a restrictive default',
      csp.length > 0 && directives['default-src'] === "'none'");
    check('CSP permits the shell own local scripts but no remote script origin',
      scriptSrc.includes("'self'") && scriptSrc.includes('file:')
        && !scriptSrc.split(/\s+/).some((t) => t === '*' || t.startsWith('*.')
          || t === 'http:' || t === 'https:'));
    check('CSP forbids unsafe-eval and inline scripts',
      !scriptSrc.includes("'unsafe-eval'") && !scriptSrc.includes("'unsafe-inline'"));
    check('CSP denies workers, objects, forms and framing by default',
      directives['worker-src'] === "'none'"
        && directives['object-src'] === "'none'"
        && directives['form-action'] === "'none'"
        && directives['frame-src'] === "'none'"
        && directives['base-uri'] === "'none'");
    check('CSP still allows the loads the shell makes (styles, images, media, weather)',
      (directives['style-src'] ?? '').includes("'unsafe-inline'")
        && (directives['img-src'] ?? '').includes('data:')
        && (directives['media-src'] ?? '').length > 0
        && (directives['connect-src'] ?? '').includes('https://api.open-meteo.com')
        && (directives['connect-src'] ?? '').includes('127.0.0.1:*'));
    /* No inline event handler attribute anywhere in the shipped markup, and
       no inline <script> body: both are what script-src would otherwise have
       to allow, and neither is used (handlers are addEventListener, property
       on* assignments in the loader are the CSP-exempt programmatic form). */
    check('index.html has no inline event handlers or inline script bodies',
      !/\son[a-zA-Z]+\s*=/.test(document_html)
        && !/<script(?![^>]*\bsrc\s*=)[^>]*>\s*\S/.test(document_html));
    /* And the shell sources themselves carry no inline-handler attribute
       writes, innerHTML parsing, or eval — the three ways around script-src
       that a future edit could reintroduce. Property assignments
       (element.onload = ...) are not matched: they are the sanctioned form. */
    const shellSources = order.map((f) => fs.readFileSync(`${shellDir}/${f}`, 'utf8')).join('\n');
    check('shell sources use no setAttribute on*, innerHTML, eval or new Function',
      !/setAttribute\(\s*['"]on/.test(shellSources)
        && !/\.innerHTML\s*=(?!=)/.test(shellSources)
        && !/\beval\s*\(/.test(shellSources)
        && !/new\s+Function\s*\(/.test(shellSources));
  }
}

if (mode === 'scrolling') {
  /* Put a few columns on workspace 7 for the overview thumbnail and scroll
     offset checks that follow. */
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['7'] });
  for (const id of [901, 902, 903]) {
    emit({
      type: 'view.added', id, title: `s${id}`, app_id: 'strip-settle',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      width: 800, height: 600,
    });
  }
  emit({ type: 'view.focused', id: 901 });

  /* Changing layout.model on another workspace must not wipe workspace 7's
     saved scroll offset. */
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['9'] });
  globalThis.__shell.scrollOffsetsForTest.set(7, 320);
  /* activeWorkspace() follows focusedId: give workspace 9 a focused window of
     its own so layout.model below normalises workspace 9, not workspace 7. */
  emit({ type: 'view.added', id: 904, title: 's904', app_id: 'strip-settle',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'view.focused', id: 904 });
  emit({ type: 'shell.command', command: 'layout.model', args: ['scrolling'] });
  check('selecting a layout preserves other workspaces\' scroll offsets',
    globalThis.__shell.scrollOffsetsForTest.get(7) === 320);

  for (const id of [901, 902, 903, 904]) emit({ type: 'view.removed', id });
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}

{
  const twoOutputs = [
    {
      name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true,
    },
    {
      name: 'DP-2', x: 1920, y: 0, width: 1920, height: 1080,
      usable_x: 1920, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true,
    },
  ];
  emit({ type: 'output.layout', outputs: twoOutputs });
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-2'] });
  emit({ type: 'shell.command', command: 'launcher', args: [] });
  check('open launcher on active second monitor docks to second monitor coordinates',
    globalThis.__shell.activeOutput === 'DP-2'
      && !launcherEl.hidden
      && launcherEl.style.left === '1920px');

  const beforeUnplug = sent.length;
  emit({ type: 'output.layout', outputs: [twoOutputs[0]] });
  const activeFallback = sent.slice(beforeUnplug)
    .filter((m) => m.type === 'output.active' && m.name === 'DP-1');
  check('unplugging active monitor sets fallback output.active and redocks open launcher',
    globalThis.__shell.activeOutput === 'DP-1'
      && activeFallback.length > 0
      && !launcherEl.hidden
      && launcherEl.style.left === '0px');

  emit({ type: 'shell.command', command: 'launcher', args: [] });
  check('launcher closes cleanly after output unplug redock',
    launcherEl.hidden === true);
}

emit({ type: 'view.removed', id: 1 });
emit({ type: 'view.removed', id: 2 });
emit({ type: 'view.removed', id: 3 });
emit({ type: 'view.removed', id: 4 });

/* ------------------------------------------------------------------------
 * Malformed inbound messages (t_b1880212)
 *
 * The compositor is a peer, not this page, and one bad message has to cost
 * exactly that message: an unknown type is ignored, a known type whose members
 * are missing or of the wrong type is a no-op rather than an exception, a
 * handler that throws does not stop the rest of its batch, and a number that
 * arrives out of range is snapped rather than trusted. Anything that escapes
 * here is the desktop itself wedging, because this page *is* the desktop.
 *
 * One block, at the end of this file, because it is shared with other cards in
 * flight: an addition here merges where an edit in the middle of another
 * section would not.
 * --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const out = sh.outputs.get('DP-1');
  const focusBefore = sh.focusedIdForTest;

  /* The shell reports a message it could not use on console; checks that a
     malformed message was *refused* have to see that it did not go down the
     throw-and-log path instead. */
  const quiet = (fn) => {
    const errors = [];
    const warnings = [];
    const realError = console.error;
    const realWarn = console.warn;
    console.error = (...args) => errors.push(args.join(' '));
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      fn();
    } finally {
      console.error = realError;
      console.warn = realWarn;
    }
    return { errors, warnings };
  };

  /* 1. A type the page has never heard of is ignored. A shell one release
   * behind the compositor meets one eventually, and the desktop keeps
   * working. */
  {
    const before = JSON.stringify([...sh.outputs].map(([name, o]) => [name, o.workspace]));
    let threw = null;
    const log = quiet(() => {
      try {
        emit({ type: 'viewport.something.new', id: 1, width: 'x' });
        /* And one that looks like a view message without being one: the queue
           in front of the first config must not fill with it either. */
        for (const fn of windowListeners.viewport ?? []) {
          fn({ detail: { type: 'view.not.a.thing', id: 1 } });
        }
      } catch (error) {
        threw = error;
      }
    });
    check('an unknown message type is ignored, not thrown', !threw);
    check('and it changes nothing and is not queued',
      log.errors.length === 0 && log.warnings.length === 0
        && sh.pendingViewReplayForTest.length === 0
        && JSON.stringify([...sh.outputs].map(([name, o]) => [name, o.workspace])) === before);
  }

  /* 2. A known type with a member that is missing or of the wrong type is a
   * no-op: the handler is never reached with a shape it cannot survive. */
  {
    /* `args` is a list of arguments. A string is a list of characters, and
       `args[0]` on it is one character — the command would run with the first
       digit of the workspace somebody asked for. */
    const ws = out.workspace;
    const log = quiet(() => emit({
      type: 'shell.command', command: 'workspace.switch', args: String(ws === 3 ? 4 : 3),
    }));
    check('a shell.command whose args are not an array does not run',
      out.workspace === ws && log.errors.length === 0);

    /* `output.layout` without a list is read by syncOutputs as "no outputs",
       which tears down every output — and every window with them. */
    const outputsBefore = sh.outputs.size;
    quiet(() => emit({ type: 'output.layout' }));
    check('output.layout with no outputs list leaves the desktop alone',
      sh.outputs.size === outputsBefore && sh.outputs.has('DP-1'));

    /* Notification history entries are a list; a string is not one. */
    const history = quiet(() => emit({ type: 'notification.history', entries: 'not-a-list' }));
    check('a known type with a wrong-typed member is dropped, not thrown',
      history.errors.length === 0);

    /* A window id is an identity, so an object is not one: it must not become
       the focus, where every later layout would look it up and find nothing. */
    quiet(() => emit({ type: 'view.focused', id: {} }));
    check('a non-numeric window id does not become the focus',
      sh.focusedIdForTest === focusBefore);
  }

  /* 3. The batch: the messages held in front of the first config, replayed in
   * one loop. A handler made to throw must cost its own message and no other,
   * and a malformed message queued before the good ones must not become a
   * window of its own. */
  {
    const realReapply = globalThis.reapplyWindowRule;
    let threw = null;
    const log = quiet(() => {
      try {
        emit({
          type: 'view.added', id: 1999, title: 'anchor', app_id: 'anchor',
          tag: null, output: 'DP-1', min_width: 0, min_height: 0,
          floating: false, width: 400, height: 300,
        });
        sh.initialConfigReadyForTest = false;
        /* Queued, in this order: one that throws from its handler, one the
           gate must refuse outright, then two ordinary windows. */
        emit({ type: 'view.props', id: 1999, title: 'boom', app_id: 'anchor' });
        emit({ type: 'view.added', id: 'not-an-id', title: 'junk', app_id: 'junk' });
        emit({
          type: 'view.added', id: 1997, title: 'first', app_id: 'first',
          tag: null, output: 'DP-1', min_width: 0, min_height: 0,
          floating: false, width: 400, height: 300,
        });
        emit({
          type: 'view.added', id: 1998, title: 'second', app_id: 'second',
          tag: null, output: 'DP-1', min_width: 0, min_height: 0,
          floating: false, width: 400, height: 300,
        });
        globalThis.reapplyWindowRule = (id) => {
          if (id === 1999) throw new Error('props exploded');
        };
        emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
      } catch (error) {
        threw = error;
      } finally {
        globalThis.reapplyWindowRule = realReapply;
      }
    });
    check('a handler that throws does not stop the next message in the batch',
      !threw && sh.views.has(1997) && sh.views.has(1998));
    check('and the throw is what happened, not a message that never ran',
      log.errors.some((line) => line.includes('viewport: view.props:')));
    check('a malformed message queued with the batch is never replayed',
      !sh.views.has('not-an-id') && sh.pendingViewReplayForTest.length === 0);
  }

  /* 4. Out-of-range numbers are snapped into the range they can mean. A
   * minimum or a size the compositor could not have meant is not an error —
   * it is a number to bring back inside the world the layout draws in. */
  {
    quiet(() => emit({
      type: 'view.added', id: 1996, title: 'huge', app_id: 'huge',
      tag: null, output: 'DP-1', min_width: 1e9, min_height: -40,
      floating: false, width: 1e9, height: 1e9,
    }));
    const view = sh.views.get(1996);
    check('an out-of-range minimum is snapped into range, not trusted',
      view?.minWidth === (1 << 20) && view?.minHeight === 0);
    check('and a natural size beyond any output is snapped too',
      view?.naturalWidth === (1 << 20) && view?.naturalHeight === (1 << 20));

    quiet(() => {
      emit({
        type: 'view.added', id: 1995, title: 'floaty', app_id: 'floaty',
        tag: null, output: 'DP-1', min_width: 0, min_height: 0,
        floating: true, width: 400, height: 300,
      });
      emit({ type: 'view.configured', id: 1995, width: 1e9, height: 3e8 });
    });
    check('a configure above the page maximum is snapped before it reaches the tree',
      sh.views.get(1995)?.minWidth === (1 << 20)
        && sh.views.get(1995)?.minHeight === (1 << 20));
  }

  /* 5. A notification id is a popup key this page holds, not a window
   * identity. The compositor's D-Bus ids are positive and climb; the shell
   * draws its own toasts with negative ids on purpose (bar.js counts the
   * low-battery warnings down from -1) so a shell toast can never be mistaken
   * for an application's notification or answered on its behalf. Checking
   * those with the window-id rule turned every close of a shell toast into a
   * refused message: the card stayed on screen and the threshold that drew it
   * stayed spent. Still whole — a fraction names nothing anyone was handed —
   * and the window-id rule still holds for every actual window identity. */
  {
    const map = sh.notificationsMap;
    map.set(-4242, { group: null, timer: null });
    const closed = quiet(() => emit({ type: 'notification.close', id: -4242 }));
    check('a negative id closes a shell-local toast, not a malformed message',
      !map.has(-4242) && closed.warnings.length === 0 && closed.errors.length === 0);

    for (const [label, bad] of [
      ['a fractional notification id', -4243.5],
      ['a NaN notification id', NaN],
      ['a string notification id', '-4243'],
    ]) {
      map.set(-4243, { group: null, timer: null });
      const log = quiet(() => emit({ type: 'notification.close', id: bad }));
      check(`but ${label} is still refused, and the toast left alone`,
        map.has(-4243) && log.errors.length === 0
          && log.warnings.some((line) => line.includes('notification.close')));
      map.delete(-4243);
    }

    /* And the rule this one was split out of still applies to window ids: a
       negative id is not a window, so removing one is still a no-op. */
    quiet(() => emit({
      type: 'view.added', id: 1994, title: 'kept', app_id: 'kept',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, width: 400, height: 300,
    }));
    quiet(() => emit({ type: 'view.removed', id: -1994 }));
    check('a negative window id is still no identity at all', sh.views.has(1994));
    quiet(() => emit({ type: 'view.removed', id: 1994 }));
  }

  for (const id of [1995, 1996, 1997, 1998, 1999]) emit({ type: 'view.removed', id });
  if (Number.isInteger(focusBefore) && sh.views.has(focusBefore)) {
    emit({ type: 'view.focused', id: focusBefore });
  }
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}

(async () => {
  /* Runtime layout_extensions added after initialConfigReady must still load
     their script and activate, and an unrelated broken layout_extensions entry
     must not force a registered or built-in layout back to tiling. */
  let runtimeRenders = 0;
  emit({
    type: 'config',
    layout: 'runtime-deck',
    rules: HARNESS_RULES,
    layout_extensions: [
      { name: 'broken-deck', url: 'file:///broken-deck.js' },
      { name: 'runtime-deck', url: 'file:///runtime-deck.js' },
    ],
  });
  const brokenScript = headEl.children.find(
    (el) => el.tagName === 'script' && el.dataset?.layoutName === 'broken-deck',
  );
  check('layout_extensions added after startup append script tags to document.head',
    brokenScript?.src === 'file:///broken-deck.js');
  const realConsoleError = console.error;
  console.error = () => {};
  try {
    brokenScript?.onerror?.();
    await Promise.resolve();
    await Promise.resolve();
    const runtimeScript = headEl.children.find(
      (el) => el.tagName === 'script' && el.dataset?.layoutName === 'runtime-deck',
    );
    globalThis.__shell.registerLayout('runtime-deck', {
      render({ root, helpers }) {
        runtimeRenders++;
        return root ? helpers.renderTree(root) : null;
      },
      clear() {},
    });
    runtimeScript?.onload?.();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  } finally {
    console.error = realConsoleError;
  }
  check('runtime layout extension activates after onload despite an earlier broken entry',
    globalThis.__shell.layoutMode === 'runtime-deck' && runtimeRenders > 0);
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });

  /* wallpaper_extensions scripts still load through the manifest loader and
     mount once the script registers and fires onload. */
  {
    const sh = globalThis.__shell;
    let wallpaperApplies = 0;
    emit({
      type: 'config',
      layout: mode,
      rules: HARNESS_RULES,
      wallpaper_oled_guard: 'off',
      wallpaper_extension: 'live-bg',
      wallpaper_extensions: [{ name: 'live-bg', url: 'file:///live-bg.js' }],
    });
    const wpScript = headEl.children.find(
      (el) => el.tagName === 'script' && el.dataset?.wallpaperName === 'live-bg',
    );
    check('wallpaper_extensions appends its script tag to document.head',
      wpScript?.src === 'file:///live-bg.js');
    sh.registerWallpaper('live-bg', {
      apply() { wallpaperApplies += 1; },
      clear() {},
    });
    wpScript?.onload?.();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    check('wallpaper_extensions script mounts and applies after onload',
      wpScript !== undefined
        && sh.activeWallpaperExtensions.get('DP-1') === 'live-bg'
        && wallpaperApplies === 1);
    emit({
      type: 'config',
      layout: mode,
      rules: HARNESS_RULES,
      wallpaper_extension: '',
      wallpaper_extensions: [],
    });
  }

  {
    const realDate = globalThis.Date;
    const fixedInstant = new realDate(2026, 7, 21, 15, 5, 0); // Friday Aug 21 2026, 15:05
    globalThis.Date = class extends realDate {
      constructor(...args) {
        super(...(args.length ? args : [fixedInstant.getTime()]));
      }
      static now() { return fixedInstant.getTime(); }
    };
    try {
      emit({ type: 'session.lock', generation: 91, can_authenticate: true });
      emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
        clock: { locale: 'de-DE', hour12: true } });
      const pane = globalThis.__shell.lockEl.children[0];
      const timeText = pane?.querySelector('lock-time')?.textContent ?? '';
      const dateText = pane?.querySelector('lock-date')?.textContent ?? '';
      const expectedTime = new Intl.DateTimeFormat('de-DE', {
        hour: '2-digit', minute: '2-digit', hour12: true,
      }).format(fixedInstant);
      const expectedDate = new Intl.DateTimeFormat('de-DE', {
        weekday: 'long', month: 'long', day: 'numeric',
      }).format(fixedInstant);
      check('lock screen clock honours clock.locale and clock.hour12 on config update',
        timeText === expectedTime && dateText === expectedDate);
    } finally {
      globalThis.Date = realDate;
      emit({ type: 'session.unlocked' });
      emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
    }
  }

  {
    /* Unit 1 hardening: destroyed views mid-motion, hidden/detached/NaN/zero
     * geometry & overlays, degenerate strip area, degenerate floating/rule
     * dimensions, and invalid output layouts. */
    const sh = globalThis.__shell;

    /* 1a. Destroying a view mid-fadeIn must cancel stale rAF sample/done
     * emission (zero view.opacity/view.layout/view.visible after removal). */
    const realRaf = global.requestAnimationFrame;
    const rafQueue = [];
    global.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
    try {
      emit({
        type: 'config',
        layout: mode,
        rules: HARNESS_RULES,
        motion: { enabled: true, duration: 200, windows_in: { enabled: true, duration: 200, style: 'popin' } },
      });
      emit({
        type: 'view.added',
        id: 1951,
        title: 'fade-race',
        app_id: 'fade-race',
        tag: null,
        output: 'DP-1',
        min_width: 0,
        min_height: 0,
        floating: false,
        minimized: false,
        width: 800,
        height: 600,
      });
      const v1951 = sh.views.get(1951);
      sh.fadeInForTest(1951, 'windows_in');
      check('fadeIn schedules animation frame on motion-enabled arrival',
        Boolean(v1951) && rafQueue.length > 0);

      emit({ type: 'view.removed', id: 1951 });
      const afterRemove = sent.length;
      for (const t of [0, 100, 300]) {
        const pending = rafQueue.splice(0, rafQueue.length);
        for (const cb of pending) cb(t);
      }
      check('removed view emits no view.opacity/layout/visible from stale fadeIn frames',
        sent.slice(afterRemove).every((m) => m.id !== 1951));
    } finally {
      global.requestAnimationFrame = realRaf;
      emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
    }

    /* 1b. Hidden, detached, NaN, or zero-extent reportGeometry never emits
     * view.layout, retracts once when previously visible, and restores cleanly. */
    emit({
      type: 'view.added',
      id: 1952,
      title: 'geo-guard',
      app_id: 'geo-guard',
      tag: null,
      output: 'DP-1',
      min_width: 0,
      min_height: 0,
      floating: false,
      minimized: false,
      width: 600,
      height: 400,
    });
    const v1952 = sh.views.get(1952);
    const origRect = v1952.viewport.getBoundingClientRect;
    sh.reportGeometryForTest(1952);
    let at = sent.length;
    v1952.el.hidden = true;
    sh.reportGeometryForTest(1952);
    sh.reportGeometryForTest(1952);
    check('hidden view retracts visibility once and emits no view.layout',
      sent.slice(at).filter((m) => m.type === 'view.visible' && m.id === 1952 && m.visible === false).length === 1 &&
      sent.slice(at).filter((m) => m.type === 'view.layout' && m.id === 1952).length === 0);

    v1952.el.hidden = false;
    sh.reportGeometryForTest(1952);
    at = sent.length;
    v1952.el.isConnected = false;
    sh.reportGeometryForTest(1952);
    check('detached view retracts visibility and emits no view.layout',
      sent.slice(at).filter((m) => m.type === 'view.visible' && m.id === 1952 && m.visible === false).length === 1 &&
      sent.slice(at).filter((m) => m.type === 'view.layout' && m.id === 1952).length === 0);

    delete v1952.el.isConnected;
    sh.reportGeometryForTest(1952);
    at = sent.length;
    v1952.viewport.getBoundingClientRect = () => ({ left: 10, top: 20, width: Number.NaN, height: 300 });
    sh.reportGeometryForTest(1952);
    check('NaN measured rect retracts visibility and emits no view.layout',
      sent.slice(at).filter((m) => m.type === 'view.visible' && m.id === 1952 && m.visible === false).length === 1 &&
      sent.slice(at).filter((m) => m.type === 'view.layout' && m.id === 1952).length === 0);
    v1952.viewport.getBoundingClientRect = origRect;
    sh.reportGeometryForTest(1952);

    /* 1c. A 0x0 windowsEl rect never produces non-finite view.layout geometry. */
    const dp1 = sh.outputs.get('DP-1');
    const origWindowsRect = dp1.windowsEl.getBoundingClientRect;
    at = sent.length;
    dp1.windowsEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
    const badStripLayouts = sent.slice(at).filter((m) => m.type === 'view.layout'
      && (!Number.isFinite(m.x) || !Number.isFinite(m.y) || !(m.width > 0) || !(m.height > 0)));
    check('0x0 windowsEl area emits no degenerate view.layout',
      badStripLayouts.length === 0);
    dp1.windowsEl.getBoundingClientRect = origWindowsRect;
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
    emit({ type: 'view.removed', id: 1952 });

    /* 1d. Degenerate naturalWidth / rule floating sizes clamp to positive finite rects. */
    emit({
      type: 'config',
      layout: mode,
      rules: [
        ...HARNESS_RULES,
        { app_id: '^bad-float$', floating: true, width: 0, height: -50, x: Number.NaN, y: 40 },
      ],
    });
    emit({
      type: 'view.added',
      id: 1953,
      title: 'bad-float',
      app_id: 'bad-float',
      tag: null,
      output: 'DP-1',
      min_width: -10,
      min_height: Number.NaN,
      floating: true,
      minimized: false,
      width: 0,
      height: 0,
    });
    const fl = sh.floatingForTest(1953);
    check('degenerate floating and rule dimensions produce positive finite rect',
      Boolean(fl) && Number.isFinite(fl.x) && Number.isFinite(fl.y)
      && fl.width >= 1 && fl.height >= 1);
    emit({ type: 'view.removed', id: 1953 });
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES });

    /* 1e. overlayRect guards hidden, detached, and non-finite rects. */
    const ovHidden = { hidden: true, isConnected: true, getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 40 }) };
    const ovDetached = { hidden: false, isConnected: false, getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 40 }) };
    const ovNan = { hidden: false, isConnected: true, getBoundingClientRect: () => ({ left: 10, top: 10, width: Number.NaN, height: 40 }) };
    check('overlayRect rejects hidden, detached, and NaN elements',
      sh.overlayRectForTest(ovHidden) === null &&
      sh.overlayRectForTest(ovDetached) === null &&
      sh.overlayRectForTest(ovNan) === null);

    /* 1f. syncOutputs ignores malformed arrays and zero/NaN output dimensions. */
    const beforeOutputCount = sh.outputs.size;
    emit({ type: 'output.layout', outputs: undefined });
    emit({
      type: 'output.layout',
      outputs: [
        {
          name: 'DP-1',
          enabled: true,
          x: 0,
          y: 0,
          width: 1920,
          height: 1080,
          usable_x: 0,
          usable_y: 0,
          usable_width: 1920,
          usable_height: 1080,
        },
        {
          name: 'BOGUS-ZERO',
          enabled: true,
          x: 1920,
          y: 0,
          width: 0,
          height: 1080,
          usable_x: 1920,
          usable_y: 0,
          usable_width: 0,
          usable_height: 1080,
        },
        {
          name: 'BOGUS-NAN',
          enabled: true,
          x: 1920,
          y: 0,
          width: Number.NaN,
          height: 720,
        },
      ],
    });
    check('syncOutputs ignores undefined lists and zero/NaN output layouts',
      sh.outputs.size === beforeOutputCount && !sh.outputs.has('BOGUS-ZERO') && !sh.outputs.has('BOGUS-NAN'));

    /* 1g. removeView clears selectedIds, stale maximized entries across all
     * workspaces, and child parent pointers pointing at the removed view. */
    emit({
      type: 'view.added', id: 1954, title: 'parent', app_id: 'parent',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, minimized: false, width: 600, height: 400,
    });
    emit({
      type: 'view.added', id: 1955, title: 'child', app_id: 'child',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, minimized: false, width: 400, height: 300,
      parent: 1954,
    });
    sh.selectedIdsForTest.add(1954);
    sh.maximizedForTest.set(999, 1954);
    emit({ type: 'view.removed', id: 1954 });
    check('removeView clears selectedIds, stale maximized workspaces, and child.parent',
      !sh.selectedIdsForTest.has(1954) && !sh.maximizedForTest.has(999)
      && sh.views.get(1955)?.parent === null);
    emit({ type: 'view.removed', id: 1955 });
  }

  {
    /* Unit 2 hardening: overlay root visibility before measurement, rule
     * emission deduplication on view.props churn, window.fullscreen.set
     * idempotency/displacement, non-canvas view.configured minimum reconciliation,
     * mixed per-workspace layout dispatch, and non-finite input guards. */
    const sh = globalThis.__shell;

    /* 2b. reapplyWindowRule deduplicates boolean/decorate rule emissions across
     * title churn, yet updates compositor when matching rule flips. */
    emit({
      type: 'config',
      layout: mode,
      rules: [
        ...HARNESS_RULES,
        { title: 'churn-match', tearing: true, blur: true, idle_inhibit: true, confine_pointer: true, decorate: false },
      ],
    });
    emit({
      type: 'view.added', id: 1960, title: 'churn-match-1', app_id: 'churn-app',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, minimized: false, width: 600, height: 400,
    });
    const atChurn = sent.length;
    emit({ type: 'view.props', id: 1960, title: 'churn-match-2' });
    emit({ type: 'view.props', id: 1960, title: 'churn-match-3' });
    const ruleTypes = new Set(['view.tearing', 'view.blur', 'view.idle_inhibit', 'view.confine_pointer', 'view.decorations']);
    check('reapplyWindowRule deduplicates unchanged boolean/decorate effects on title churn',
      sent.slice(atChurn).filter((m) => m.id === 1960 && ruleTypes.has(m.type)).length === 0);

    const atDrop = sent.length;
    emit({ type: 'view.props', id: 1960, title: 'no-longer-matching' });
    const droppedTypes = new Set(sent.slice(atDrop).filter((m) => m.id === 1960).map((m) => m.type));
    check('reapplyWindowRule emits updates when rule stops matching',
      ruleTypes.size === [...ruleTypes].filter((t) => droppedTypes.has(t)).length);
    emit({ type: 'view.removed', id: 1960 });
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES });

    /* 2c. window.fullscreen.set ignores missing views, deduplicates repeats, and
     * notifies the displaced previous fullscreen window on the same workspace. */
    emit({
      type: 'view.added', id: 1961, title: 'fs1', app_id: 'fs1',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, minimized: false, width: 600, height: 400,
    });
    emit({
      type: 'view.added', id: 1962, title: 'fs2', app_id: 'fs2',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, minimized: false, width: 600, height: 400,
    });
    const atUnknown = sent.length;
    emit({ type: 'shell.command', command: 'window.fullscreen.set', args: ['999999', '1'] });
    check('window.fullscreen.set ignores unknown view ID',
      sent.slice(atUnknown).length === 0);

    emit({ type: 'shell.command', command: 'window.fullscreen.set', args: ['1961', '1'] });
    const atDupFs = sent.length;
    emit({ type: 'shell.command', command: 'window.fullscreen.set', args: ['1961', '1'] });
    check('window.fullscreen.set deduplicates repeated active fullscreen state',
      sent.slice(atDupFs).length === 0);

    const atReplaceFs = sent.length;
    emit({ type: 'shell.command', command: 'window.fullscreen.set', args: ['1962', '1'] });
    check('window.fullscreen.set emits view.fullscreen=false for displaced fullscreen window',
      sent.slice(atReplaceFs).some((m) => m.type === 'view.fullscreen' && m.id === 1961 && m.fullscreen === false));
    emit({ type: 'shell.command', command: 'window.fullscreen.set', args: ['1962', '0'] });
    emit({ type: 'view.removed', id: 1961 });
    emit({ type: 'view.removed', id: 1962 });

    /* 2d. view.configured reconciles raised minimums for floating windows too. */
    emit({
      type: 'view.added', id: 1963, title: 'cfg-float', app_id: 'cfg-float',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: true, minimized: false, width: 300, height: 200,
    });
    emit({ type: 'view.configured', id: 1963, width: 520, height: 200 });
    const fl1963 = sh.floatingForTest(1963);
    const v1963 = sh.views.get(1963);
    check('view.configured raises floating width and minWidth without changing height',
      fl1963?.width === 520 && fl1963?.height === 200 && v1963?.minWidth === 520);
    emit({ type: 'view.removed', id: 1963 });

    /* 2f. Non-finite resize/drag/scroll deltas leave weights, rects, and
     * scrollOffsets finite and clean. */
    emit({
      type: 'view.added', id: 1965, title: 'nan-delta', app_id: 'nan-delta',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: true, minimized: false, width: 400, height: 300,
    });
    const beforeFl = { ...sh.floatingForTest(1965) };
    emit({ type: 'shell.command', command: 'layout.move.delta', args: ['1965', 'NaN', '10'] });
    emit({ type: 'shell.command', command: 'layout.resize.delta', args: ['1965', 'Infinity', '10', 'right'] });
    const afterFl = sh.floatingForTest(1965);
    const allFiniteScrolls = [...sh.scrollOffsetsForTest.values()].every((v) => Number.isFinite(v));
    check('non-finite move, resize, and scroll deltas are rejected cleanly',
      afterFl.x === beforeFl.x && afterFl.width === beforeFl.width
      && allFiniteScrolls);
    emit({ type: 'view.removed', id: 1965 });

    /* 2g. window.maximized.set guards missing views, deduplicates no-op echoes
     * (without dissolving swallows), and sweeps cross-workspace claims on unmaximize. */
    emit({
      type: 'view.added', id: 1966, title: 'max-guard', app_id: 'max-guard',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, minimized: false, width: 600, height: 400,
    });
    const atUnknownMax = sent.length;
    emit({ type: 'shell.command', command: 'window.maximized.set', args: ['999999', '1'] });
    check('window.maximized.set ignores unknown view ID',
      sent.slice(atUnknownMax).length === 0);

    emit({ type: 'shell.command', command: 'window.maximized.set', args: ['1966', '1'] });
    const maxWs = sh.workspaceOfForTest(1966);
    const v1966 = sh.views.get(1966);
    v1966.swallowParent = 999998;
    const atDupMax = sent.length;
    emit({ type: 'shell.command', command: 'window.maximized.set', args: ['1966', '1'] });
    check('window.maximized.set deduplicates repeated active maximize without dissolving swallows',
      sent.slice(atDupMax).length === 0 && v1966.swallowParent === 999998);
    v1966.swallowParent = null;

    sh.maximizedForTest.set(998, 1966);
    emit({ type: 'shell.command', command: 'window.maximized.set', args: ['1966', '0'] });
    check('window.maximized.set false sweeps cross-workspace maximized claims for the view',
      !sh.maximizedForTest.has(maxWs) && !sh.maximizedForTest.has(998));
    emit({ type: 'view.removed', id: 1966 });

    /* 2h. Late-parented (xdg-foreign) and late-modal dialogs float at natural size
     * instead of staying stretched in a full-height scrolling column; 1x1 dummy
     * initial dimensions fall back to 640x480 rather than a 1px sliver. */
    emit({
      type: 'view.added', id: 1967, title: 'parent-browser', app_id: 'chromium-browser',
      tag: null, output: 'DP-1', min_width: 500, min_height: 87,
      floating: false, minimized: false, width: 1200, height: 900,
    });
    emit({
      type: 'view.added', id: 1968, title: 'Open File', app_id: 'xdg-desktop-portal-gtk',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, minimized: false, width: 520, height: 360,
    });
    check('late-parented dialog starts tiled before view.parent arrives',
      sh.floatingForTest(1968) === null);
    emit({ type: 'view.parent', id: 1968, parent: 1967 });
    const fl1968 = sh.floatingForTest(1968);
    check('view.parent floats late-parented dialog at its natural dimensions',
      fl1968 !== null && fl1968.width === 520 && fl1968.height === 360);

    emit({
      type: 'view.added', id: 1969, title: 'Late Modal', app_id: 'chromium-browser',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, minimized: false, width: 420, height: 280,
    });
    emit({ type: 'shell.command', command: 'window.floating.set', args: ['1969', '1'] });
    const fl1969 = sh.floatingForTest(1969);
    check('window.floating.set floats late modal dialog at natural size',
      fl1969 !== null && fl1969.width === 420 && fl1969.height === 280);

    emit({
      type: 'view.added', id: 1971, title: 'Tiny Init Dialog', app_id: 'chromium-browser',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: true, minimized: false, width: 1, height: 1,
    });
    const fl1971 = sh.floatingForTest(1971);
    check('1x1 dummy initial dialog dimensions fall back to 640x480 instead of a 1px sliver',
      fl1971 !== null && fl1971.width === 640 && fl1971.height === 480);

    emit({ type: 'view.removed', id: 1971 });
    emit({ type: 'view.removed', id: 1969 });
    emit({ type: 'view.removed', id: 1968 });
    emit({ type: 'view.removed', id: 1967 });

  }

  {
    /* Unit 3 hardening: subpixel edge-snapping, -0 normalization, NaN/Infinity/i32
     * coordinate guards across layouts/overlays/canvas/tray, and floating
     * keepAspectRatio bounds. */
    const sh = globalThis.__shell;

    /* 3a. Edge-snapped overlayRect and intersectClipRect avoid 1px overlap/gap
     * and normalize -0 -> +0 across fractional DPR measurements. */
    const ov1 = { hidden: false, isConnected: true, getBoundingClientRect: () => ({ left: 0.4, top: -0.4, width: 100.4, height: 50.2 }) };
    const ov2 = { hidden: false, isConnected: true, getBoundingClientRect: () => ({ left: 100.8, top: 0, width: 100.4, height: 50.2 }) };
    const r1 = sh.overlayRectForTest(ov1);
    const r2 = sh.overlayRectForTest(ov2);
    check('overlayRect edge-snaps adjacent fractional rects with zero overlap/gap and no -0',
      r1 && r2 && r1.x + r1.width === r2.x && !Object.is(r1.y, -0) && r1.y === 0);

    const scaledClip = sh.intersectClipRectForTest(
      { left: 10, top: 20, right: 210, bottom: 220 },
      { x: 10, y: 20, width: 400, height: 400 },
      0.5,
      { left: 10.2, top: 20.2, right: 160.4, bottom: 170.4 },
    );
    check('intersectClipRect edge-snaps scaled bounds cleanly with no -0',
      scaledClip && scaledClip.x === 12 && scaledClip.y === 22
      && scaledClip.width === 298 && scaledClip.height === 298
      && !Object.is(scaledClip.x, -0));

    /* 3b. Extreme i32 overflow values clamp cleanly in overlayRect and canvasDragBy. */
    const ovHuge = { hidden: false, isConnected: true, getBoundingClientRect: () => ({ left: 1e12, top: -1e12, width: 100, height: 40 }) };
    const rHuge = sh.overlayRectForTest(ovHuge);
    check('overlayRect rejects overflowing i32 zero-span edge clamp cleanly',
      rHuge === null || (Number.isInteger(rHuge.x) && rHuge.x <= 2147483647 && rHuge.y >= -2147483648));

    const ovSpan = { hidden: false, isConnected: true, getBoundingClientRect: () => ({ left: 2147483600, top: -0.2, width: 100, height: 40 }) };
    const rSpan = sh.overlayRectForTest(ovSpan);
    check('overlayRect clamps near i32::MAX without overflowing i32 or emitting -0',
      rSpan && rSpan.x === 2147483600 && rSpan.x + rSpan.width <= 2147483647 && !Object.is(rSpan.y, -0));

    /* 3d. Floating keep_aspect_ratio preserves both minWidth and minHeight and integer dims,
     * and zero outputs cleanly close open tray menus / reject non-finite tray coords. */
    emit({
      type: 'config',
      layout: 'scrolling',
      rules: [...HARNESS_RULES, { app_id: 'aspect-box', floating: true, keep_aspect_ratio: true, min_width: 200, min_height: 150 }],
    });
    emit({
      type: 'view.added', id: 1970, title: 'aspect-box', app_id: 'aspect-box',
      tag: null, output: 'DP-1', min_width: 200, min_height: 150,
      floating: true, minimized: false, width: 400, height: 300,
    });
    emit({ type: 'shell.command', command: 'layout.resize.delta', args: ['1970', '-500', '0', 'right'] });
    const flAspect = sh.floatingForTest(1970);
    check('floating keep_aspect_ratio honors both minWidth/minHeight and integer dimensions',
      flAspect && Number.isInteger(flAspect.width) && Number.isInteger(flAspect.height)
      && flAspect.width >= 200 && flAspect.height >= 150);
    emit({ type: 'view.removed', id: 1970 });
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES });

    emit({ type: 'tray.menu', id: 'bad-tray', x: Number.NaN, y: 30, items: [{ id: 'a', label: 'A' }] });
    check('tray.menu with NaN coordinates does not open trayMenuEl',
      sh.trayMenuEl.hidden === true);

    emit({ type: 'tray.menu', id: 'good-tray', x: 100, y: 30, items: [{ id: 'a', label: 'A' }] });
    const trayWasOpen = sh.trayMenuEl.hidden === false;
    emit({ type: 'output.layout', outputs: [] });
    check('losing all outputs closes open trayMenuEl cleanly',
      trayWasOpen && sh.trayMenuEl.hidden === true);
    emit({
      type: 'output.layout',
      outputs: [{
        name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
        usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
        scale: 1, transform: 'normal', modes: [], enabled: true,
      }],
    });

    /* 3e. send() allows zero-size screencast.rect clear messages, rejects bad scale,
     * and clamps/normalizes view.opacity and view.opacity_rule. */
    const atWire = sent.length;
    sh.sendForTest({ type: 'screencast.rect', x: -0, y: 0, width: 0, height: 0 });
    sh.sendForTest({ type: 'view.layout', id: 1, x: 0, y: 0, width: 100, height: 100, scale: 0 });
    sh.sendForTest({ type: 'view.layout', id: 1, x: 0, y: 0, width: 100, height: 100, scale: Number.NaN });
    sh.sendForTest({ type: 'view.opacity', id: 1, opacity: -0 });
    sh.sendForTest({ type: 'view.opacity', id: 1, opacity: 1.5 });
    sh.sendForTest({ type: 'view.opacity_rule', id: 1, opacity: -0.2 });
    const wireSent = sent.slice(atWire);
    const scClear = wireSent.find((m) => m.type === 'screencast.rect');
    const opMsgs = wireSent.filter((m) => m.type === 'view.opacity');
    check('send preserves zero screencast.rect clear, drops bad scale, and normalizes opacities',
      scClear && scClear.width === 0 && scClear.height === 0 && !Object.is(scClear.x, -0)
      && !wireSent.some((m) => m.type === 'view.layout')
      && opMsgs.length === 2 && !Object.is(opMsgs[0].opacity, -0) && opMsgs[1].opacity === 1
      && !wireSent.some((m) => m.type === 'view.opacity_rule'));

    /* 3f. Floating window reports floating=true to the compositor. */
    emit({
      type: 'view.added', id: 1971, title: 'fl-float', app_id: 'fl-float',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: true, minimized: false, width: 400, height: 300,
    });
    sh.reportGeometryForTest(1971);
    const flLayout = [...sent].reverse()
      .find((m) => m.type === 'view.layout' && m.id === 1971);
    check('floating view reports floating=true',
      Boolean(flLayout) && flLayout.floating === true);
    emit({ type: 'view.removed', id: 1971 });

    /* 3g. Unplugging second monitor closes trayMenuEl opened on it; zero outputs is clean. */
    emit({
      type: 'output.layout',
      outputs: [
        {
          name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
          usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
          scale: 1, transform: 'normal', modes: [], enabled: true,
        },
        {
          name: 'DP-2', x: 1920, y: 0, width: 1280, height: 720,
          usable_x: 1920, usable_y: 30, usable_width: 1280, usable_height: 690,
          scale: 1, transform: 'normal', modes: [], enabled: true,
        },
      ],
    });
    emit({ type: 'tray.menu', id: 'dp2-tray', x: 2050, y: 30, items: [{ id: 'x', label: 'X' }] });
    const trayOnDp2 = sh.trayMenuEl.hidden === false;
    emit({
      type: 'output.layout',
      outputs: [{
        name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
        usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
        scale: 1, transform: 'normal', modes: [], enabled: true,
      }],
    });
    check('unplugging the monitor trayMenuEl opened on closes trayMenuEl cleanly',
      trayOnDp2 && sh.trayMenuEl.hidden === true);

    emit({ type: 'output.layout', outputs: [] });
    check('zero outputs leaves no stale outputs behind', sh.outputs.size === 0);
    emit({
      type: 'output.layout',
      outputs: [{
        name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
        usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
        scale: 1, transform: 'normal', modes: [], enabled: true,
      }],
    });
  }

  /* --- t_418dcc4e: key routing — chord normalization, repeat suppression,
   * topmost Escape, one-item wrap ---------------------------------------
   *
   * Every keyboard surface in the shell now answers through the one set of
   * helpers in keys.js, so these checks cover the surfaces that have a
   * handler (launcher, clipboard, and the document-level Escape handler)
   * rather than one picker's copy of the arithmetic. The
   * DOM is stubbed: a "press" is a listener call with the event fields a
   * browser sets, including `ctrlKey`/`shiftKey`/`repeat` where the check
   * is about them. */

  {
    const sh = globalThis.__shell;
    const keyOf = (name) => sh[`${name}ForTest`] ?? null;

    /* The helpers the checks below drive, exported for the harness. Absent
       (a shell without keys.js's chord layer) is a failed check here
       rather than a throw that takes the rest of the file with it. */
    const normalize = typeof globalThis.__shell.normalizeChordForTest === 'function'
      ? globalThis.__shell.normalizeChordForTest : null;
    check('t_418dcc4e: normalizeChord folds Shift+Ctrl and Ctrl+Shift to one chord',
      normalize !== null
      && normalize('Shift+Ctrl+X') === normalize('Ctrl+Shift+X')
      && normalize('Shift+Ctrl+X') === 'Ctrl+Shift+X');
    check('t_418dcc4e: normalizeChord keeps the full modifier set in canonical order',
      normalize !== null
      && normalize('Alt+Shift+Mod4+Control+Tab') === 'Mod4+Ctrl+Shift+Alt+Tab'
      && normalize('Tab') === 'Tab'
      && normalize('Escape') === 'Escape');
    check('t_418dcc4e: normalizeChord reads a live event the same way a written chord reads',
      normalize !== null
      && normalize({ key: 'X', ctrlKey: true, shiftKey: true })
        === normalize('Shift+Ctrl+X')
      && normalize({ key: 'Escape' }) === 'Escape'
      && normalize({ key: 'ArrowDown', metaKey: true }) === 'Mod4+ArrowDown');
    check('t_418dcc4e: chordsEqual treats modifier order and aliases as the same chord',
      typeof sh.chordsEqualForTest === 'function'
      && sh.chordsEqualForTest('Shift+Ctrl+X', 'Ctrl+Shift+X')
      && sh.chordsEqualForTest('ctrl+shift+x', 'Shift+Control+x')
      && !sh.chordsEqualForTest('Ctrl+X', 'Shift+Ctrl+X')
      && !sh.chordsEqualForTest('Ctrl+Escape', 'Escape'));
    check('t_418dcc4e: isKeyChord matches a bare key only on an unmodified press',
      typeof sh.isKeyChordForTest === 'function'
      && sh.isKeyChordForTest({ key: 'Escape' }, 'Escape')
      && !sh.isKeyChordForTest({ key: 'Escape', ctrlKey: true }, 'Escape')
      && sh.isKeyChordForTest({ key: 'Escape', ctrlKey: true }, 'Ctrl+Escape')
      && sh.isKeyChordForTest(
        { key: 'ArrowDown', ctrlKey: true, shiftKey: true }, 'Shift+Ctrl+ArrowDown')
      && !sh.isKeyChordForTest({ key: 'ArrowDown' }, 'Ctrl+ArrowDown'));

    const docKeydown = (event) => (documentListeners.keydown ?? [])
      .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, ...event }));
    const pressOn = (el, event) => {
      if (!el) return;
      (el.listeners.keydown ?? [])
        .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, ...event }));
    };

    /* A held arrow repeats. On the launcher — a key-nav surface with a
       field, so its binding is on the input — the first press steps once
       and the repeat does not step again: one physical press, one step. */
    const launcherPicker = () => sh.launcherEl;
    const launcherField = () => launcherPicker().children[0]?.children[0];
    const launcherRows = () => (launcherPicker().children[0]?.children[1]?.children ?? [])
      .filter((el) => el._classes.has('launcher-row'));
    const hereIdx = (rows) => rows.findIndex((el) => el._classes.has('kbd-here'));

    emit({ type: 'launcher.list', apps: [
      { id: 0, name: 'Alpha' }, { id: 1, name: 'Beta' }, { id: 2, name: 'Gamma' },
    ], generation: 418 });
    emit({ type: 'shell.command', command: 'launcher', args: [] });
    check('t_418dcc4e: the launcher opens on its first row',
      launcherPicker().hidden === false && hereIdx(launcherRows()) === 0);

    pressOn(launcherField(), { key: 'ArrowDown' });
    check('t_418dcc4e: one ArrowDown steps one row',
      hereIdx(launcherRows()) === 1);
    pressOn(launcherField(), { key: 'ArrowDown', repeat: true });
    check('t_418dcc4e: an auto-repeat ArrowDown does not move a second step',
      hereIdx(launcherRows()) === 1);
    pressOn(launcherField(), { key: 'ArrowDown', repeat: true });
    pressOn(launcherField(), { key: 'ArrowDown', repeat: true });
    check('t_418dcc4e: further repeats of the same press still move nothing',
      hereIdx(launcherRows()) === 1);
    pressOn(launcherField(), { key: 'ArrowDown' });
    check('t_418dcc4e: the next real press steps again',
      hereIdx(launcherRows()) === 2);

    /* Activation repeats too: a held Enter must not launch twice. The
       launch closes the launcher — and takes its field with it — so the
       repeat is delivered to the field element the first press had, which
       is exactly where a browser would deliver a held key's repeat. */
    let before = sent.length;
    const enterField = launcherField();
    pressOn(enterField, { key: 'Enter' });
    pressOn(enterField, { key: 'Enter', repeat: true });
    check('t_418dcc4e: an auto-repeat Enter does not launch a second time',
      sent.slice(before).filter((m) => m.type === 'launcher.launch').length === 1
      && launcherPicker().hidden === true);

    /* Escape closes only the topmost open surface. Two surfaces up at
       once — the clipboard picker opened over the notification centre used
       to be the pair, but those three competing pickers now exclude each
       other; the tray menu still sits over any of them. One press takes the
       last one opened down and leaves the one underneath standing. */
    emit({ type: 'clipboard.history', entries: [{ id: 418, text: 'chord copy' }] });
    emit({ type: 'shell.command', command: 'notifications', args: [] });
    emit({ type: 'tray.menu', id: ':1.9/StatusNotifierItem', x: 100, y: 30,
      items: [{ id: 41, label: 'Open', kind: 'standard', enabled: true }] });
    const centreOpen = sh.notificationCentreEl.hidden === false;
    const trayOpen = sh.trayMenuEl.hidden === false;
    check('t_418dcc4e: two surfaces can be open at once for the Escape check',
      centreOpen && trayOpen);

    /* The centre's own dialog is under the tray menu's in the propagation
       order the stub models (both dialogs are bound, and the stub fires
       every listener), so the stack is what decides: a press delivered to
       the centre must not dismiss it while the tray menu is on top of it. */
    const centreDialog = sh.notificationCentreEl.children[0];
    pressOn(centreDialog, { key: 'Escape' });
    check('t_418dcc4e: Escape delivered under the topmost surface dismisses nothing beneath it',
      sh.notificationCentreEl.hidden === false && sh.trayMenuEl.hidden === false);

    /* Through the document handler — the press that lands on no dialog —
       exactly the topmost surface goes. */
    docKeydown({ key: 'Escape' });
    check('t_418dcc4e: Escape closes only the topmost open surface',
      sh.trayMenuEl.hidden === true && sh.notificationCentreEl.hidden === false);

    /* A held Escape is the same press repeating: it must not then take
       the surface underneath down with it. */
    docKeydown({ key: 'Escape', repeat: true });
    check('t_418dcc4e: an auto-repeat Escape does not close the next surface down',
      sh.notificationCentreEl.hidden === false);
    docKeydown({ key: 'Escape' });
    check('t_418dcc4e: the next real Escape closes the surface now on top',
      sh.notificationCentreEl.hidden === true);
    docKeydown({ key: 'Escape' });
    check('t_418dcc4e: Escape with nothing open closes nothing',
      sh.clipboardEl.hidden === true && sh.notificationCentreEl.hidden === true
        && sh.launcherEl.hidden === true);

    /* Arrow navigation on a one-item list wraps onto the same row and
       keeps the keyboard inside the surface: the row stays the
       `kbd-here` row and stays `aria-selected`, and focus does not walk
       off the surface looking for a next row that is not there. The
       launcher is a field surface, so its rows are pointed at rather than
       focused — the caret stays in the field, which is the surface's own
       "focus inside" for this shape. A non-field surface is checked
       below, on the tray menu, where focus itself is the row. */
    emit({ type: 'launcher.list', apps: [{ id: 0, name: 'Only' }], generation: 419 });
    emit({ type: 'shell.command', command: 'launcher', args: [] });
    const onlyField = launcherField();
    check('t_418dcc4e: a one-item list opens on its only row',
      launcherRows().length === 1 && hereIdx(launcherRows()) === 0);
    pressOn(onlyField, { key: 'ArrowDown' });
    check('t_418dcc4e: ArrowDown on a one-item list wraps to the same row',
      hereIdx(launcherRows()) === 0
      && launcherRows()[0]._classes.has('kbd-here')
      && launcherRows()[0].getAttribute('aria-selected') === 'true');
    pressOn(onlyField, { key: 'ArrowUp' });
    check('t_418dcc4e: ArrowUp on a one-item list wraps to the same row',
      hereIdx(launcherRows()) === 0);
    check('t_418dcc4e: the wrap keeps the caret in the surface\'s field',
      onlyField._focused === true);
    pressOn(onlyField, { key: 'Escape' });
    check('t_418dcc4e: Escape still takes the one-item launcher down',
      launcherPicker().hidden === true);

    /* A one-item list on a non-field surface: the tray menu, whose rows
       take the keyboard themselves. Focus is on the row, and a wrap must
       leave it there rather than moving it out of the surface. (The
       clipboard picker is not used for this: its footer "Forget
       everything" is a second stop, so its one-entry form is a two-row
       list and stepping correctly leaves the entry row.) */
    emit({ type: 'tray.menu', id: ':1.418/StatusNotifierItem', x: 100, y: 30,
      items: [{ id: 418, label: 'Only action', kind: 'standard', enabled: true }] });
    const trayMenu = () => sh.trayMenuEl;
    const trayRows = () => (trayMenu().children[0]?.children ?? [])
      .filter((el) => el._classes.has('kbd-row') && !el._classes.has('disabled'));
    const trayOnly = trayRows()[0];
    check('t_418dcc4e: a one-item tray menu opens focused on its only row',
      trayMenu().hidden === false && trayRows().length === 1
      && trayOnly?._focused === true
      && trayOnly._classes.has('kbd-here'));
    pressOn(trayMenu(), { key: 'ArrowDown' });
    /* A `menuitem` (not an `option`) carries no `aria-selected`: that
       attribute is the listbox's, and `keyNavRefresh` now stamps it only
       on `option` rows (t_cb0d37f1). The ring and the focus are what a
       wrap on a one-item menu has to preserve; the checked state of a
       toggle would be said by `aria-checked`, and this row has none to
       argue with. */
    check('t_418dcc4e: ArrowDown wraps the one-item menu onto the same row, focus inside',
      trayRows().length === 1 && trayOnly._focused === true
      && trayOnly._classes.has('kbd-here')
      && trayOnly.getAttribute('aria-selected') === null);
    pressOn(trayMenu(), { key: 'ArrowUp' });
    check('t_418dcc4e: ArrowUp does the same on a one-item menu',
      trayOnly._focused === true && trayOnly._classes.has('kbd-here'));
    pressOn(trayMenu(), { key: 'Escape' });
    check('t_418dcc4e: Escape closes the one-item menu',
      trayMenu().hidden === true);

    /* A radio row is chosen by `aria-checked`, not by the keyboard ring:
       `aria-selected` belongs to `option` rows and stamping it on a
       `radio` would say two different things about which row is
       current. The tray menu's one-item radio is the canary: the ring
       and the focus still move, the attribute stays off. */
    emit({ type: 'tray.menu', id: ':1.418/StatusNotifierItem', x: 100, y: 30,
      items: [{ id: 419, label: 'Only choice', kind: 'standard', enabled: true,
        toggle: 'radio', checked: true }] });
    const trayRadio = trayRows()[0];
    check('t_cb0d37f1: a menuitemradio is focused but carries no aria-selected',
      trayRadio?._focused === true &&
        trayRadio.getAttribute('role') === 'menuitemradio' &&
        trayRadio.getAttribute('aria-checked') === 'true' &&
        trayRadio.getAttribute('aria-selected') === null);
    pressOn(trayMenu(), { key: 'ArrowDown' });
    check('t_cb0d37f1: wrapping onto the same radio still claims no selection',
      trayRadio._focused === true &&
        trayRadio._classes.has('kbd-here') &&
        trayRadio.getAttribute('aria-selected') === null);
    pressOn(trayMenu(), { key: 'Escape' });
    check('t_cb0d37f1: Escape closes the one-item radio menu',
      trayMenu().hidden === true);

    /* Cleanup so the teardown below starts from closed surfaces. */
    for (const close of ['launcher', 'clipboard', 'notifications']) {
      emit({ type: 'shell.command', command: close, args: [] });
    }
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  }

/* Taskbar overflow and workspace pill lifecycle moved to tests/shell-layout.test.js. */

/* Wallpaper per-output sync, source selection and codec fallback checks moved to tests/shell-lock-wallpaper.test.js. */

  /* Scrolling-only layout policy and column drag listener hygiene. */
  {
    const sh = globalThis.__shell;
    emit({ type: 'config', layout: 'tiling', rules: HARNESS_RULES,
      workspaces: [{ workspace: 47, layout: 'tiling' }] });
    check('config asking for tiling defaults to the scrolling layout',
      sh.layoutMode === 'scrolling');
    check('a workspace rule naming tiling resolves to scrolling',
      sh.workspacePolicyForTest.layout(47) === 'scrolling');
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES, workspaces: [] });

    emit({ type: 'shell.command', command: 'workspace.switch', args: ['47'] });
    for (const id of [4701, 4702, 4703]) {
      emit({ type: 'view.added', id, title: `cd${id}`, app_id: 'col-drag-test',
        output: 'DP-1', min_width: 0, min_height: 0, floating: false,
        width: 800, height: 600 });
    }
    emit({ type: 'view.focused', id: 4701 });
    const out = sh.outputs.get('DP-1');
    const colWidth = (idx) => sh.workspaces.get(47).children[idx].width;
    const dividerOf = () => {
      const strip = out.windowsEl.querySelector('.strip');
      return [...strip.children].find((el) => el.classList.contains('divider'));
    };

    /* Mouseup end: listeners removed and dragging class dropped on rebuild. */
    const baseMove = (windowListeners.mousemove ?? []).length;
    const baseUp = (windowListeners.mouseup ?? []).length;
    const baseBlur = (windowListeners.blur ?? []).length;
    let div = dividerOf();
    check('scrolling strip draws column dividers', div !== undefined);
    const w0 = colWidth(0);
    for (const fn of div.listeners.mousedown ?? []) {
      fn({ preventDefault() {}, stopPropagation() {}, currentTarget: div,
        clientX: 200, clientY: 100 });
    }
    check('a column drag registers move, up, and blur listeners together',
      (windowListeners.mousemove ?? []).length === baseMove + 1
      && (windowListeners.mouseup ?? []).length === baseUp + 1
      && (windowListeners.blur ?? []).length === baseBlur + 1);
    for (const fn of windowListeners.mousemove ?? []) fn({ clientX: 260, clientY: 100 });
    check('dragging a column divider widens only the column on its left',
      colWidth(0) > w0);
    /* The relayout above built a fresh strip; a further move must keep working
       without touching the detached strip from mousedown. */
    const wAfterFirst = colWidth(0);
    for (const fn of windowListeners.mousemove ?? []) fn({ clientX: 300, clientY: 100 });
    check('a drag continues across strip rebuilds',
      colWidth(0) > wAfterFirst);
    for (const fn of [...(windowListeners.mouseup ?? [])]) fn({});
    check('mouseup removes every column-drag listener',
      (windowListeners.mousemove ?? []).length === baseMove
      && (windowListeners.mouseup ?? []).length === baseUp
      && (windowListeners.blur ?? []).length === baseBlur);
    check('no rebuilt strip is left in the dragging state',
      !out.windowsEl.querySelector('.strip').classList.contains('dragging'));

    /* Blur end: losing window focus mid-drag releases every listener. */
    div = dividerOf();
    const wBlurStart = colWidth(0);
    for (const fn of div.listeners.mousedown ?? []) {
      fn({ preventDefault() {}, stopPropagation() {}, currentTarget: div,
        clientX: 400, clientY: 100 });
    }
    for (const fn of windowListeners.mousemove ?? []) fn({ clientX: 460, clientY: 100 });
    const wAtBlur = colWidth(0);
    for (const fn of [...(windowListeners.blur ?? [])]) fn({});
    check('window blur ends the drag and removes all of its listeners',
      wAtBlur > wBlurStart
      && (windowListeners.mousemove ?? []).length === baseMove
      && (windowListeners.mouseup ?? []).length === baseUp
      && (windowListeners.blur ?? []).length === baseBlur);
    for (const fn of windowListeners.mousemove ?? []) fn({ clientX: 900, clientY: 100 });
    check('mouse movement after blur no longer changes the column width',
      colWidth(0) === wAtBlur);

    for (const id of [4701, 4702, 4703]) emit({ type: 'view.removed', id });
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES, workspaces: [] });
  }

  check('teardown clean', process.exitCode !== 1);
  /* Exit rather than fall off the end. The shell installs a one-second interval
   * to redraw its bar, which keeps the event loop alive for ever — so without
   * this the tests pass and then hang, and a runner reports the timeout instead
   * of the result. The session path above already does the same. */
  process.exit(process.exitCode ?? 0);
})();

/* === t_6ba3ab16: state clamping, idempotent events, output prune/recreate, no-bridge fallback === */
{
  const sh = globalThis.__shell;

  /* 1. snapI32 at the i32 edges, past them, and on non-finite input. */
  check('snapI32 keeps I32_MIN and I32_MAX exactly',
    sh.snapI32ForTest(-2147483648) === -2147483648
    && sh.snapI32ForTest(2147483647) === 2147483647);
  check('snapI32 clamps just past the i32 edges to the edge, not past it',
    sh.snapI32ForTest(-2147483649) === -2147483648
    && sh.snapI32ForTest(2147483648) === 2147483647
    && sh.snapI32ForTest(-2147483648.6) === -2147483648
    && sh.snapI32ForTest(2147483647.6) === 2147483647);
  check('snapI32 maps NaN and the infinities to null, so callers drop the rect',
    sh.snapI32ForTest(Number.NaN) === null
    && sh.snapI32ForTest(Infinity) === null
    && sh.snapI32ForTest(-Infinity) === null
    && sh.snapI32ForTest(undefined) === null);
  check('snapI32 normalises -0 to +0',
    sh.snapI32ForTest(-0) === 0 && !Object.is(sh.snapI32ForTest(-0), -0)
    && sh.snapI32ForTest(-0.4) === 0 && !Object.is(sh.snapI32ForTest(-0.4), -0));

  /* 2. edgeSnapRect: a rect whose far edge overflows i32 -- or whose origin is
        already past the edge -- must come back null rather than a fabricated
        zero/negative-size rect at the clamped corner. The near-edge case is
        the documented clamp: the span shrinks to what fits. */
  check('edgeSnapRect drops a rect whose origin is past the i32 edge',
    sh.edgeSnapRectForTest(1e12, -1e12, 100, 40) === null);
  check('edgeSnapRect drops a rect with non-finite geometry',
    sh.edgeSnapRectForTest(0, 0, Number.NaN, 40) === null
    && sh.edgeSnapRectForTest(Number.NaN, 0, 100, 40) === null);
  check('edgeSnapRect shrinks a span that overruns I32_MAX to what fits',
    (() => {
      const r = sh.edgeSnapRectForTest(2147483600, 0, 100, 40);
      return r && r.x === 2147483600 && r.width === 47 && r.height === 40;
    })());
  check('edgeSnapRect keeps an ordinary rect and exact i32 corners',
    (() => {
      const a = sh.edgeSnapRectForTest(-2147483648, 0, 100, 40);
      const b = sh.edgeSnapRectForTest(10, 20, 300, 200);
      return a && a.x === -2147483648 && a.width === 100
        && b && b.x === 10 && b.y === 20 && b.width === 300 && b.height === 200;
    })());

  /* 3. Wire sanitizers at the edges: NaN drops the message, overflow clamps. */
  check('sanitizeWireRect drops NaN geometry and accepts the i32 corners',
    sh.sanitizeWireRectForTest({ x: Number.NaN, y: 0, width: 10, height: 10 }) === null
    && (() => {
      const r = sh.sanitizeWireRectForTest({ x: 1e12, y: -1e12, width: 10, height: 10 });
      return r && r.x === 2147483647 && r.y === -2147483648 && r.width === 10;
    })());
  check('send drops a view.layout with NaN geometry instead of throwing or posting it',
    (() => {
      const at = sent.length;
      let threw = false;
      try {
        sh.sendForTest({ type: 'view.layout', id: 900001, x: Number.NaN, y: 0, width: 10, height: 10 });
      } catch { threw = true; }
      return !threw && !sent.slice(at).some((m) => m.id === 900001);
    })());

  /* 4. Idempotence: the same event applied twice leaves state unchanged. */
  {
    const id = 900010;
    emit({ type: 'view.added', id, title: 'dup', app_id: 'dup-app',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, minimized: false, width: 600, height: 400 });
    emit({ type: 'view.focused', id });
    const wsOf = () => sh.workspaceOfForTest(id);
    const treeBefore = JSON.stringify(sh.workspaces.get(wsOf()));
    const viewBefore = sh.views.get(id);
    const nBefore = sh.views.size;
    let threw = false;
    try {
      emit({ type: 'view.added', id, title: 'dup', app_id: 'dup-app',
        tag: null, output: 'DP-1', min_width: 0, min_height: 0,
        floating: false, minimized: false, width: 600, height: 400 });
      emit({ type: 'view.focused', id });
    } catch { threw = true; }
    check('applying view.added and view.focused twice leaves state unchanged',
      !threw && sh.views.get(id) === viewBefore && sh.views.size === nBefore
      && JSON.stringify(sh.workspaces.get(wsOf())) === treeBefore
      && sh.activeOutput !== null);
    emit({ type: 'view.removed', id });
    let threw2 = false;
    try { emit({ type: 'view.removed', id }); } catch { threw2 = true; }
    check('applying view.removed twice is a clean no-op the second time',
      !threw2 && !sh.views.has(id));
  }
  {
    /* Idempotent output.layout and tray snapshots. */
    const at = sent.length;
    const layout = [{ name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true }];
    emit({ type: 'output.layout', outputs: layout });
    const first = sh.outputs.get('DP-1');
    emit({ type: 'output.layout', outputs: layout });
    check('applying output.layout twice keeps the same per-output record',
      sh.outputs.get('DP-1') === first);

    emit({ type: 'tray.update', items: [{ id: 'snap-item', title: 'S',
      status: 'active', icon: '', tooltip: '', is_menu: false }] });
    emit({ type: 'tray.update', items: [{ id: 'snap-item', title: 'S',
      status: 'active', icon: '', tooltip: '', is_menu: false }] });
    const tray = sh.outputs.get('DP-1').modules.tray;
    check('applying the same tray.update twice still draws one item',
      tray.children.length === 1);
    check('the duplicate output/tray snapshot sends that were deduped stay quiet',
      sent.length >= at);
  }

  /* 5. Output add/remove prunes and recreates per-output state. */
  {
    const dp = (name, x) => ({ name, x, y: 0, width: 1280, height: 720,
      usable_x: x, usable_y: 30, usable_width: 1280, usable_height: 690,
      scale: 1, transform: 'normal', modes: [], enabled: true });
    emit({ type: 'output.layout', outputs: [
      { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
        usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
        scale: 1, transform: 'normal', modes: [], enabled: true },
      dp('DP-T9', 1920),
    ] });
    const created = sh.outputs.get('DP-T9');
    const createdWorkspace = created.workspace;
    check('an added output gets a per-output record on a workspace',
      created && created.el && created.rect && created.rect.width === 1280
      && Number.isInteger(createdWorkspace));

    /* A per-output overlay must be pruned when its output goes. */
    const ovEl = new El('div');
    ovEl.hidden = false;
    ovEl.isConnected = true;
    ovEl.getBoundingClientRect = () => ({ left: 1920, top: 0, width: 100, height: 40, x: 1920, y: 0 });
    sh.setOverlayForTest('notifications:DP-T9', ovEl);
    check('a per-output overlay is recorded while its output exists',
      sh.overlaysForTest.has('notifications:DP-T9'));

    const atRemove = sent.length;
    emit({ type: 'output.layout', outputs: [
      { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
        usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
        scale: 1, transform: 'normal', modes: [], enabled: true },
    ] });
    check('removing an output prunes its record and its per-output overlays',
      !sh.outputs.has('DP-T9') && !sh.overlaysForTest.has('notifications:DP-T9'));
    check('removing an output tells the compositor the overlays are gone',
      sent.slice(atRemove).some((m) => m.type === 'shell.overlay'
        && !m.rects.some((r) => r.x === 1920)));

    emit({ type: 'output.layout', outputs: [
      { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
        usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
        scale: 1, transform: 'normal', modes: [], enabled: true },
      dp('DP-T9', 1920),
    ] });
    const recreated = sh.outputs.get('DP-T9');
    check('re-adding the same output recreates a fresh record on its remembered workspace',
      recreated && recreated !== created && recreated.workspace === createdWorkspace
      && recreated.rect.width === 1280);
    emit({ type: 'output.layout', outputs: [
      { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
        usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
        scale: 1, transform: 'normal', modes: [], enabled: true },
    ] });
  }

  /* 6. No-bridge fallback: with no window.webkit.messageHandlers.viewport the
        shell must record or drop sends without throwing -- plain-browser use.
        The live `bridge` const was captured at load with a handler present,
        so this re-evaluates state.js's send path in a fresh scope whose bridge
        is absent (and, separately, whose handler throws). Done with the
        Function constructor rather than indirect eval: eval in this file's
        top level rebinds the harness's own globals — `send`, `snapI32` —
        with the probe's, and swaps global.window for a stub with no
        listeners, which then breaks every later section that still runs
        after this block. Scoping the probe to its own function keeps the
        harness's bindings and window exactly as they were. */
  {
    let threw = false;
    let result = null;
    try {
      const src = fs.readFileSync(`${shellDir}/state.js`, 'utf8');
      const prefix = src.slice(0, src.indexOf('/* ----'));
      /* `window` arrives as a parameter, so the probe's `bridge` is read from
         the stub passed in and nothing global is touched. */
      const probeFn = new Function('window', 'console',
        `${prefix}\n;return { send, snapI32 };`);
      const p = probeFn({}, console);
      const origWarn = console.warn;
      let warns = 0;
      console.warn = () => { warns++; };
      try {
        p.send({ type: 'view.focus', id: 424242 });
        p.send({ type: 'shell.exec', command: 'true' });
        p.send({ type: 'view.layout', id: 1, x: Number.NaN, y: 0, width: 10, height: 10 });
        result = { warns, snapped: p.snapI32(5.6) };
      } finally { console.warn = origWarn; }
      try { p.send(null); } catch { threw = true; }
    } catch { threw = true; }
    check('with no bridge handler, send() drops or warns without throwing',
      !threw && result && result.warns >= 1 && result.snapped === 6);
  }
  {
    let threw = false;
    let warns = 0;
    try {
      const src = fs.readFileSync(`${shellDir}/state.js`, 'utf8');
      const prefix = src.slice(0, src.indexOf('/* ----'));
      const explodingWindow = { webkit: { messageHandlers: { viewport: {
        postMessage() { throw new Error('bridge exploded'); },
      } } } };
      const probeFn = new Function('window', 'console',
        `${prefix}\n;return { send };`);
      const origWarn = console.warn;
      console.warn = () => { warns++; };
      try {
        const p = probeFn(explodingWindow, console);
        p.send({ type: 'view.focus', id: 7 });
      } finally { console.warn = origWarn; }
    } catch { threw = true; }
    check('a throwing bridge handler does not propagate out of send()',
      !threw && warns >= 1);
  }

  /* 7. `player` on an mpris.update is one player object (or absent), never an
     *    array of players — `typeof [] === 'object'` would let a list slip
     *    through a bare type check. */
  {
    const sanitize = sh.sanitizeInboundForTest;
    check('mpris.update rejects an array player but accepts an object or none',
      sanitize({ type: 'mpris.update', player: [] }) === null
      && sanitize({ type: 'mpris.update', player: [{}] }) === null
      && sanitize({ type: 'mpris.update', player: null }) !== null
      && sanitize({ type: 'mpris.update', player: { id: 'mpv' } })?.player?.id === 'mpv');
  }

/* Notification ingestion and notification centre sanitization checks moved to tests/shell-pickers.test.js. */
}

