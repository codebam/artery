/* SPDX-License-Identifier: MIT
 *
 * Shell logic tests, without a browser.
 *
 * The shell is the layout engine: the tiling tree, tabs, the scrolling strip
 * and which windows end up on screen all live in shell.js, and none of it is
 * reachable from the compositor's own tests. Running it under a headless
 * compositor does not help either — the web view renders, but nothing drives
 * the layout, so a broken tree looks exactly like a working one.
 *
 * So the DOM is stubbed just far enough to run the real shell unmodified — the
 * stub lives in tests/support/shell-harness.js. This is not a rendering
 * engine: getBoundingClientRect returns fixed numbers and
 * the pixel results mean nothing. What it does check is structure — that four
 * windows make four columns, that consume and expel are inverses, that a
 * tabbed container shows exactly one window and it is the focused one.
 *
 * The surviving scrolling, window/workspace layout and window-rule suites
 * live in tests/shell-layout.test.js and tests/shell-rules.test.js.
 *
 * The picker, lock/wallpaper and stylesheet cascade suites have moved to
 * tests/shell-pickers.test.js, tests/shell-lock-wallpaper.test.js and
 * tests/shell-css.test.js.
 *
 *   node tests/shell.test.js data/shell tiling
 *   node tests/shell.test.js data/shell scrolling
 *   node tests/shell.test.js data/shell solar
 *   node tests/shell.test.js data/shell matrix
 *   node tests/shell.test.js data/shell canvas
 *   node tests/shell.test.js data/shell tiling session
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
  documentElement, headEl, outputsEl, screencastEl, anrEl, notificationsEl,
  trayMenuEl, clipboardEl, launcherEl, notificationCentreEl, powerEl,
  networkEl, bluetoothEl, settingsEl, oskEl, calendarEl, lockEl,
  extensionsOverlayEl, wallpaperMediaEl, desktopTemplate, windowTemplate,
  setReducedMotion, runTween, runFromTween, emit, drainFocus, check,
} = harness;

/* Top-level const/let inside an eval stay in that eval's own scope, so the
 * shell's state is unreachable from out here unless it hands it over. */
/* overviewStateForTest is a function rather than the maps themselves so the
 * test does not depend on where that state is kept. */
const EXPORTS = ';globalThis.__shell = { views, workspaces, outputs, scrollOffsets, overviewThumbs, workspaceCatalog,'
  + ' workspaceOfForTest: workspaceOf,'
  + ' edgeGapPxForTest: edgeGapPx,'
  + ' overviewStateForTest: (id) => views.get(id)?.overview ?? {},'
  /* What the last relayout put on screen — the tree a drag's relayouts
     actually rebuild, which some layouts cap well below the windows open. */
  + ' get renderedIdsForTest() { return renderedIds; },'
  + ' get overviewActiveForTest() { return overviewActive; },'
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
  + ' groupElementForTest: (node) => groupEls.get(node) ?? null,'
  + ' finishWindowDragForTest: finishWindowDrag,'
  + ' mergeGroupsForTest: mergeGroups,'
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
  + ' dynamicOrderForTest: dynamicOrder,'
  /* The comparison the arrangements themselves use to decide whether a tree
     already looks like the one they would build: structure and window ids,
     with the weights a divider drag set left out. Exported because it is the
     shape a dynamic mode is a function of, and the tests below pin exactly
     that. */
  + ' shapeOfForTest: shapeOf,'
  + ' visibleLeavesForTest: visibleLeaves, containsNodeForTest: containsNode,'
  + ' collapseForTest: collapse, newSplitForTest: newSplit,'
  + ' masterStackForTest: masterStack, bspPickForTest: bspPick,'
  + ' idsOfForTest: idsOf,'
  + ' TILING_MODES, LAYOUT_MODES, layoutRegistry, registerLayout,'
  + ' get tilingMode() { return tilingModeOf(); },'
  + ' get layoutMode() { return layoutModeOf(); },'
  /* The solar layout's kernel, which is a pure function of (ids, sun, area)
     and is the one piece of layout arithmetic in the shell that can be checked
     without a browser. Exported through a getter for SOLAR so that a test
     moving the sun's mass sees the same object the shell does. */
  + ' solarForTest: { placements: solarPlacements, sunOf: solarSunOf,'
  + '   recalculate: recalculateSolarLayout, get SOLAR() { return SOLAR; },'
  + '   get field() { return solarField; } },'
  /* The matrix layout's kernel, which is a pure function of (windows, screen)
     — the same case as solar's, and checkable here for the same reason. The
     focus history is handed over as the live array rather than a copy, so a
     test can watch what a view.focused did to it. */
  + ' matrixForTest: { calculate: calculateLayout, capacity: matrixCapacity,'
  + '   order: matrixOrderOf, recalculate: recalculateMatrixLayout,'
  + '   stack: focusStack, get MATRIX() { return MATRIX; } },'
  /* The canvas layout's kernel, which is a pure function of (items, viewport,
     area) — the same case again. The places and the viewports are handed over
     as the live maps rather than as copies, so a test can watch what a pan or
     a newly opened window did to them. */
  + ' canvasForTest: { project: canvasProject, fit: canvasFitViewport,'
  + '   sanitize: sanitizeCanvasState,'
  + '   follow: canvasFollow, zoomed: canvasZoomed, bounds: canvasBounds,'
  + '   clamp: canvasClampZoom, places: canvasPlaces,'
  + '   maxCoord: MAX_CANVAS_COORD,'
  + '   viewport: canvasViewportOf, area: canvasAreaOf,'
  + '   recalculate: recalculateCanvasLayout,'
  /* The reload path: what goes into the session file and what comes back out
     of it. A reload is a new page with both maps empty, so this is the whole
     of what stands between it and a desktop swept into a pile. */
  + '   serialise: serialiseCanvas, restore: restoreCanvas,'
  + '   drop: dropCanvasSlots, get slots() { return canvasSlots; },'
  + '   fill: canvasFillFocused, followMargin: canvasFollowMargin,'
  + '   get CANVAS() { return CANVAS; } },'
  /* The session file as it would be written. The save itself is debounced by
     a real timer, so nothing synchronous can observe the message — and what
     is worth checking is what goes *into* the file rather than when. */
  + ' sessionForTest: { serialise: serialiseSession, restore: restoreSession,'
  + '   revive: reviveNode, limits: { depth: MAX_SESSION_DEPTH, nodes: MAX_SESSION_NODES } },'
  + ' resizeForTest: { safeWeight: safeSessionWeight, shift: shiftWeightBetween, min: MIN_WEIGHT },'
  + ' workspacePolicyForTest: { layout: layoutModeOf, tiling: tilingModeOf,'
  + '   edge: edgeGapPx, homes: workspaceHomes, runtime: workspaceRuntime },'
  /* The tray menu's element, and the document's own listeners, so a test can
     see what was drawn and fire the click that missed it. */
  + ' get anrEl() { return anrEl; },'
  + ' get trayMenuEl() { return trayMenuEl; },'
  + ' get clipboardEl() { return clipboardEl; },'
  + ' get launcherEl() { return launcherEl; },'
  + ' get notificationCentreEl() { return notificationCentreEl; },'
  /* The age formatter, which is the one piece of the centre with an
     answer a test can state exactly: everything else it draws is text
     handed to it. */
  + ' notificationAgeForTest: notificationAge,'
  + ' get notificationDndForTest() { return notificationDndManual; },'
  + ' batteryTimeRemainingForTest: typeof batteryTimeRemaining !== "undefined" ? batteryTimeRemaining : undefined,'
  + ' get dndAnnouncerForTest() { return dndAnnouncerEl; },'
  + ' get powerEl() { return powerEl; },'
  /* The power picker's two pure helpers: the duration the battery line is
     drawn from and the sentence each profile gets. The mapping and the
     rounding are answers a test can state exactly, which a rendered row is
     not — the row is checked by what it carries, these by what they say. */
  + ' powerForTest: { duration: formatBatteryDuration,'
  + '   describe: powerProfileDescription, text: batteryTimeText },'
  + ' get networkEl() { return networkEl; },'
  + ' get bluetoothEl() { return bluetoothEl; },'
  + ' get settingsEl() { return settingsEl; },'
  + ' get oskEl() { return oskEl; },'
  /* The calendar's element, and the two pure functions under the clock: what
     the module says for a given moment, and which day the locale starts its
     week on. Both are answers a test can state exactly, which nothing else the
     bar draws is — the rest of it is a number the compositor sampled. */
  + ' get calendarEl() { return calendarEl; },'
  + ' statusOsdForTest: () => ({ timer: statusOsdTimer, output: statusOsdOutput }),'
  + ' clockTextForTest: clockText,'
  + ' applyClockForTest: applyClock,'
  + ' calendarFirstDayForTest: calendarFirstDay,'
  /* The two exception lists behind the week start, so a test can pin them
     against the engine's own `getWeekInfo()` — the path a full engine takes
     and this table is never consulted for. Two paths that never meet at run
     time are exactly the pair that drifts. */
  + ' calendarWeekdaySetsForTest: { sunday: CALENDAR_SUNDAY_FIRST,'
  + '   saturday: CALENDAR_SATURDAY_FIRST },'
  + ' calendarGridForTest: calendarGrid,'
  + ' scrollOffsetsForTest: scrollOffsets,'
  + ' get lockEl() { return lockEl; },'
  + ' applySessionLock: typeof applySessionLock !== "undefined" ? applySessionLock : undefined,'
  + ' applySessionUnlock: typeof applySessionUnlock !== "undefined" ? applySessionUnlock : undefined,'
  + ' get lockTransparentForTest() { return typeof lockTransparent !== "undefined" ? lockTransparent : undefined; },'
  /* What the shell makes of a wallpaper URL: whether it is a film to play
     rather than a picture to draw, which is the one decision the page makes
     about the setting and is a pure function. */
  + ' wallpaperVideoForTest: wallpaperVideoUrl,'
  /* The keyboard's own idea of Shift and which page it is on, which nothing
     drawn on the page says directly — a test reading capitalisation off a
     rendered key would be testing toUpperCase rather than the shell. */
  + ' get oskShiftStateForTest() { return oskShiftState; },'
  + ' get oskPageForTest() { return oskPage; },'
  /* So a test can put the double-tap-lock timer somewhere it is not about to
     collide with the fake clock's actual value, without reaching for the
     fake clock itself — bumping that would also move every tween in every
     other section of this file that runs after this one. */
  + ' set oskShiftTappedAtForTest(v) { oskShiftTappedAt = v; },'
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
  + ' get networkStateForTest() { return networkState; },'
  + ' get bluetoothStateForTest() { return bluetoothState; },'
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
  /* The keymap the compositor sent, which is the only thing the tutorial on
     an empty desktop is drawn from. */
  + ' keybindsForTest: () => keybinds,'
  /* The grid's row count, which decides the whole shape and is a pure function
     of (count, w, h). The arrangement it feeds is checked through the tree the
     mode builds, like the other dynamic ones; this is here because the aspects
     worth checking are the ones no stubbed getBoundingClientRect can produce —
     a 32:9 and a monitor on its end. */
  + ' gridForTest: { rows: gridRows, counts: gridCounts, build: grid },'
  + ' adaptiveForTest: typeof cachedArrangement !== "undefined" ? cachedArrangement : undefined,'
  /* Custom bar widgets registered by a user script, and the registry and
     manifest that hold them. Guarded because the feature is being built in
     parallel with these tests: before it lands the names do not exist in the
     shell, and a bare reference here would throw while evaluating the whole
     shell source, taking every other check in the file with it. Once the
     shell has landed them these are the same bindings it uses. */
  + ' registerWidget: typeof registerWidget !== "undefined" ? registerWidget : undefined,'
  + ' widgetRegistry: typeof widgetRegistry !== "undefined" ? widgetRegistry : undefined,'
  + ' widgetSources: typeof widgetSources !== "undefined" ? widgetSources : undefined,'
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
  + ' registerNotification: typeof registerNotification !== "undefined" ? registerNotification : undefined,'
  + ' notificationRegistry: typeof notificationRegistry !== "undefined" ? notificationRegistry : undefined,'
  + ' applyNotificationExtension: typeof applyNotificationExtension !== "undefined" ? applyNotificationExtension : undefined,'
  + ' activeNotificationDescriptor: typeof activeNotificationDescriptor !== "undefined" ? activeNotificationDescriptor : undefined,'
  + ' showNotification: typeof showNotification !== "undefined" ? showNotification : undefined,'
  + ' notificationsMap: typeof notifications !== "undefined" ? notifications : undefined,'
  + ' applyGameMode: typeof applyGameMode !== "undefined" ? applyGameMode : undefined,'
  + ' get gameModeForTest() { return typeof gameMode !== "undefined" ? gameMode : undefined; },'
  + ' viewportExtensions: typeof viewportExtensionsApi !== "undefined" ? viewportExtensionsApi : undefined,'
  + ' applyShellExtensions: typeof applyShellExtensions !== "undefined" ? applyShellExtensions : undefined,'
  /* The extension-script URL gate and whether it was honoured, so a test can
     pin the allowed/blocked decisions (remote https blocked, file loopback
     allowed) that the CSP meta tag backs up but cannot itself enforce for a
     script the page creates. */
  + ' extensionScriptUrlAllowedForTest: typeof extensionScriptUrlAllowed !== "undefined" ? extensionScriptUrlAllowed : undefined,'
  + ' shellExtensionScriptRejectedForTest: (id) => { try { return shellExtensionStatus.get(id)?.error ?? null; } catch (_) { return null; } },'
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

const mode = process.argv[3] ?? 'tiling';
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
    workspace_state: { 5: { layout: 'matrix', tiling_mode: 'grid' } },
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
    globalThis.__shell.workspacePolicyForTest.layout(5) === 'matrix'
      && globalThis.__shell.workspacePolicyForTest.tiling(5) === 'grid');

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
    const sanitized = globalThis.__shell.canvasForTest.sanitize({ viewports: huge });
    check('session map caps are applied without materialising every entry',
      Object.keys(sanitized.viewports).length === limit && valueReads === limit);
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
        workspaces: { 406: { mode: 'tiling', tree: { type: 'leaf', id: -9, weight: 0 } } },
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
     * catalog, homes, output assignment, floating slots and the DND flag
     * alike (the flag is applied only after both refusals; see below) — so
     * the layout assertions below are what "refused" means. */
    globalThis.__shell.views.clear();
    emit({ type: 'shell.command', command: 'notifications.dnd', args: ['off'] });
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

    /* DND is applied only after both refusals: a refused restore must not
     * toggle it as a side effect. (Before item 1 of this bundle it flipped
     * first, so the colliding restore above — `notification_dnd: true` —
     * turned DND on in the running session even though nothing landed.) */
    globalThis.__shell.views.clear();
    emit({ type: 'shell.command', command: 'notifications.dnd', args: ['off'] });
    open(1204, 'foot');
    emit({ type: 'session.restore', state: JSON.stringify({
      version: 1, notification_dnd: true, workspaces: {}, outputs: {}, floating: [] }) });
    check('a restore refused over open windows does not flip DND',
      globalThis.__shell.notificationDndForTest === false);
    emit({ type: 'session.restore', state: '{"version":2,"notification_dnd":true,"workspaces":{}}' });
    check('a wrong-version restore does not flip DND either',
      globalThis.__shell.notificationDndForTest === false);
    /* The other side: with no windows open the same flag still lands. */
    globalThis.__shell.views.clear();
    emit({ type: 'session.restore', state: JSON.stringify({
      version: 1, notification_dnd: true, workspaces: {}, outputs: {}, floating: [] }) });
    check('an accepted restore still applies its DND flag',
      globalThis.__shell.notificationDndForTest === true);
    emit({ type: 'shell.command', command: 'notifications.dnd', args: ['off'] });

    /* The version header is shared with the compositor's checker (item 4): a
     * duplicate top-level `version` key, or a non-integer version token, is
     * refused here exactly as `check_layout` refuses to write it — even
     * though `JSON.parse` alone would read them as version 1. The duplicate
     * `workspaces` case below is this restore's own rule: the checker does
     * not read that key, but the trees come from it. */
    {
      const plant = (state) => {
        globalThis.__shell.views.clear();
        emit({ type: 'session.restore', state });
      };
      plant('{"version":2,"version":1,"workspaces":{"471":{"type":"leaf","app":"foot"}}}');
      check('a duplicate "version" key is refused, initial 2 and all',
        treeLeaves(471) === null);
      plant('{"version":1,"version":1,"workspaces":{"472":{"type":"leaf","app":"foot"}}}');
      check('a duplicate "version" key is refused even when both say 1',
        treeLeaves(472) === null);
      plant('{"version":1,"workspaces":{},"workspaces":{"473":{"type":"leaf","app":"foot"}}}');
      check('a duplicate "workspaces" key is refused',
        treeLeaves(473) === null);
      plant('{"version":1.0,"workspaces":{"474":{"type":"leaf","app":"foot"}}}');
      check('a non-integer version token (1.0) is refused',
        treeLeaves(474) === null);
      plant('{"version":1e0,"workspaces":{"475":{"type":"leaf","app":"foot"}}}');
      check('an exponent version token (1e0) is refused',
        treeLeaves(475) === null);
      /* And the ordinary document still restores. */
      plant('{"version":1,"workspaces":{"476":{"type":"leaf","app":"foot"}}}');
      check('a plain version-1 document still restores',
        treeLeaves(476) !== null && treeLeaves(476)[0].app === 'foot');
      /* The 476 slot is a pending foot slot now; the duplicate-slot block
       * below opens feet that must land in 463's slots, not this one's.
       * Remove the tree so the next block starts clean. */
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
    globalThis.__shell.registerLayout('tiling', { render() {}, clear() {} });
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

/* The clock's format, and the calendar under it.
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
     once a second: unguarded, one bad character in a config file is a clock
     that stops and takes every output after the first with it. */
  const nonsense = clockOf({ locale: 'not a tag!' }, when);
  check('a language tag the engine cannot parse still draws a clock',
    nonsense.startsWith('󰥔 ') && nonsense.includes('22'));

  /* The format string. A template is the whole module — no glyph is added,
     because adding one would leave no way to ask for a clock without it. */
  check('a format string is expanded, and expanded exactly',
    clockOf({ locale: 'de-DE', format: '%Y-%m-%d %H:%M:%S' }, when)
      === '2026-08-22 14:05:09');
  check('and it is the whole module: no glyph nobody asked for',
    !clockOf({ format: '%H:%M' }, when).includes('󰥔'));
  check('%I and %p are the twelve-hour pair',
    /^02:05 PM$/.test(clockOf({ locale: 'en-US', format: '%I:%M %p' }, when)));
  check('%e and %k pad with spaces where %d and %H pad with zeroes',
    clockOf({ format: '%e|%d' }, new Date(2026, 7, 3, 4, 5)) === ' 3|03'
    && clockOf({ format: '%k|%H' }, new Date(2026, 7, 3, 4, 5)) === ' 4|04');
  check('%F, %T and %j are the compounds they are everywhere else',
    clockOf({ format: '%F %T %j' }, when) === '2026-08-22 14:05:09 234');
  if (hasGerman) {
    check('the named conversions come from the locale, not from a table here',
      clockOf({ locale: 'de-DE', format: '%A %B' }, when) === 'Samstag August');
  }
  check('a percent is a percent and an unknown conversion is left to be seen',
    clockOf({ format: '100%% %Q' }, when) === '100% %Q');

  /* Which day the week starts on is the locale's, not this file's: en-US and
     en-GB are the same language and disagree about it, so nothing short of
     asking about the region can be right. */
  shell.applyClockForTest({ locale: 'en-US' });
  check('a US week starts on Sunday', shell.calendarFirstDayForTest() === 0);
  shell.applyClockForTest({ locale: 'en-GB' });
  check('and a British one on Monday, in the same language',
    shell.calendarFirstDayForTest() === 1);
  shell.applyClockForTest({ locale: 'de-DE' });
  check('as does a German one', shell.calendarFirstDayForTest() === 1);
  shell.applyClockForTest({ locale: 'ar-EG' });
  check('and a week can start on a Saturday, which two answers cannot say',
    shell.calendarFirstDayForTest() === 6);

  /* The table behind all of that, for the engine with no `Intl.Locale` to ask:
     three answers, not two, and the language subtag is not a region — "en"
     uppercased is a two-letter string, and reading it as one is how en-US came
     back as Monday. */
  check('the fallback table knows the three answers apart',
    calendarFirstDayOfRegion('US') === 0
    && calendarFirstDayOfRegion('EG') === 6
    && calendarFirstDayOfRegion('FR') === 1
    && calendarFirstDayOfRegion('EN') === 1);

  /* --- the grid ------------------------------------------------------- */

  /* On a locale whose digits and month names this file can compare with, since
     what the checks below are about is the grid rather than the names in it —
     the names are the section above. */
  shell.applyClockForTest({ locale: 'en-GB' });

  const calendar = () => shell.calendarEl;
  const panel = () => calendar().children[0];
  const cells = () => panel()?.children[1]?.children ?? [];
  const dayCells = () => [...cells()].filter((el) => el._classes.has('calendar-day'));
  const weekdayCells = () =>
    [...cells()].filter((el) => el._classes.has('calendar-weekday'));
  const title = () => panel()?.children[0]?.children[1]?.textContent;
  const arrow = (i) => panel().children[0].children[i];
  const todayButton = () => panel().children[2].children[0];
  const clickEl = (el) => (el.listeners.click ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
  const fire = (type) => (documentListeners[type] ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
  const overlayRects = (from) => sent.slice(from)
    .filter((m) => m.type === 'shell.overlay').at(-1)?.rects ?? null;

  const host = shell.outputs.get(shell.activeOutput);
  const clockEl = host.modules.clock;
  /* Where a clock really sits: the right-hand end of the bar. The stub answers
     every measurement with the whole screen otherwise, which would make the
     clamp below untestable — a panel hanging off a 1920-wide clock is a panel
     hanging off nothing in particular. */
  clockEl.__rect = { left: 1700, top: 4, width: 120, height: 24 };

  let before = sent.length;
  clickEl(clockEl);
  check('clicking the clock opens the calendar', calendar().hidden === false);
  check('and the keyboard lands on its first control, the previous-month arrow',
    arrow(0)._focused === true);
  check('under the clock that was clicked, not over the middle of the desk',
    calendar().style.top === '32px' && calendar().style.left === '1641px');
  check('and the compositor is told where it is, or it is behind the windows',
    (overlayRects(before) ?? []).length > 0);

  check('a week of headings and six weeks of days, always the same six',
    weekdayCells().length === 7 && dayCells().length === 42);
  check('the week starts on the day the locale starts it on',
    weekdayCells()[0].textContent === calendarWeekdayName(calendarFirstDay()));
  const today = new Date();
  const marked = dayCells().filter((el) => el._classes.has('today'));
  check('exactly one day is marked as today',
    marked.length === 1 && marked[0].textContent === String(today.getDate()));
  check('and it is a day of this month rather than a neighbour\'s',
    !marked[0]._classes.has('adjacent'));
  check('the days either side of the month are drawn, dimmed',
    dayCells().some((el) => el._classes.has('adjacent')));

  const thisMonth = title();
  clickEl(arrow(2));
  check('the next arrow steps the month', title() !== thisMonth);
  check('and nothing is marked on a month that does not hold today',
    dayCells().filter((el) => el._classes.has('today')).length === 0);
  /* Pin a month-end date (30 Nov 2026, a Monday) that appears as a leading
     adjacent day in December 2026's six-week grid, so the spillover case is
     exercised every day of the year rather than only at month boundaries. */
  const decGrid = shell.calendarGridForTest({ year: 2026, month: 11 }, new Date(2026, 10, 30));
  const decDays = decGrid.children.filter((el) => el._classes.has('calendar-day'));
  check('a month-end day shown in the next month\'s leading week is adjacent, never today',
    decDays.some((el) => el._classes.has('adjacent') && el.textContent === '30')
    && decDays.filter((el) => el._classes.has('today')).length === 0);
  check('with the panel still where it was: paging must not move it',
    calendar().style.top === '32px' && calendar().style.left === '1641px');

  clickEl(arrow(0));
  check('and the previous arrow steps back to it', title() === thisMonth);

  /* Twelve steps forward is a year, which is the arithmetic that goes wrong
     when a month is stepped by adding one to a number rather than by asking
     Date for the answer. */
  for (let i = 0; i < 12; i++) clickEl(arrow(2));
  check('a year forward is the same month again, in a different year',
    title() !== thisMonth
    && title().replace(/\d+/, '') === thisMonth.replace(/\d+/, ''));
  clickEl(todayButton());
  check('and today\'s date, which is also the way back, is the way back',
    title() === thisMonth
    && dayCells().filter((el) => el._classes.has('today')).length === 1);

  before = sent.length;
  clickEl(clockEl);
  check('clicking the clock again takes it down', calendar().hidden === true);
  check('and the rectangle over the windows goes with it',
    (overlayRects(before) ?? []).length === 0);

  clickEl(clockEl);
  fire('click');
  check('a click that missed the calendar takes it down too',
    calendar().hidden === true);

  clickEl(clockEl);
  clickEl(panel());
  check('but a click on the calendar itself does not: it is mostly text',
    calendar().hidden === false);
  fire('click');

  /* Reopening starts on today rather than where it was left, which is the
     difference between a glance and something that has to be read. */
  clickEl(clockEl);
  clickEl(arrow(2));
  clickEl(clockEl);
  clickEl(clockEl);
  check('and it always reopens on this month, not on the one paged to',
    title() === thisMonth);
  fire('click');

  /* The keyboard's way in, for a desk with no pointer on the bar — the pair
     the network and power pickers each have. */
  emit({ type: 'shell.command', command: 'calendar', args: [] });
  check('the shell verb opens it as well', calendar().hidden === false);
  emit({ type: 'shell.command', command: 'calendar', args: [] });
  check('and closes it again', calendar().hidden === true);

  /* And the bar going away takes it with it. Under `bar: auto` that happens a
     second after it was opened — the bar is only up while Mod4 is held — and a
     dropdown pointing at a bar nobody can see is a rectangle the compositor
     goes on drawing over the windows. Driven here with the per-output toggle,
     which is the same relayout by a different route. */
  clickEl(clockEl);
  emit({ type: 'shell.command', command: 'bar.toggle', args: [] });
  check('hiding the bar takes the calendar hanging off it down',
    calendar().hidden === true);
  emit({ type: 'shell.command', command: 'bar.toggle', args: [] });
  check('and the bar comes back without it', calendar().hidden === true);

  /* The config path, rather than the exported function: the block has to
     survive the compositor's own message, and `clock` absent has to be the
     shipped behaviour rather than an error. */
  emit({ type: 'config', layout: mode,
    clock: { locale: 'de-DE', hour12: false, format: '%d.%m.%Y %H:%M' } });
  check('the config message carries the clock block to the page',
    shell.clockTextForTest(when) === '22.08.2026 14:05');
  emit({ type: 'config', layout: mode });
  check('and a config without one goes back to the shipped shape',
    shell.clockTextForTest(when).startsWith('󰥔 '));

  delete clockEl.__rect;
}

/* --- W3E-04: duplicate Config reply does no rebuild/work ----------------
 *
 * An output.layout sends view.query, whose Config reply usually repeats the
 * previous Config verbatim. That echo used to run the whole apply pipeline:
 * write every theme/motion/gap/border root property again, clear the clock
 * formatter cache and rebuild an open calendar, re-run extension pipelines and
 * re-filter the keymap. Here the reply is fed the same object shape twice after
 * an identical output.layout and the observable work is counted.
 * --------------------------------------------------------------------- */
{
  const shell = globalThis.__shell;
  const calendar = () => shell.calendarEl;
  const host = shell.outputs.get(shell.activeOutput);
  const clockEl = host?.modules?.clock;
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
  const clickEl = (el) => (el.listeners.click ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
  clickEl(clockEl);
  const panelNode = calendar().children[0];
  const openBefore = calendar().hidden === false && panelNode !== undefined;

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
  check('a duplicate Config does not rebuild an open calendar',
    openBefore && calendar().hidden === false && calendar().children[0] === panelNode);
  check('a duplicate Config writes no root style properties',
    styleWrites === 0, `writes=${styleWrites}`);
  check('a duplicate Config does not clear the clock formatter cache or redraw clocks',
    formatterBuilds === 0, `formatters=${formatterBuilds}`);

  /* Put the desktop back: close the calendar and restore the shipped config
     and root properties so the sections after this one start clean. */
  clickEl(clockEl);
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  for (const property of [
    '--bg', '--fg', '--gap', '--gap-outer', '--window-radius', '--window-border',
    '--anim', '--anim-slow', '--ease', '--anim-move', '--ease-move',
    '--anim-layers', '--ease-layers', '--anim-border', '--ease-border',
  ]) {
    documentElement.style.removeProperty(property);
  }
}

/* The grid, month by month and locale by locale.
 *
 * What is above is structural — one heading row and six rows of seven — and
 * its one assertion about the headings compares the shell's grid with the
 * shell's own `calendarWeekdayName(firstDay)`, which is the shell agreeing
 * with itself. Everything below computes both answers independently: which
 * weekday a date falls on comes from `Date.getDay()`, and what the locale
 * calls that weekday comes from the engine's own `Intl` data. A grid whose
 * columns started on one day while its headings named another fails here
 * whatever the code believed, and so does one that drew the same month under
 * two locales that start their week on different days.
 *
 * The months are the ones that go wrong: December 2026 and January 2027 are
 * the two sides of a year boundary, so one trails a week into the new year and
 * the other leads out of the old one; February 2028 is the leap one and
 * February 2025 the short one; November 2026 opens on a Sunday, which is a
 * whole leading week for a Monday-first desk and none at all for a
 * Sunday-first one, and June 2026 opens on a Monday, the mirror image; and
 * December 2026 is drawn under all three week starts, because CLDR has three
 * answers and a calendar that can only say two is wrong for a Saturday-first
 * desk every week of the year.
 */
{
  const shell = globalThis.__shell;
  /* 7 January 2024 was a Sunday, so this is `day` counted from Sunday. */
  const weekdayName = (locale, day) =>
    new Intl.DateTimeFormat(locale, { weekday: 'short' })
      .format(new Date(2024, 0, 7 + day));

  /* The grid as the shell draws it, next to the arithmetic that says what each
     cell ought to hold. Nothing below reads a number back out of the shell:
     `lead` is how far the first of the month is from the week's first day, and
     the dates are that distance walked back from the first and then forward. */
  const gridOf = (locale, view) => {
    shell.applyClockForTest({ locale });
    const grid = shell.calendarGridForTest(view, new Date(2026, 11, 12));
    const headings = grid.children
      .filter((el) => el._classes.has('calendar-weekday'));
    const days = grid.children.filter((el) => el._classes.has('calendar-day'));
    const first = shell.calendarFirstDayForTest();
    const lead = (new Date(view.year, view.month, 1).getDay() - first + 7) % 7;
    const inMonth = new Date(view.year, view.month + 1, 0).getDate();
    const dateAt = (i) => new Date(view.year, view.month, 1 - lead + i);
    return {
      headings, days, first, lead, inMonth, dateAt,
      numbers: days.map((el) => el.textContent),
      plain: days.filter((el) => !el._classes.has('adjacent')),
    };
  };

  /* `lead` and `trail` are the first and last rows as they will be drawn, so
     the literal a reader checks by hand is the literal in the file. */
  const cases = [
    { locale: 'en-US', view: { year: 2026, month: 11 }, first: 0,
      lead: '29 30 1 2 3 4 5', trail: '3 4 5 6 7 8 9' },
    { locale: 'en-GB', view: { year: 2026, month: 11 }, first: 1,
      lead: '30 1 2 3 4 5 6', trail: '4 5 6 7 8 9 10' },
    { locale: 'en-US', view: { year: 2027, month: 0 }, first: 0,
      lead: '27 28 29 30 31 1 2', trail: '31 1 2 3 4 5 6' },
    { locale: 'en-GB', view: { year: 2027, month: 0 }, first: 1,
      lead: '28 29 30 31 1 2 3', trail: '1 2 3 4 5 6 7' },
    /* The third answer: a week that starts on Saturday, which a
       Sunday-or-Monday flag could not express. */
    { locale: 'ar-EG', view: { year: 2026, month: 11 }, first: 6,
      lead: '28 29 30 1 2 3 4', trail: '2 3 4 5 6 7 8' },
    { locale: 'ar-EG', view: { year: 2027, month: 0 }, first: 6,
      lead: '26 27 28 29 30 31 1', trail: '30 31 1 2 3 4 5' },
    /* A month opening on the week's own first day has no leading week; the
       same month under the other week start has six leading days, and the one
       before it a whole seven. */
    { locale: 'en-GB', view: { year: 2026, month: 5 }, first: 1,
      lead: '1 2 3 4 5 6 7', trail: '6 7 8 9 10 11 12' },
    { locale: 'en-US', view: { year: 2026, month: 5 }, first: 0,
      lead: '31 1 2 3 4 5 6', trail: '5 6 7 8 9 10 11' },
    { locale: 'en-GB', view: { year: 2026, month: 10 }, first: 1,
      lead: '26 27 28 29 30 31 1', trail: '30 1 2 3 4 5 6' },
    /* February, long and short. */
    { locale: 'en-GB', view: { year: 2028, month: 1 }, first: 1,
      lead: '31 1 2 3 4 5 6', trail: '6 7 8 9 10 11 12' },
    { locale: 'en-US', view: { year: 2025, month: 1 }, first: 0,
      lead: '26 27 28 29 30 31 1', trail: '2 3 4 5 6 7 8' },
  ];

  for (const c of cases) {
    const tag = `${c.locale} ${c.view.year}`
      + `-${String(c.view.month + 1).padStart(2, '0')}`;
    const g = gridOf(c.locale, c.view);

    check(`${tag}: the week starts where the locale starts it`,
      g.first === c.first);
    check(`${tag}: seven headings over six weeks of seven`,
      g.headings.length === 7 && g.days.length === 42);
    check(`${tag}: the leading week is ${c.lead}`,
      g.numbers.slice(0, 7).join(' ') === c.lead);
    check(`${tag}: the trailing week is ${c.trail}`,
      g.numbers.slice(35).join(' ') === c.trail);
    /* The one assertion that matters: the heading over a column is the name of
       the weekday of the dates in it, month after month. */
    check(`${tag}: every heading names the weekday of the column under it`,
      g.days.every((el, i) => g.headings[i % 7].textContent
        === weekdayName(c.locale, g.dateAt(i).getDay())));
    check(`${tag}: every cell is the day it should be`,
      g.days.every((el, i) => el.textContent === String(g.dateAt(i).getDate())));
    check(`${tag}: exactly the month's own days are unmarked, after ${g.lead}`,
      g.plain.length === g.inMonth
      && g.days.filter((el) => el._classes.has('adjacent')).length
        === 42 - g.inMonth
      && !g.days[g.lead]._classes.has('adjacent')
      && (g.lead === 0 || g.days[g.lead - 1]._classes.has('adjacent')));
    check(`${tag}: and the grid runs from the week's first day to its last`,
      g.dateAt(0).getDay() === c.first
      && g.dateAt(41).getDay() === (c.first + 6) % 7);
  }

  /* The leap February is the month a grid built off "twenty-eight days" loses
     a day from, and the short one is where a grid built off "twenty-nine"
     invents one. */
  const leap = gridOf('en-GB', { year: 2028, month: 1 });
  check('February 2028 is drawn with its twenty-ninth day',
    leap.plain.length === 29 && leap.numbers.includes('29'));
  const short = gridOf('en-US', { year: 2025, month: 1 });
  check('and February 2025 with twenty-eight, none of them a 29th',
    short.plain.length === 28 && !short.plain.some((el) => el.textContent === '29'));

  /* The table behind the week start, for an engine with no `Intl.Locale`.
   *
   * Nothing at run time compares it with the engine's own data, because on a
   * full engine the table is never reached — which is exactly how the two
   * paths drift into disagreeing and leave the same locale on two builds of
   * the shell drawing two different weeks. Pinned here region by region
   * against `getWeekInfo()`, which is CLDR's answer, so a failure means CLDR
   * has moved and the table has to follow it. */
  const weekStartOf = (region) => {
    try {
      const locale = new Intl.Locale(`und-${region}`);
      const info = typeof locale.getWeekInfo === 'function'
        ? locale.getWeekInfo() : locale.weekInfo;
      return info && Number.isFinite(info.firstDay) ? info.firstDay % 7 : null;
    } catch (e) {
      return null;
    }
  };
  const sets = shell.calendarWeekdaySetsForTest;
  const offenders = (set, want) => [...set].filter((region) => {
    const start = weekStartOf(region);
    return start !== null && start !== want;
  });
  if (weekStartOf('US') === 0) {
    const sundayWrong = offenders(sets.sunday, 0);
    const saturdayWrong = offenders(sets.saturday, 6);
    check('every region the fallback calls Sunday-first starts on Sunday'
      + (sundayWrong.length ? ` (${sundayWrong.join(', ')})` : ''),
      sundayWrong.length === 0);
    check('and every Saturday-first one starts on Saturday'
      + (saturdayWrong.length ? ` (${saturdayWrong.join(', ')})` : ''),
      saturdayWrong.length === 0);
  }
  check('a Chinese week starts on Monday, which is what the engine says too',
    calendarFirstDayOfRegion('CN') === 1);
  check('and so does an Emirati one: neither starts on Sunday or Saturday',
    calendarFirstDayOfRegion('AE') === 1);

  /* And the whole path, not just the table: with `Intl.Locale` gone the week
     start has to come out of the tag itself, and the headings still have to
     sit over the columns they name. */
  const realLocale = Intl.Locale;
  try {
    Intl.Locale = undefined;
    shell.applyClockForTest({ locale: 'en-US' });
    check('with no Intl.Locale at all a US tag still starts the week on Sunday',
      shell.calendarFirstDayForTest() === 0);
    shell.applyClockForTest({ locale: 'en-GB' });
    check('and a British tag on Monday', shell.calendarFirstDayForTest() === 1);
    shell.applyClockForTest({ locale: 'zh-CN' });
    check('and a Chinese tag on Monday, as the engine\'s data would have said',
      shell.calendarFirstDayForTest() === 1);
    const fallbackGrid = shell.calendarGridForTest({ year: 2026, month: 11 },
      new Date(2026, 11, 12));
    const fallbackHeadings = fallbackGrid.children
      .filter((el) => el._classes.has('calendar-weekday'));
    const fallbackDays = fallbackGrid.children
      .filter((el) => el._classes.has('calendar-day'));
    check('and the headings still name the columns under them',
      fallbackDays[0].textContent === '30'
      && fallbackHeadings[0].textContent === weekdayName('zh-CN', 1));
  } finally {
    Intl.Locale = realLocale;
  }

  /* Every check above chose a locale; leave the harness in the shipped shape,
     which is what the config message at the end of the section before this one
     had already done. */
  shell.applyClockForTest(null);
}

/* Placement on a two-monitor desk. The shell is one page spanning the whole
 * layout — two 2560x1440 monitors are one 5120x1440 canvas to it — so a
 * picker centred at 50%/50% of the page lands on the seam between two
 * monitors rather than in the middle of either. `#clipboard` is instead
 * docked over the active output's own rect from renderClipboard, the same
 * way `#osk` is docked from renderOsk, and this is the one thing the harness
 * can actually observe about that without a real layout engine: the inline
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

/* The two radio pickers. NetworkManager and BlueZ are on the system bus, which
 * the page cannot reach; the compositor reads them and sends a snapshot, and
 * everything here is what the shell does with one. What is worth checking is
 * that a row sends the verb the compositor accepts and nothing else — a picker
 * that names an access point by object path, or asks to connect to a network
 * it should be asking for a passphrase for, is a picker that does nothing at
 * all on a real desktop. */
{
  const picker = () => globalThis.__shell.networkEl;
  /* The docking box `picker()` names to the compositor is only ever the
     output-sized frame the dialog is centred in — see renderNetworkPicker's
     own comment for why. Everything actually drawn is one level in, inside
     the `.radio-dialog` that box holds. */
  const dialog = () => picker().children[0];
  const rows = () => (dialog()?.children[1]?.children ?? [])
    .map((item) => item.children[0]);
  const click = (el, event = {}) => (el.listeners.click ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, ...event }));
  const key = (el, k) => (el.listeners.keydown ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, key: k }));
  const fire = (type) => (documentListeners[type] ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));

  const snapshot = (extra = {}) => ({
    type: 'network.update',
    available: true,
    wireless: true,
    enabled: true,
    state: 'connected',
    ssid: 'kitchen',
    access_points: [
      { ssid: 'kitchen', strength: 88, security: 'wpa2', known: true, active: true },
      { ssid: 'office', strength: 70, security: 'wpa2', known: true, active: false },
      { ssid: 'neighbour', strength: 61, security: 'wpa2', known: false, active: false },
      { ssid: 'cafe', strength: 40, security: '', known: false, active: false },
      { ssid: 'campus', strength: 30, security: 'enterprise', known: false, active: false },
      { ssid: 'library', strength: 24, security: 'owe', known: false, active: false },
    ],
    ...extra,
  });

  /* Where every open actually starts. `networkState` is null until the
     worker's first D-Bus read comes back, and the picker is on screen before
     that — so this is the first frame somebody sees, and it has to say it is
     looking rather than accuse a NetworkManager that has not been asked. */
  emit({ type: 'shell.command', command: 'network', args: [] });
  check('a picker opened before the first snapshot says it is looking',
    dialog().children[1].children[0].textContent === 'Looking…');
  emit({ type: 'shell.command', command: 'network', args: [] });

  emit(snapshot());
  check('a snapshot is kept but nothing is drawn until the picker is asked for',
    picker().children.length === 0);

  let before = sent.length;
  emit({ type: 'shell.command', command: 'network', args: [] });
  check('the binding opens the picker', picker().hidden === false);
  /* Absent `enabled` is the open: a scan is the radio transmitting, so the
     compositor does not start one until something says it is being looked
     at. */
  check('and says it is open, which is what starts the scan',
    sent.slice(before).some((m) => m.type === 'network.scan' &&
      m.enabled === undefined));
  check('every access point the compositor listed is a row',
    rows().length === 6);
  check('the one in use says so',
    rows()[0]._classes.has('active') &&
    rows()[0].children[2].textContent === 'connected');
  check('a network with a saved connection is marked as one',
    rows()[1].children[2].textContent === 'saved');
  check('an open one says that rather than nothing',
    rows()[3].children[2].textContent === 'open');
  /* The one word that changes what the row does: a passphrase is the wrong
     question for an enterprise network, and the picker has to know before it
     offers a box. */
  check('and an enterprise one is named as what it is',
    rows()[4].children[2].textContent === 'enterprise');
  /* Enhanced Open is encrypted, and has no credential: a lock on the row —
     before the compositor classified it, this was drawn as open — and a click
     that joins it with no passphrase box, because there is nothing to type
     into one. */
  check('an Enhanced Open network is drawn as secured rather than open',
    rows()[5].children[2].textContent === '' &&
    rows()[5].children.some((c) => c._classes.has('radio-lock')));

  before = sent.length;
  click(rows()[0]);
  check('clicking the network in use leaves it',
    sent.slice(before).some((m) => m.type === 'network.disconnect'));

  before = sent.length;
  click(rows()[1]);
  check('a saved network is joined with no passphrase asked for',
    sent.slice(before).some((m) => m.type === 'network.connect' &&
      m.ssid === 'office' && m.passphrase === undefined));

  before = sent.length;
  click(rows()[3]);
  check('and so is an open one',
    sent.slice(before).some((m) => m.type === 'network.connect' &&
      m.ssid === 'cafe' && m.passphrase === undefined));

  before = sent.length;
  click(rows()[4]);
  check('an enterprise network is not offered a passphrase box it cannot use',
    !sent.slice(before).some((m) => m.type === 'network.connect') &&
    dialog().children[2]?._classes.has('radio-error') === true);

  before = sent.length;
  click(rows()[5]);
  check('and Enhanced Open joins from the click, with no box to type in',
    sent.slice(before).some((m) => m.type === 'network.connect' &&
      m.ssid === 'library' && m.passphrase === undefined) &&
    dialog().children[1].children.length === 6);

  /* The passphrase box, which is the one part of this shell that receives real
     typed text. The out-of-process shell is a Wayland client, so keys reach it
     the way they reach any client — once something moves the keyboard, which
     is what `shell.focus` is for. */
  emit({ type: 'view.focused', id: 3 });
  emit(snapshot());
  before = sent.length;
  click(rows()[2]);
  check('an unknown secured network asks for a passphrase rather than joining',
    !sent.slice(before).some((m) => m.type === 'network.connect'));

  const box = () => dialog().children[1].children[2].children[1];
  check('the box is under the row it belongs to',
    box()?._classes.has('radio-passphrase') === true);
  const input = () => box().children[0];
  check('and it is a password field, not a plain one',
    input().type === 'password');

  before = sent.length;
  key(input(), 'Enter');
  check('an empty passphrase sends nothing at all',
    !sent.slice(before).some((m) => m.type === 'network.connect'));
  /* And it says why, rather than returning silently: a submit that does
     nothing visible is indistinguishable from a frozen picker, which is
     the one reading the settings fields never leave available — each of
     theirs states its refusal under the row it belongs to. */
  check('and the refusal is explained in the box instead',
    box().querySelector('.radio-passphrase-error')?.textContent ===
      'Enter a passphrase to join.' &&
    input().getAttribute('aria-invalid') === 'true');
  /* Typing again takes the refusal away, the way a settings field's
     clears once the value is one that will be sent. The harness sets
     `value` directly rather than firing an `input` event for it, so the
     event is fired here the way a browser would after a keystroke. */
  input().value = 'x';
  (input().listeners.input ?? []).forEach((fn) => fn({}));
  check('and typing takes the explanation away',
    box().querySelector('.radio-passphrase-error') === null &&
    input().getAttribute('aria-invalid') === null);
  input().value = '';

  /* A snapshot arrives several times a second while the radio scans, and a
     redraw rebuilds the picker from nothing — which would throw away a
     half-typed passphrase on a message nobody sent. */
  input().value = 'part';
  emit(snapshot({ scanning: true }));
  check('a snapshot arriving mid-passphrase does not rebuild the box under it',
    input().value === 'part');

  input().value = 'hunter2';
  before = sent.length;
  key(input(), 'Enter');
  check('Enter joins the network with what was typed',
    sent.slice(before).some((m) => m.type === 'network.connect' &&
      m.ssid === 'neighbour' && m.passphrase === 'hunter2'));
  /* Joining takes seconds and fails often — a mistyped passphrase is the usual
     reason — and a picker that closed on submit would take the answer with
     it. */
  check('and the picker stays up to show what came of it',
    picker().hidden === false);
  /* The keyboard stays with it. It used to go back to the window here, which
     was right when the box was the only part of this picker a keyboard could
     reach; now the rows can be steered, and handing the keyboard away while
     the list is still on screen would put it back out of reach. */
  check('and keeps the keyboard, because the list is still there to steer',
    !sent.slice(before).some((m) => m.type === 'view.focus' && m.id === 3));

  click(rows()[2]);
  before = sent.length;
  key(input(), 'Escape');
  check('Escape abandons the box without joining anything',
    !sent.slice(before).some((m) => m.type === 'network.connect') &&
    dialog().children[1].children[2].children.length === 1);
  check('and leaves the picker up rather than taking it down with the box',
    picker().hidden === false);

  before = sent.length;
  click(dialog().children[0].children[1]);
  /* Absent `enabled` rather than the opposite of what was drawn: the snapshot
     the picker drew from may already be stale, and a computed opposite would
     turn the radio back on a moment after somebody turned it off. */
  check('the header switch toggles the radio without saying which way',
    sent.slice(before).some((m) => m.type === 'network.radio' &&
      m.enabled === undefined));

  emit(snapshot({ error: 'Secrets were required, but not provided' }));
  check('and what NetworkManager said about a refusal is drawn on the picker',
    dialog().children.at(-1).textContent.includes('Secrets were required'));

  before = sent.length;
  fire('click');
  check('a click that missed takes the picker down', picker().hidden === true);
  check('and stops the scan, which is a radio nobody is looking at',
    sent.slice(before).some((m) => m.type === 'network.scan' &&
      m.enabled === false));

  emit({ type: 'network.update', available: false });
  emit({ type: 'shell.command', command: 'network', args: [] });
  check('no NetworkManager is said rather than drawn as an empty list',
    dialog().children[1].children[0].textContent.includes('NetworkManager'));
  emit({ type: 'network.update', available: true, wireless: true, enabled: false });
  check('and a radio that is switched off says that instead',
    dialog().children[1].children[0].textContent.includes('switched off'));
  emit({ type: 'shell.command', command: 'network', args: [] });
}

/* An SSID is drawn sanitized: control, bidi-override and zero-width
 * characters are stripped where a name is shown — the row, the spoken
 * name, the passphrase prompt — so a neighbouring broadcaster cannot draw
 * a trusted name reordered or invisible-spoofed. The name a join is asked
 * for keeps its exact characters: that is what the compositor matches
 * against the radio's. */
{
  const picker = () => globalThis.__shell.networkEl;
  const dialog = () => picker().children[0];
  const rows = () => (dialog()?.children[1]?.children ?? [])
    .map((item) => item.children[0]);
  const click = (el, event = {}) => (el.listeners.click ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, ...event }));

  /* U+202E (right-to-left override) reorders what follows it; U+200B is
   * an invisible zero-width space. Drawn, the first would show the
   * trusted name backwards-ish and the second would compare visually
   * equal to it — both stripped before either is shown. */
  const spoof = 'kit\u202Echen\u200B';
  emit({
    type: 'network.update',
    available: true,
    wireless: true,
    enabled: true,
    state: 'connected',
    ssid: spoof,
    access_points: [
      { ssid: spoof, strength: 90, security: 'wpa2', known: false, active: false },
    ],
  });
  emit({ type: 'shell.command', command: 'network', args: [] });

  /* Row shape: [icon, label, detail] — the label child is index 1. */
  check('a row draws the SSID without its spoofing characters',
    rows()[0].children[1].textContent === 'kitchen');
  /* The spoken name is the sanitized one too: a screen reader reordering
   * bidi text says the spoofed name just as a drawing does. */
  check('and the row is named without them',
    rows()[0].getAttribute('aria-label') === 'kitchen, secured, signal 3 of 4');

  /* The passphrase box opens for the spoofed name, and its prompt — where
   * the name is trusted most, being the name a secret is about to be typed
   * for — shows the sanitized form, while the join it submits carries the
   * exact SSID the compositor sent. */
  let before = sent.length;
  click(rows()[0]);
  check('clicking the spoofed secured network asks for a passphrase',
    !sent.slice(before).some((m) => m.type === 'network.connect'));
  const box = () => dialog().children[1].children[0].children[1];
  const input = () => box().children[0];
  check('and the prompt names the sanitized SSID',
    input().placeholder === 'Passphrase for kitchen');

  input().value = 'correct horse';
  (input().listeners.keydown ?? []).forEach((fn) =>
    fn({ preventDefault() {}, stopPropagation() {}, key: 'Enter' }));
  check('but the join is asked for under the exact SSID',
    sent.slice(before).some((m) => m.type === 'network.connect' &&
      m.ssid === spoof && m.passphrase === 'correct horse'));

  emit({ type: 'shell.command', command: 'network', args: [] });
}

/* Placement on a two-monitor desk — see the clipboard's own placement test
 * above for why 50%/50% is the wrong centre and what the harness can check
 * about the fix instead. This is the bug as it was actually reported: the
 * Wi-Fi picker opened from the bar's `net` module landing between two
 * monitors rather than on the one that was clicked. */
{
  const picker = () => globalThis.__shell.networkEl;

  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 2560, height: 1440,
      usable_x: 0, usable_y: 30, usable_width: 2560, usable_height: 1410,
      scale: 1, transform: 'normal', modes: [], enabled: true },
    { name: 'DP-2', x: 2560, y: 0, width: 2560, height: 1440,
      usable_x: 2560, usable_y: 30, usable_width: 2560, usable_height: 1410,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-2'] });

  emit({ type: 'shell.command', command: 'network', args: [] });
  check('the docking box sits over the active output, not the middle of the page',
    picker().style.left === '2560px' && picker().style.top === '0px' &&
    picker().style.width === '2560px' && picker().style.height === '1440px');
  emit({ type: 'shell.command', command: 'network', args: [] });

  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
}

/* The Bluetooth picker, which is the same overlay with different verbs. */
{
  const picker = () => globalThis.__shell.bluetoothEl;
  /* The docking box `picker()` names to the compositor is only ever the
     output-sized frame the dialog is centred in — see renderBluetoothPicker's
     own comment for why. Everything actually drawn is one level in, inside
     the `.radio-dialog` that box holds. */
  const dialog = () => picker().children[0];
  const rows = () => dialog()?.children[1]?.children ?? [];
  const click = (el, event = {}) => (el.listeners.click ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, ...event }));
  const fire = (type) => (documentListeners[type] ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));

  emit({ type: 'shell.command', command: 'bluetooth', args: [] });
  check('a Bluetooth picker opened before the first snapshot says it is looking',
    dialog().children[1].children[0].textContent === 'Looking…');
  emit({ type: 'shell.command', command: 'bluetooth', args: [] });

  emit({ type: 'bluetooth.update', available: true, powered: true,
    discovering: true, adapter: 'thinkpad', devices: [
      { address: 'AA:BB:CC:DD:EE:01', name: 'mouse', icon: 'input-mouse',
        paired: true, trusted: true, connected: true },
      { address: 'AA:BB:CC:DD:EE:02', name: 'headset', icon: 'audio-headset',
        paired: true, trusted: true, connected: false },
      { address: 'AA:BB:CC:DD:EE:03', name: 'speaker', icon: '',
        paired: false, trusted: false, connected: false, rssi: -74 },
    ] });
  check('a snapshot is kept but nothing is drawn until the picker is asked for',
    picker().children.length === 0);

  let before = sent.length;
  emit({ type: 'shell.command', command: 'bluetooth', args: [] });
  check('the binding opens the picker', picker().hidden === false);
  check('and starts the discovery, which is the radio transmitting',
    sent.slice(before).some((m) => m.type === 'bluetooth.scan' &&
      m.enabled === undefined));
  check('every device is a row', rows().length === 3);
  check('a device the adapter can hear says how loudly',
    rows()[2].children[2].textContent === '-74 dBm');

  before = sent.length;
  click(rows()[2]);
  /* One verb for a row somebody tapped. The compositor pairs, trusts and
     connects in that order — doing it here would be three messages and an
     order the shell has no reason to know. */
  check('tapping a device that is not connected connects it, by address',
    sent.slice(before).some((m) => m.type === 'bluetooth.device' &&
      m.address === 'AA:BB:CC:DD:EE:03' && m.action === 'connect'));

  before = sent.length;
  click(rows()[0]);
  check('and tapping the one that is disconnects it',
    sent.slice(before).some((m) => m.type === 'bluetooth.device' &&
      m.address === 'AA:BB:CC:DD:EE:01' && m.action === 'disconnect'));

  before = sent.length;
  click(rows()[1], { target: rows()[1].children[3] });
  check('the cross on a paired device forgets it rather than connecting',
    sent.slice(before).some((m) => m.type === 'bluetooth.device' &&
      m.address === 'AA:BB:CC:DD:EE:02' && m.action === 'forget') &&
    !sent.slice(before).some((m) => m.action === 'connect'));

  before = sent.length;
  click(dialog().children[0].children[1]);
  check('the header switch toggles the adapter without saying which way',
    sent.slice(before).some((m) => m.type === 'bluetooth.power' &&
      m.enabled === undefined));

  before = sent.length;
  fire('click');
  check('a click that missed takes the picker down', picker().hidden === true);
  check('and stops the discovery with it',
    sent.slice(before).some((m) => m.type === 'bluetooth.scan' &&
      m.enabled === false));

  emit({ type: 'bluetooth.update', available: false });
  emit({ type: 'shell.command', command: 'bluetooth', args: [] });
  check('no adapter is said rather than drawn as an empty list',
    dialog().children[1].children[0].textContent.includes('No Bluetooth'));
  emit({ type: 'shell.command', command: 'bluetooth', args: [] });
}

/* Placement on a two-monitor desk — see the clipboard's own placement test
 * above for why 50%/50% is the wrong centre and what the harness can check
 * about the fix instead. */
{
  const picker = () => globalThis.__shell.bluetoothEl;

  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 2560, height: 1440,
      usable_x: 0, usable_y: 30, usable_width: 2560, usable_height: 1410,
      scale: 1, transform: 'normal', modes: [], enabled: true },
    { name: 'DP-2', x: 2560, y: 0, width: 2560, height: 1440,
      usable_x: 2560, usable_y: 30, usable_width: 2560, usable_height: 1410,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-2'] });

  emit({ type: 'shell.command', command: 'bluetooth', args: [] });
  check('the docking box sits over the active output, not the middle of the page',
    picker().style.left === '2560px' && picker().style.top === '0px' &&
    picker().style.width === '2560px' && picker().style.height === '1440px');
  emit({ type: 'shell.command', command: 'bluetooth', args: [] });

  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
}

/* The on-screen keyboard. Unlike every picker above, what it sends is not a
 * fact read off a snapshot but an instruction — press this key — so what is
 * worth checking is that a tap on a drawn key is the keysym `osk.key` says it
 * is, that Shift and Caps Lock change what gets sent rather than only what is
 * drawn, and that the two independent reasons it can be on screen — the
 * compositor's `osk.wanted` and a person's own Mod4+Shift+k — behave the way
 * their own comments in osk.js say they do. */
{
  const el = () => globalThis.__shell.oskEl;
  const panel = () => el().children[0];
  const row = (i) => panel().children[i];
  const press = (button) => (button.listeners.pointerdown ?? [])
    .forEach((fn) => fn({ preventDefault() {}, pointerId: 1 }));
  const release = (button) => (button.listeners.pointerup ?? [])
    .forEach((fn) => fn({ preventDefault() {}, pointerId: 1 }));
  const tap = (button) => { press(button); release(button); };
  const clickIt = (button) => (button.listeners.click ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
  const keysOf = (m) => m.filter((x) => x.type === 'osk.key');

  check('the keyboard is not drawn until something asks for it',
    el().children.length === 0);

  let before = sent.length;
  emit({ type: 'osk.wanted', wanted: true });
  check('a text-input becoming enabled brings it up on its own',
    el().hidden === false);
  check('and what it floats above the windows takes the press but not the keyboard',
    (sent.slice(before).filter((m) => m.type === 'shell.overlay').at(-1)
      ?.rects ?? []).some((r) => r.keep_focus === true));
  check('on the letters page, to start', globalThis.__shell.oskPageForTest === 'letters');
  check('the top row is the ten letters of a QWERTY keyboard',
    row(0).children.length === 10 && row(0).children[0].textContent === 'q');
  check('the middle row is nine letters, no Shift or Backspace on it',
    row(1).children.length === 9);
  check('the bottom letter row carries Shift and Backspace either side of seven letters',
    row(2).children.length === 9 &&
    row(2).children[1].textContent === 'z');

  before = sent.length;
  tap(row(0).children[0]);
  check('tapping "q" presses and releases its own keysym, nothing else',
    keysOf(sent.slice(before)).length === 2 &&
    sent[before].keysym === 'q'.codePointAt(0) && sent[before].pressed === true &&
    sent[before + 1].keysym === 'q'.codePointAt(0) && sent[before + 1].pressed === false);

  /* Shift: one tap arms a single capital letter, sent as the base keysym
     wrapped in a real Shift_L rather than as the capital's own keysym — see
     the file banner in osk.js for why sending 'A' directly would not work. */
  clickIt(row(2).children[0]);
  check('one tap on Shift arms the next letter', globalThis.__shell.oskShiftStateForTest === 'upper');
  check('and the keyboard redraws showing capitals',
    row(0).children[0].textContent === 'Q');

  before = sent.length;
  tap(row(0).children[0]);
  const oneShot = keysOf(sent.slice(before));
  check('a capital is a real Shift_L held around the base letter, not the capital\'s own keysym',
    oneShot.length === 4 &&
    oneShot[0].keysym === 0xffe1 && oneShot[0].pressed === true &&
    oneShot[1].keysym === 'q'.codePointAt(0) && oneShot[1].pressed === true &&
    oneShot[2].keysym === 'q'.codePointAt(0) && oneShot[2].pressed === false &&
    oneShot[3].keysym === 0xffe1 && oneShot[3].pressed === false);
  check('and the one-shot is consumed: the next letter is lower case again',
    globalThis.__shell.oskShiftStateForTest === 'lower');

  /* Caps Lock: a double tap on Shift, entered the same way a phone keyboard
     enters it since there is no separate key here to dedicate to it. The
     lock timer is reset well outside the double-tap window first, or this
     block's own first click would read as a double tap of the single tap
     above rather than as the first of a pair of its own. */
  globalThis.__shell.oskShiftTappedAtForTest = -Infinity;
  clickIt(row(2).children[0]);
  clickIt(row(2).children[0]);
  check('a double tap on Shift locks it',
    globalThis.__shell.oskShiftStateForTest === 'caps');

  before = sent.length;
  tap(row(0).children[0]);
  const capped = keysOf(sent.slice(before));
  check('a locked capital sends the base keysym with no Shift wrapped around it — '
    + 'the real Caps Lock modifier is already doing the casing',
    capped.length === 2 && capped[0].keysym === 'q'.codePointAt(0));
  check('and Caps Lock does not consume itself the way the one-shot does',
    globalThis.__shell.oskShiftStateForTest === 'caps');

  clickIt(row(2).children[0]);
  check('a third tap on Shift, not a double tap, leaves Caps Lock',
    globalThis.__shell.oskShiftStateForTest === 'lower');

  /* Symbols: the same base-plus-real-Shift trick, over a different pair of
     rows, so a shifted symbol's own keysym is never sent either. */
  const pageToggle = () => row(3).children[0];
  check('the bottom row opens with the page toggle', pageToggle().textContent === '?123');
  clickIt(pageToggle());
  check('the page toggle switches to symbols', globalThis.__shell.oskPageForTest === 'symbols');
  check('the number row is drawn plain', row(0).children[0].textContent === '1');

  before = sent.length;
  tap(row(0).children[0]);
  check('an unshifted digit is sent as itself, no Shift involved',
    keysOf(sent.slice(before)).length === 2 &&
    sent[before].keysym === '1'.codePointAt(0));

  /* Reset again: without it this tap would land inside the double-tap window
     of the click that left Caps Lock above and lock it right back on rather
     than arming a one-shot Shift. */
  globalThis.__shell.oskShiftTappedAtForTest = -Infinity;
  clickIt(row(2).children[0]);
  check('Shift is drawn on the symbols page too', row(0).children[0].textContent === '!');
  before = sent.length;
  tap(row(0).children[0]);
  const shiftedSymbol = keysOf(sent.slice(before));
  check('a shifted symbol is the digit\'s own base keysym under a real Shift, not "!"\'s own',
    shiftedSymbol[0].keysym === 0xffe1 &&
    shiftedSymbol[1].keysym === '1'.codePointAt(0));
  clickIt(pageToggle());
  check('the toggle reads ABC on the symbols page and switches back',
    globalThis.__shell.oskPageForTest === 'letters');

  /* Backspace, Space, Enter and the arrows: each its own fixed keysym, none
     of them touched by Shift. */
  before = sent.length;
  tap(row(2).children.at(-1));
  check('Backspace sends the BackSpace keysym',
    keysOf(sent.slice(before))[0].keysym === 0xff08);

  const bottomRow = row(3);
  before = sent.length;
  tap(bottomRow.children[2]);
  check('the wide middle key of the bottom row is Space',
    keysOf(sent.slice(before))[0].keysym === 0x0020);
  before = sent.length;
  tap(bottomRow.children.at(-1));
  check('and the last key of it is Enter',
    keysOf(sent.slice(before))[0].keysym === 0xff0d);

  const navRow = row(4);
  before = sent.length;
  tap(navRow.children[1]);
  check('the arrow row sends Left, Up, Down, Right in that order',
    keysOf(sent.slice(before))[0].keysym === 0xff51);

  /* A key held down when the keyboard is hidden out from under it — an
     `osk.wanted: false` arriving mid-press — must still send its release, or
     the client the last tap landed on would be left with that key logically
     down forever. */
  before = sent.length;
  press(row(0).children[0]);
  emit({ type: 'osk.wanted', wanted: false });
  check('hiding the keyboard mid-press releases whatever was held',
    keysOf(sent.slice(before)).some((m) => m.pressed === false));
  check('and the keyboard actually went away', el().hidden === true);

  /* The two independent reasons the keyboard can be up. */
  emit({ type: 'shell.command', command: 'osk', args: [] });
  check('Mod4+Shift+k opens it by hand', el().hidden === false);
  emit({ type: 'osk.wanted', wanted: false });
  check('a manual open outlives the field it was for losing focus, wanted or not',
    el().hidden === false);
  emit({ type: 'shell.command', command: 'osk', args: [] });
  check('the same binding closes a manually-opened keyboard', el().hidden === true);

  emit({ type: 'osk.wanted', wanted: true });
  check('wanted still opens it once nothing is pinning it open', el().hidden === false);
  emit({ type: 'shell.command', command: 'osk', args: [] });
  check('the hide button (the same toggle) dismisses it even though the field is still enabled',
    el().hidden === true);
  /* `osk.wanted` is only ever sent on the edge — see its own doc comment in
     event.rs — so the compositor never repeats a `true` the shell has not
     seen turn `false` first; a dismissal only has to survive until the next
     *change*, which is what this checks. */
  emit({ type: 'osk.wanted', wanted: false });
  emit({ type: 'osk.wanted', wanted: true });
  check('a fresh want — the field losing focus and gaining it again — gets to ask again',
    el().hidden === false);

  /* Closing the keyboard puts the layer back to 'lower' — and Caps Lock is
     the one state where "back to lower" has something to send. The one-shot
     Shift is local to this page (the Shift_L it wraps a tap in comes back up
     inside the tap), so hiding under it owes the seat nothing; Caps Lock
     latched the seat's own lock modifier on the way in, and that latch
     outlives the panel, so hiding under it has to send the toggle back out
     or the seat goes on typing capitals with no keyboard on screen. */
  globalThis.__shell.oskShiftTappedAtForTest = -Infinity;
  clickIt(row(2).children[0]);
  check('one-shot armed before the close',
    globalThis.__shell.oskShiftStateForTest === 'upper');

  before = sent.length;
  emit({ type: 'osk.wanted', wanted: false });
  check('hiding under a one-shot Shift drops it back to lower',
    globalThis.__shell.oskShiftStateForTest === 'lower');
  check('... and owes the seat no keysym for it — none was ever held',
    keysOf(sent.slice(before)).length === 0);
  emit({ type: 'osk.wanted', wanted: true });
  check('reopened, the letters are lower case again',
    row(0).children[0].textContent === 'q');

  globalThis.__shell.oskShiftTappedAtForTest = -Infinity;
  clickIt(row(2).children[0]);
  clickIt(row(2).children[0]);
  check('caps locked again for the close test',
    globalThis.__shell.oskShiftStateForTest === 'caps');
  check('and the Shift key shows the locked glyph, letters drawn capital',
    row(2).children[0].textContent === '⇪' && row(0).children[0].textContent === 'Q');

  /* Caps Lock is a letters-only modifier, the way it is on hardware: the
     symbols page under it shows and sends its digits plain. */
  clickIt(pageToggle());
  check('under Caps Lock a digit is still drawn plain',
    row(0).children[0].textContent === '1');
  before = sent.length;
  tap(row(0).children[0]);
  check('and sent plain — no Shift wrapped around it',
    keysOf(sent.slice(before)).length === 2 &&
    sent[before].keysym === '1'.codePointAt(0));
  check('and Caps Lock survives the trip to the symbols page',
    globalThis.__shell.oskShiftStateForTest === 'caps');
  clickIt(pageToggle());

  before = sent.length;
  emit({ type: 'osk.wanted', wanted: false });
  const capsOff = keysOf(sent.slice(before));
  check('hiding under Caps Lock drops the layer to lower',
    globalThis.__shell.oskShiftStateForTest === 'lower');
  check('and sends the Caps_Lock toggle back out, so no modifier stays latched in the seat',
    capsOff.length === 2 &&
    capsOff[0].keysym === 0xffe5 && capsOff[0].pressed === true &&
    capsOff[1].keysym === 0xffe5 && capsOff[1].pressed === false);
  emit({ type: 'osk.wanted', wanted: true });
  check('reopened after a caps close, letters are lower case and Shift is plain again',
    row(0).children[0].textContent === 'q' && row(2).children[0].textContent === '⇧');
  before = sent.length;
  tap(row(0).children[0]);
  check('and a tap after reopening types lower case, nothing latched on either side',
    keysOf(sent.slice(before)).length === 2 &&
    sent[before].keysym === 'q'.codePointAt(0) && sent[before].pressed === true);

  /* The close also clears the double-tap stamp: a stamp from before the
     panel went away must not make the first Shift tap after reopening read
     as the second half of a double tap — and lock Caps Lock unasked. The
     stamp is parked in the future so any click counts as a double tap
     unless the close cleared it. */
  globalThis.__shell.oskShiftTappedAtForTest = 1e9;
  emit({ type: 'osk.wanted', wanted: false });
  emit({ type: 'osk.wanted', wanted: true });
  clickIt(row(2).children[0]);
  check('the first Shift tap after reopening is a one-shot, not an accidental Caps Lock',
    globalThis.__shell.oskShiftStateForTest === 'upper');
  globalThis.__shell.oskShiftTappedAtForTest = -Infinity;
  clickIt(row(2).children[0]);
  check('and a deliberate second tap turns that one-shot back off',
    globalThis.__shell.oskShiftStateForTest === 'lower');

  emit({ type: 'shell.command', command: 'osk', args: [] });
  emit({ type: 'osk.wanted', wanted: false });
}

/* The `osk` config key: 'auto' (the default), 'manual' and 'off'. Whether
 * `osk.wanted` is ever sent true is the compositor's own decision — see
 * sync_osk_wanted's tests in input.rs, which this file cannot reach — so what
 * is left to check here is the one thing only the shell can enforce: 'off'
 * refuses the chord, and drops a keyboard that was already pinned open the
 * moment the setting reaches it, rather than leaving it up until something
 * else changes. 'manual' is not tested beyond "the chord still works", since
 * as far as this file can see it behaves exactly like 'auto'. */
{
  const el = () => globalThis.__shell.oskEl;
  const config = (osk) => emit({ type: 'config', layout: mode, rules: HARNESS_RULES, osk });

  emit({ type: 'shell.command', command: 'osk', args: [] });
  check('the chord opens the keyboard under the default auto mode', el().hidden === false);
  emit({ type: 'shell.command', command: 'osk', args: [] });
  check('and closes it again', el().hidden === true);

  config('manual');
  emit({ type: 'shell.command', command: 'osk', args: [] });
  check('manual leaves the chord working — only the automatic raise is its own to '
    + 'suppress, and that half already happened compositor-side', el().hidden === false);
  emit({ type: 'shell.command', command: 'osk', args: [] });
  check('and it still closes', el().hidden === true);

  config('off');
  let before = sent.length;
  emit({ type: 'shell.command', command: 'osk', args: [] });
  check('off refuses the chord: nothing is sent for it and the keyboard stays down',
    sent.length === before && el().hidden === true);

  /* A keyboard pinned open by hand under a more permissive setting must not
     survive a reload that turns it off — see applyOskMode's own comment in
     osk.js for why 'off' is the one transition that reaches across a pin. */
  config('auto');
  emit({ type: 'shell.command', command: 'osk', args: [] });
  check('back under auto, the chord opens it again', el().hidden === false);
  before = sent.length;
  config('off');
  check('and turning the setting off closes an already-pinned keyboard immediately',
    el().hidden === true);
  check('by releasing it in the shell alone — nothing is sent for a reload closing it',
    !sent.slice(before).some((m) => m.type === 'osk.key'));

  /* Restored for whatever runs after this block. */
  config('auto');
}

/* Notifications are the compositor's on D-Bus and the shell's on screen, and
 * each one is drawn over the output of the app that sent it. 'test' matches no
 * open window, so it falls back to the active output — the one output there is. */
{
  const strip = () => globalThis.__shell.outputs.get('DP-1').notificationsEl;

  emit({ type: 'shell.command', command: 'notifications.dnd', args: [] });
  emit({ type: 'notification.add', id: 5, app_name: 'test',
    summary: 'quiet', body: '', urgency: 1, timeout: 0, actions: [] });
  check('manual DND suppresses notification popups', strip().children.length === 0);
  check('the manual DND command exposes its current state to the shell',
    globalThis.__shell.notificationDndForTest === true);
  const dndSession = globalThis.__shell.sessionForTest.serialise();
  check('manual DND is written into the shell session',
    dndSession.notification_dnd === true);
  emit({ type: 'notification.history', entries: [{ id: 5, app_name: 'test',
    summary: 'quiet', body: '', urgency: 1, timeout: 0, actions: [], at: 1 }] });
  emit({ type: 'shell.command', command: 'notifications', args: [] });
  const centreRows = globalThis.__shell.notificationCentreEl.children[0]
    ?.children[0]?.children ?? [];
  check('a manually suppressed notification remains in history',
    centreRows.some((el) => el._classes.has('notification-centre-row')
      && el.children[1]?.textContent === 'quiet'));
  emit({ type: 'shell.command', command: 'notifications', args: [] });
  emit({ type: 'shell.command', command: 'notifications.dnd', args: ['off'] });
  check('turning manual DND off does not replay an old popup', strip().children.length === 0);

  /* A restore is refused outright over windows already open — the layout
     part of it, anyway. The DND adoption goes through the same door: it is
     part of the layout being restored, so a refused restore must not flip
     it either way, and must not answer the compositor with a setter of its
     own. Both directions are pinned below: refused while off leaves it off,
     refused while on leaves it on.

     The accepted half needs an empty `views` to get past the refusal, and
     the session-mode cases' own shape — clear the map, restore, put the
     windows back — is the one that keeps the live trees: a restore into an
     empty session rebuilds the workspaces from the file, and this test
     restores a file with no windows in it, so the real windows' records are
     put back over the rebuilt (empty) trees and the trees swapped back in
     after. */
  const openViews = [...globalThis.__shell.views.entries()];
  const openTrees = [...globalThis.__shell.workspaces.entries()];
  const focusedBefore = globalThis.__shell.focusedIdForTest;

  /* Off (the chord above turned it off), so a refused restore must leave it
     off — the toggle the user set is not replaced by a file that never
     landed, on the reload any more than in a running session. */
  const beforeRefused = sent.length;
  globalThis.__shell.sessionForTest.restore(JSON.stringify(dndSession));
  check('a restore refused over open windows does not flip DND on a reload',
    globalThis.__shell.notificationDndForTest === false
    && !sent.slice(beforeRefused).some((m) => m.type === 'config.notifications'));

  /* On, through the one door an accepted restore opens: an empty session. */
  globalThis.__shell.views.clear();
  const beforeRestore = sent.length;
  globalThis.__shell.sessionForTest.restore(JSON.stringify(dndSession));
  check('manual DND survives a shell reload',
    globalThis.__shell.notificationDndForTest === true);
  check('and adopting it at restore sends no setter back',
    !sent.slice(beforeRestore).some((m) => m.type === 'config.notifications'));
  for (const [id, view] of openViews) globalThis.__shell.views.set(id, view);
  for (const [n, tree] of openTrees) globalThis.__shell.workspaces.set(n, tree);
  if (focusedBefore != null) emit({ type: 'view.focused', id: focusedBefore });

  /* And the other direction, now that it is on: a restore refused over open
     windows cannot turn it back off either. */
  const beforeRefusedOn = sent.length;
  globalThis.__shell.sessionForTest.restore(JSON.stringify(dndSession));
  check('a restore refused over open windows does not flip DND either',
    globalThis.__shell.notificationDndForTest === true
    && !sent.slice(beforeRefusedOn).some((m) => m.type === 'config.notifications'));
  emit({ type: 'shell.command', command: 'notifications.dnd', args: ['off'] });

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
     in: `clearProps` takes the inline values off at the end, so a tween that
     faded the whole way and one that never touched opacity end identically.
     What can be stated is that neither tween names either property. */
  {
    const motion = fs.readFileSync(`${shellDir}/motion.js`, 'utf8');
    const tweens = motion
      .slice(motion.indexOf('function animateNotificationIn'),
        motion.indexOf('The screen-share chooser'));
    check('neither notification tween asks for opacity or a transform',
      !/\bopacity\s*:/.test(tweens) && !/\bscale\s*:/.test(tweens)
      && !/\b(x|y)\s*:\s*-?\d/.test(tweens));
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
     the compositor is given and the picture inside it shrink together. */
  check('what collapses is the box', leaving.style.height === 0
    && leaving.style.paddingTop === 0 && leaving.style.borderTopWidth === 0);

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

/* The bar's do-not-disturb switch, and the config key behind it.
 *
 * The chord existed before this; what these cases hold is the part that was
 * missing: a control on the bar that shows the state without being asked, a
 * `config` answer that survives a restart, and a change that is said in words
 * rather than only drawn. The suppression itself is checked above — what is
 * checked here is that both ways into it arrive at the same state, and that
 * neither the history nor the centre is any of a popup's business. */
{
  const out = () => globalThis.__shell.outputs.get('DP-1');
  const toggle = () => out().modules.dnd;
  const strip = () => out().notificationsEl;
  const centreRows = () => globalThis.__shell.notificationCentreEl.children[0]
    ?.children[0]?.children ?? [];

  emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
    disk_free: 0, net_rx: 0, net_tx: 0 });

  check('the bar carries a do-not-disturb toggle', !!toggle());
  check('and draws it as off, named and unpressed',
    toggle().attrs['aria-pressed'] === 'false'
    && toggle().attrs['aria-label'] === 'Do not disturb, off');

  const before = sent.length;
  toggle().click();
  check('clicking the bar toggle turns manual DND on',
    globalThis.__shell.notificationDndForTest === true);
  check('the drawn toggle says it is on',
    toggle().attrs['aria-pressed'] === 'true'
    && toggle().attrs['aria-label'] === 'Do not disturb, on'
    && toggle()._classes.has('active'));

  emit({ type: 'notification.add', id: 91, app_name: 'test',
    summary: 'bar quiet', body: '', urgency: 1, timeout: 0, actions: [] });
  check('a popup raised while the bar toggle is on is suppressed',
    strip().children.length === 0);

  check('the bar toggle writes the runtime config key that config.save persists',
    sent.slice(before).some((m) => m.type === 'config.notifications'
      && m.dnd === true));
  check('and says the state out loud for a reader that is not on the button',
    globalThis.__shell.dndAnnouncerForTest?.textContent === 'Do not disturb on');

  emit({ type: 'notification.history', entries: [{ id: 91, app_name: 'test',
    summary: 'bar quiet', body: '', urgency: 1, timeout: 0, actions: [], at: 1 }] });
  emit({ type: 'shell.command', command: 'notifications', args: [] });
  check('a suppressed notification is still kept in the centre',
    centreRows().some((el) => el._classes.has('notification-centre-row')
      && el.children[1]?.textContent === 'bar quiet'));
  check('and the centre itself is intact', !globalThis.__shell.notificationCentreEl.hidden);
  emit({ type: 'shell.command', command: 'notifications', args: [] });

  /* The compositor's answer: a reload or the next start hands the same key
     back. Adopting it is the state moving, not the shell deciding — so it must
     not be echoed at the compositor as a setter, which on a reload would be a
     message arriving from each page it just sent one to. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    notifications: { dnd: true } });
  check('a config carrying the key turns the toggle on',
    globalThis.__shell.notificationDndForTest === true
    && toggle().attrs['aria-pressed'] === 'true');

  const adopting = sent.length;
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    notifications: { dnd: false } });
  check('a later config turns it off again',
    globalThis.__shell.notificationDndForTest === false
    && toggle().attrs['aria-pressed'] === 'false');
  check('and adopting the compositor\'s own answer sends no setter back',
    !sent.slice(adopting).some((m) => m.type === 'config.notifications'));

  /* Absent is a compositor that does not know the key — an older one, or a
     config file that never set it — and it must leave the session's answer
     alone rather than silently turning the switch off. The session's answer
     here is put there by the restore just below: taking it from a restore
     rather than from the chord is the stricter setup, because a restore is
     exactly what must not clobber a choice it was not asked about. A restore
     over open windows is refused whole (above), so the map is cleared first
     and the live records are put back over the rebuilt, windowless trees. */
  const openViews2 = [...globalThis.__shell.views.entries()];
  const openTrees2 = [...globalThis.__shell.workspaces.entries()];
  const focusedBefore2 = globalThis.__shell.focusedIdForTest;
  globalThis.__shell.views.clear();
  globalThis.__shell.sessionForTest.restore(JSON.stringify({ version: 1,
    notification_dnd: true, workspaces: {} }));
  for (const [id, view] of openViews2) globalThis.__shell.views.set(id, view);
  for (const [n, tree] of openTrees2) globalThis.__shell.workspaces.set(n, tree);
  if (focusedBefore2 != null) emit({ type: 'view.focused', id: focusedBefore2 });
  check('the accepted restore is what put the standing answer there',
    globalThis.__shell.notificationDndForTest === true);
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  check('a config without the key leaves the session\'s choice standing',
    globalThis.__shell.notificationDndForTest === true);
  emit({ type: 'shell.command', command: 'notifications.dnd', args: ['off'] });
  check('and the chord still turns it off', globalThis.__shell.notificationDndForTest === false);
  check('the toggle is drawn off again', toggle().attrs['aria-pressed'] === 'false');

  /* The `bar_items` override builds the toggle as a span and `updateDndToggle`
     gives it `role="button"` and `tabindex="0"`, so a reader announces a button
     and the keyboard can land on it — but a span has no native activation, so
     without a key handler Enter and Space would do nothing while the shipped
     `<button>` toggles. The span must answer the keys the way the button does. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    bar_items: ['dnd', 'clock'] });
  const spanToggle = () => out().modules.dnd;
  check('a bar_items override draws the toggle as a span named a button',
    spanToggle() !== undefined
    && spanToggle().tagName === 'span'
    && spanToggle().attrs.role === 'button'
    && spanToggle().attrs.tabindex === '0');
  const keyOn = (el, key, extra = {}) => {
    let prevented = false;
    (el.listeners.keydown ?? []).forEach((fn) =>
      fn({ key, preventDefault: () => { prevented = true; },
        stopPropagation() {}, ...extra }));
    return prevented;
  };
  keyOn(spanToggle(), 'Enter');
  check('Enter on the override span toggles DND on',
    globalThis.__shell.notificationDndForTest === true);
  keyOn(spanToggle(), ' ');
  check('and Space on it toggles DND back off',
    globalThis.__shell.notificationDndForTest === false);
  keyOn(spanToggle(), 'x');
  check('an unrelated key on the override span does nothing',
    globalThis.__shell.notificationDndForTest === false);
  keyOn(spanToggle(), 'Enter', { repeat: true });
  check('and a held Enter (auto-repeat) does not toggle again',
    globalThis.__shell.notificationDndForTest === false);

  /* An element wired as the toggle can be standing for another module by
     the next click: the override keeps its elements by position, so moving
     `dnd` off this one and putting `net` (or `clock`) on it reuses the same
     node — and `wireDndToggle`'s bound-once guard means the toggle handler
     is still on it. Without the module gate, every click on the reused
     element would toggle DND beside opening the network picker. */
  const reused = spanToggle();
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    bar_items: ['net', 'clock'] });
  check('the reused element now stands for the network module',
    out().modules.net === reused && reused._module === 'net');
  const beforeReuse = sent.length;
  reused.click();
  check('clicking the reused element does not toggle DND',
    globalThis.__shell.notificationDndForTest === false);
  check('and it still opens the picker it now stands for',
    globalThis.__shell.networkEl.hidden === false
    && sent.slice(beforeReuse).some((m) => m.type === 'network.scan'));
  keyOn(reused, 'Enter');
  check('and Enter on the reused element does not toggle DND either',
    globalThis.__shell.notificationDndForTest === false);
  emit({ type: 'shell.command', command: 'network', args: [] });

  /* Back to the shipped markup: its toggle is a real `<button>`, whose
     activation the engine supplies, so it must not also carry a keydown
     toggle — the keydown would toggle on the press and the engine's click
     on the release, landing back where it started. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  check('the shipped toggle carries no keydown toggle of its own',
    (toggle().listeners.keydown ?? []).length === 0);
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

  /* The extension hooks still run for every message, including the ones that
     only raise a count: the filter decides membership, and the render hook
     decorates the card it is handed. */
  const reg = sh.registerNotification;
  const select = sh.applyNotificationExtension;
  if (typeof reg === 'function' && typeof select === 'function') {
    const seen = [];
    reg('notifgroup-test', {
      filter: (n) => n.body !== 'filtered',
      render: ({ notification, el }) => {
        seen.push(notification.body);
        el.classList.add('notif-group-probe');
      },
    });
    select('notifgroup-test');
    notify(220, 'probe', 'Grouped', 'g1');
    notify(221, 'probe', 'Grouped', 'g2');
    check('the render hook is handed every message in a group',
      seen.includes('g1') && seen.includes('g2'));
    check('and its decoration survives the repeat joining the card',
      cards()[0]?._classes.has('notif-group-probe'));
    notify(222, 'probe', 'Grouped', 'filtered');
    check('a filtered repeat does not raise the count',
      countOf(cards()[0])?.textContent === '2' && !seen.includes('filtered'));
    select(null);
    emit({ type: 'notification.close', id: 220 });
    emit({ type: 'notification.close', id: 221 });
  }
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
  emit({ type: 'shell.command', command: 'layout.overview', args: [] });
  check('overview hides pinned and scratchpad windows',
    pinned.el.hidden && scratch.el.hidden && pinned.overview === null);
  emit({ type: 'shell.command', command: 'layout.overview', args: [] });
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

if (mode === 'tiling') {
  emit({ type: 'shell.command', command: 'layout.tabbed', args: [] });
  const shownNow = new Set();
  for (const [id, v] of globalThis.__shell.views) if (!v.el.hidden) shownNow.add(id);
  check('tabbed shows exactly one window', shownNow.size === 1);
  check('the visible one is the focused one', shownNow.has(4));

  emit({ type: 'shell.command', command: 'layout.stacked', args: [] });
  emit({ type: 'shell.command', command: 'layout.toggle', args: [] });
  check('survives tabbed -> stacked -> split', process.exitCode !== 1);

  emit({ type: 'view.focused', id: 2 });
  emit({ type: 'shell.command', command: 'layout.tabbed', args: [] });
  const after = sent.filter((m) => m.type === 'view.layout' && m.id === 2);
  check('focused window stays laid out while tabbed', after.length > 0);

  /* Dynamic arrangements. Structure only: the stub returns one fixed rect for
   * every element, so a measured width would say nothing. What is checked is
   * the shape of the tree the mode built, and that every window survived it —
   * an arrangement that loses a window is the failure that matters. */
  emit({ type: 'shell.command', command: 'layout.toggle', args: [] });
  const root = () => globalThis.__shell.workspaces.get(1);
  const ids = () => globalThis.__shell.dynamicOrderForTest(root());
  const opened = ids().length;

  emit({ type: 'shell.command', command: 'layout.mode', args: ['master-stack'] });
  check('master-stack puts one window beside the rest',
    root().children.length === 2
    && root().children[0].type === 'leaf'
    && root().children[1].type === 'split');
  check('the stack runs down the side',
    root().dir === 'horizontal' && root().children[1].dir === 'vertical');
  check('and no window was lost', ids().length === opened);

  emit({ type: 'shell.command', command: 'layout.mode', args: ['spiral'] });
  {
    /* Each window takes half of what is left, turning ninety degrees each
       time — so directions must alternate all the way down the nest. */
    let node = root();
    let alternated = true;
    let depth = 0;
    while (node && node.type === 'split' && node.children.length === 2) {
      const inner = node.children[1];
      if (inner && inner.type === 'split') {
        if (inner.dir === node.dir) alternated = false;
        depth++;
      }
      node = inner;
    }
    check('spiral alternates direction at every level', alternated && depth > 0);
    check('spiral keeps every window', ids().length === opened);
  }

  emit({ type: 'shell.command', command: 'layout.mode', args: ['bsp'] });
  check('bsp cuts a wide screen across first', root().dir === 'horizontal');
  check('bsp keeps every window', ids().length === opened);

  {
    /* And the other way up, which is the whole of what separates bsp from the
       spiral: it answers the region in front of it rather than following a
       fixed turn.
     *
     * This is the test the layout did not have, and its absence is why the
     * bug it now covers survived. workspaceAspect() read `output.width` and
     * `output.height`, which no output record has: syncOutputs stores them
     * under `output.rect`. Both comparisons were `undefined > 0`, so every cut
     * bsp ever made came from the 16:9 guess meant as the fallback for a
     * workspace that is not on screen. On a 16:9 monitor that is invisible —
     * bspPick compares w against h and nothing else, so the guess and the
     * truth agree at every level — and the existing check above passes either
     * way. Turning the screen on its end is what tells them apart. */
    const area = globalThis.__shell.outputs
      .get(globalThis.__shell.activeOutput).windowsEl;
    const landscape = area.__rect;
    area.__rect = { left: 0, top: 0, width: 1080, height: 1920 };
    emit({ type: 'shell.command', command: 'layout.mode', args: ['manual'] });
    emit({ type: 'shell.command', command: 'layout.mode', args: ['bsp'] });
    check('and cuts a tall screen down it instead',
      root().dir === 'vertical');
    check('the aspect it reads is the tiling area, not the whole output',
      /windowsAreaOf/.test(src));
    area.__rect = landscape;
    emit({ type: 'shell.command', command: 'layout.mode', args: ['manual'] });
    emit({ type: 'shell.command', command: 'layout.mode', args: ['bsp'] });
    check('and follows the screen back when it is turned upright',
      root().dir === 'horizontal');
  }

  {
    /* The grid. Every window the same size, in rows — so what is checked is
       that the rows are the ones a person would draw, that they hold every
       window, and that the count follows the screen rather than being fixed.
       The row count is a pure function of (count, w, h) and is checked
       directly: the shapes worth knowing about are on a 32:9 and on a monitor
       stood on its end, and the stub has one rect for everything. */
    const { rows, counts, build } = globalThis.__shell.gridForTest;
    const [WIDE, TALL] = [[16, 9], [9, 16]];

    check('four windows on 16:9 are two rows of two',
      rows(4, ...WIDE) === 2 && counts(4, 2).join() === '2,2');
    check('nine are three rows of three',
      rows(9, ...WIDE) === 3 && counts(9, 3).join() === '3,3,3');
    check('six are two rows of three',
      rows(6, ...WIDE) === 2 && counts(6, 2).join() === '3,3');
    check('two sit side by side rather than one above the other',
      rows(2, ...WIDE) === 1);
    check('one window is one row', rows(1, ...WIDE) === 1);

    check('an ultrawide gets fewer rows than 16:9 for the same windows',
      rows(4, 32, 9) < rows(4, ...WIDE));
    check('and a screen on its end gets more',
      rows(4, ...TALL) > rows(4, ...WIDE));

    /* An odd count cannot fill a lattice, and the choice is between a wider
       cell in the last row and a hole in the grid. A hole is screen nobody can
       use, so the remainder goes to the earlier rows and every row stays
       full. */
    check('a remainder is spread over the earlier rows, not piled in the last',
      counts(5, 2).join() === '3,2' && counts(7, 3).join() === '3,2,2');
    /* One label for the sweep rather than twenty: what is being checked is
       that no count has a shape that loses a window or asks for an empty
       row, and the interesting part is which n fails, if any. */
    let ragged = 0;
    for (let n = 1; n <= 32; n++) {
      const shape = counts(n, rows(n, ...WIDE));
      if (shape.reduce((a, b) => a + b, 0) !== n || shape.some((c) => c < 1)) {
        ragged = n;
        break;
      }
    }
    check('every count from one to thirty-two fills every row it asks for',
      ragged === 0);

    /* A row of one is that window, not a container around it: both render the
       same, and the extra level is one focus_parent walks and the session
       writes down for no reason. */
    const three = build([1, 2, 3], ...WIDE);
    check('a row holding one window is that window',
      three.children.length === 2
      && three.children[0].type === 'split'
      && three.children[1].type === 'leaf');
    check('rows stack down the screen and windows run across them',
      three.dir === 'vertical' && three.children[0].dir === 'horizontal');
    check('a single row is the root itself rather than a row inside it',
      build([1, 2], ...WIDE).dir === 'horizontal'
      && build([1, 2], ...WIDE).children.every((c) => c.type === 'leaf'));
    check('no windows is no children', build([], ...WIDE).children.length === 0);

    /* And through the shell, on the tree the mode actually builds. */
    emit({ type: 'shell.command', command: 'layout.mode', args: ['grid'] });
    check('grid keeps every window', ids().length === opened);
    check('grid is reachable by name from layout.mode',
      globalThis.__shell.tilingMode === 'grid');
    check('and by cycling, like every other arrangement',
      globalThis.__shell.TILING_MODES.includes('grid'));
    check('every cell is the same weight, so none is favoured',
      root().children.every((c) => c.weight === 1
        && (c.type === 'leaf' || c.children.every((g) => g.weight === 1))));
    emit({ type: 'shell.command', command: 'layout.mode', args: ['bsp'] });
  }

  {
    /* Rebuilding is what resets resize weights, so an arrangement that is
       already the shape it should be must be left alone — otherwise every
       relayout during a divider drag throws away the weight the drag is
       setting. The old cache did this by remembering the window list; the
       shape comparison that replaced it has to keep the property. */
    const [first] = root().children;
    first.weight = 2.5;
    /* Anything that runs a relayout. Focusing a window that already has focus
       still rebuilds the tree, which is the path being checked. */
    emit({ type: 'view.focused', id: ids()[0] });
    check('an arrangement that has not changed keeps its resize weights',
      root().children[0].weight === 2.5);

    /* But a change in the window set still rebuilds, weights and all — which
       is what every dynamic tiler does and what makes the mode dynamic. */
    emit({ type: 'view.added', id: 91, title: 'weighty', app_id: 'weighty',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      width: 800, height: 600 });
    check('and a window opening does rebuild it',
      root().children[0].weight === 1);
    emit({ type: 'view.removed', id: 91 });
  }

  {
    /* The arrangement cache: a relayout that changed nothing — a focus
       bounce here, every gesture frame in the field — must not rebuild the
       tree. Rebuilding is the O(N²) nest, the shape strings and the live
       aspect measure; the cache serves the last build keyed on window
       order, mode and aspect, and the shape comparison in arrangeWorkspace
       still decides adoption, so a weight set by a divider drag survives
       and an external mutation is still re-adopted from cache. */
    const share = globalThis.__shell;
    const cached = share.adaptiveForTest;
    const home = root();
    check('the arrangement cache is wired up', typeof cached === 'function');

    const area = share.outputs
      .get(share.activeOutput).windowsEl;
    let measures = 0;
    const origRect = area.getBoundingClientRect.bind(area);
    area.getBoundingClientRect = () => { measures++; return origRect(); };

    const orderNow = share.dynamicOrderForTest(home);
    const before = cached(1, orderNow, home).wanted;
    /* Prime the aspect memo through the relayout the priming call just ran:
       the second call below is the gesture frame being modelled, and it must
       be the one that spends no measure. Counting only its own reads keeps
       the check honest about the frame it names. */
    emit({ type: 'view.focused', id: orderNow[0] });
    measures = 0;
    const again = cached(1, orderNow, home).wanted;
    /* The second call still reads the area's live size to key on — the memo
       is keyed on the numbers, so it cannot know they are unchanged without
       reading them — but it must not rebuild: the same object comes back. */
    const servedFromCache = before === again && measures <= 1;

    const reordered = [...orderNow].reverse();
    const rebuilt = cached(1, reordered, home).wanted;
    const orderMatters = rebuilt !== before;

    /* Back through the original order: the one-entry cache rebuilt for the
       reversal, so this is a fresh build of the same shape, not a hit. */
    const restored = cached(1, orderNow, home).wanted;
    const orderRestored = restored !== rebuilt
      && share.shapeOfForTest(
        { type: 'split', dir: restored.dir, children: restored.children })
        === share.shapeOfForTest(
          { type: 'split', dir: before.dir, children: before.children });

    area.getBoundingClientRect = origRect;
    check('an unchanged relayout serves the cached arrangement without rebuilding',
      servedFromCache && orderMatters && orderRestored);
  }

  /* Back to manual, and the tree is left alone again. */
  emit({ type: 'shell.command', command: 'layout.mode', args: ['manual'] });
  const manualShape = JSON.stringify(root());
  emit({ type: 'shell.command', command: 'layout.toggle', args: [] });
  emit({ type: 'shell.command', command: 'layout.toggle', args: [] });
  check('manual is not rearranged behind your back',
    JSON.stringify(root()) === manualShape);

  /* No argument cycles, so one key can walk the modes. */
  emit({ type: 'shell.command', command: 'layout.mode', args: [] });
  check('layout.mode with no argument moves on',
    globalThis.__shell.tilingMode !== 'manual');
  emit({ type: 'shell.command', command: 'layout.mode', args: ['manual'] });

  /* An unknown name must not leave the shell in a mode that does not exist. */
  emit({ type: 'shell.command', command: 'layout.mode', args: ['fibonacci'] });
  check('an unknown mode name is not adopted',
    globalThis.__shell.TILING_MODES.includes(globalThis.__shell.tilingMode));
  emit({ type: 'shell.command', command: 'layout.mode', args: ['manual'] });

  /* A window opening in a dynamic mode rearranges rather than landing beside
     the focused one — that is the whole difference from manual. */
  emit({ type: 'shell.command', command: 'layout.mode', args: ['master-stack'] });
  emit({ type: 'view.added', id: 90, title: 'extra', app_id: 'test',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  check('a new window joins the arrangement',
    globalThis.__shell.dynamicOrderForTest(root()).includes(90));
  check('and master-stack still has exactly two branches',
    root().children.length === 2);

  emit({ type: 'view.removed', id: 90 });
  check('closing it rearranges back', ids().length === opened);
  emit({ type: 'shell.command', command: 'layout.mode', args: ['manual'] });

  {
    /* The generated trees, pinned.
     *
     * A dynamic arrangement is one rule — this workspace's windows, in tree
     * order, in; a tree out — and the four modes differ only in what the rule
     * is. Everything else in the shell reads the result as an ordinary tree,
     * so the shape is the contract: a change to it that nobody asked for
     * changes every layout above as well, silently. The stub hands every
     * element the same rect, so the shape is also the only thing here that
     * can be stated exactly.
     *
     * A workspace of its own, so the fixture is exactly the windows named
     * below and nothing earlier in this file can move it. The four are opened
     * in order and then removed again, and the desk is put back on workspace
     * 1 before the block ends. */
    emit({ type: 'shell.command', command: 'workspace.switch', args: ['8'] });
    const home = () => globalThis.__shell.workspaces.get(8);
    const shape = () => globalThis.__shell.shapeOfForTest(home());
    const order = () => globalThis.__shell.dynamicOrderForTest(home()).join(',');
    const arrange = (name) => emit({ type: 'shell.command', command: 'layout.mode',
      args: [name] });
    const open = (id) => emit({ type: 'view.added', id, title: `w${id}`,
      app_id: 'dynamic', output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, width: 800, height: 600 });
    const focusOn = (id) => emit({ type: 'view.focused', id });
    const move = (direction) =>
      emit({ type: 'shell.command', command: 'window.move', args: [direction] });

    for (const id of [210, 211, 212, 213]) { open(id); focusOn(id); }
    check('the fixture is the four windows it opened, in that order',
      order() === '210,211,212,213');

    /* What each mode makes of them. */
    arrange('master-stack');
    check('master-stack gives the first window one side and stacks the rest',
      shape() === '(horizontal/split:210 (vertical/split:211 212 213))');
    arrange('spiral');
    check('spiral halves what is left, turning ninety degrees each time',
      shape() === '(horizontal/split:210 (vertical/split:211 (horizontal/split:212 213)))');
    arrange('bsp');
    check('bsp makes the same nest, cutting the region in front of it',
      shape() === '(horizontal/split:210 (vertical/split:211 (horizontal/split:212 213)))');
    arrange('grid');
    check('grid lays four out as two rows of two',
      shape() === '(vertical/split:(horizontal/split:210 211) (horizontal/split:212 213))');

    {
      /* Moving a window through a generated arrangement.
       *
       * A dynamic mode rebuilds the tree from window order on the way into
       * every relayout, so a move that splices the tree it was handed is
       * undone by that rebuild: the leaf is re-parented into the same order
       * slot, and every press after the first is a no-op. What a move has to
       * change is the order itself, one place per press, because the order is
       * the whole input the arrangement is built from.
       *
       * The last window of the stack is the case the docs promise: master is
       * order[0], so three presses of Mod4+Shift+h promote it and one press of
       * Mod4+Shift+l gives the pane back. */
      arrange('master-stack');
      focusOn(213);
      move('left');
      check('a move inside an arrangement steps the window one place through the order',
        order() === '210,211,213,212');
      move('left');
      move('left');
      check('and three presses carry the last of the stack to the master pane',
        order() === '213,210,211,212'
        && shape() === '(horizontal/split:213 (vertical/split:210 211 212))');
      move('right');
      check('one press back demotes the master again',
        order() === '210,213,211,212'
        && shape() === '(horizontal/split:210 (vertical/split:213 211 212))');
      move('right');
      move('right');
      check('and walking it to the end restores the pinned tree',
        order() === '210,211,212,213'
        && shape() === '(horizontal/split:210 (vertical/split:211 212 213))');
    }

    {
      /* A window that sits first inside its own frame, which is where a
         structural move has nowhere to go: in the spiral 211 is the first
         child of the nest, so splicing the tree can only re-insert it at the
         same index. Its order position is what has to change. */
      arrange('spiral');
      focusOn(211);
      move('left');
      check('the first window of a spiral frame is not stuck',
        order() === '211,210,212,213'
        && shape() === '(horizontal/split:211 (vertical/split:210 (horizontal/split:212 213)))');
      move('right');
      check('and moving it back rebuilds the arrangement it came from',
        order() === '210,211,212,213'
        && shape() === '(horizontal/split:210 (vertical/split:211 (horizontal/split:212 213)))');

      /* And the walk through the nest, which is the same one place per press
         as the other modes: the arrangement changes shape under each press,
         and the window still lands on the next order position. */
      focusOn(213);
      for (let step = 0; step < 3; step++) move('left');
      check('three presses carry the last window through the spiral to the front',
        order() === '213,210,211,212'
        && shape() === '(horizontal/split:213 (vertical/split:210 (horizontal/split:211 212)))');
      for (let step = 0; step < 3; step++) move('right');
      check('and walking it back restores the spiral',
        order() === '210,211,212,213'
        && shape() === '(horizontal/split:210 (vertical/split:211 (horizontal/split:212 213)))');
    }

    {
      /* bsp and grid take the same walk through the same order — one place
         per press, wherever the window happens to sit in the nest or the
         row. */
      arrange('bsp');
      focusOn(212);
      move('left');
      check('a move walks the bsp nest one place',
        order() === '210,212,211,213');
      move('left');
      check('and repeated moves keep walking it to the front',
        order() === '212,210,211,213'
        && shape() === '(horizontal/split:212 (vertical/split:210 (horizontal/split:211 213)))');
      move('right');
      move('right');
      check('and the nest is back as it was pinned',
        order() === '210,211,212,213'
        && shape() === '(horizontal/split:210 (vertical/split:211 (horizontal/split:212 213)))');

      arrange('grid');
      focusOn(213);
      move('left');
      check('a move in the grid walks it one place through reading order',
        order() === '210,211,213,212'
        && shape() === '(vertical/split:(horizontal/split:210 211) (horizontal/split:213 212))');
      move('left');
      check('across a row boundary too',
        order() === '210,213,211,212'
        && shape() === '(vertical/split:(horizontal/split:210 213) (horizontal/split:211 212))');
      move('right');
      move('right');
      check('and walking it back restores the pinned grid',
        order() === '210,211,212,213'
        && shape() === '(vertical/split:(horizontal/split:210 211) (horizontal/split:212 213))');

      /* The other grid shape the desk can be in: a screen wide enough to hold
         all four in one row. Same order, same walk — the move does not care
         what the arrangement does with the order. */
      const area = globalThis.__shell.outputs
        .get(globalThis.__shell.activeOutput).windowsEl;
      const measured = area.__rect;
      area.__rect = { left: 0, top: 0, width: 3440, height: 1080 };
      arrange('manual');
      arrange('grid');
      check('four windows on a 32:9 screen are one row',
        shape() === '(horizontal/split:210 211 212 213)');
      focusOn(213);
      for (let step = 0; step < 3; step++) move('left');
      check('and the same three presses carry it to the front of that row',
        order() === '213,210,211,212'
        && shape() === '(horizontal/split:213 210 211 212)');
      for (let step = 0; step < 3; step++) move('right');
      area.__rect = measured;
    }

    {
      /* The front of the order is the edge of the arrangement, so a move past
         it changes nothing here — and with one output there is nowhere to
         carry the window, which is the same answer a manual tree gives at its
         own edge. */
      arrange('master-stack');
      focusOn(210);
      move('left');
      check('a move past the front of the arrangement leaves it alone',
        order() === '210,211,212,213'
        && shape() === '(horizontal/split:210 (vertical/split:211 212 213))');
    }

    {
      /* Moving a whole container inside a generated arrangement.
       *
       * focus_parent selects a frame the arrangement built — the stack in
       * master-stack, a row in the grid — and window.move then moves that
       * frame, not the focused leaf. Splicing the generated tree cannot say
       * that to the next relayout: arrangeAll rebuilds the tree from window
       * order, so the splice is re-parented back into its order slot (the
       * press does nothing) or, where the splice also changed the order,
       * re-read as a plain reorder of the neighbouring frames. The
       * container trades places with the sibling next to it in the order
       * instead, whole subtrees at a time — the stack crosses the master,
       * the lower row crosses the one above it — which is the container
       * version of the one-place leaf move above.
       *
       * The rebuild replaces every generated frame, the selected one
       * included, so a container move spends the selection: the leaf walks
       * that restore the pinned order below would fall through to carrying
       * the focused window off the workspace if it still pointed at a frame
       * that no longer exists. */
      arrange('master-stack');
      focusOn(213);
      emit({ type: 'shell.command', command: 'window.focus_parent' });
      move('up');
      check('moving the selected stack up trades it with the master in the order',
        order() === '211,212,213,210'
        && shape() === '(horizontal/split:211 (vertical/split:212 213 210))');
      focusOn(210);
      for (let step = 0; step < 3; step++) move('left');
      check('and walking the master back restores the pinned stack',
        order() === '210,211,212,213');

      arrange('grid');
      focusOn(212);
      emit({ type: 'shell.command', command: 'window.focus_parent' });
      move('up');
      check('moving a selected grid row up trades it with the row above',
        order() === '212,213,210,211'
        && shape() === '(vertical/split:(horizontal/split:212 213) (horizontal/split:210 211))');
      focusOn(210);
      move('left');
      move('left');
      focusOn(211);
      move('left');
      move('left');
      check('and walking both rows back restores the pinned grid',
        order() === '210,211,212,213');
    }

    {
      /* A window opening joins the arrangement beside the focused one — where
         insertLeaf put it — and the arrangement is rebuilt around the order
         that produced. Closing it has to put the arrangement back exactly:
         this is the pair of events a dynamic mode exists for, and a rebuild
         that leaves a stray split behind is the failure worth catching. */
      arrange('master-stack');
      focusOn(213);
      open(214);
      check('a window opened beside the last of the stack joins the stack',
        shape() === '(horizontal/split:210 (vertical/split:211 212 213 214))');
      emit({ type: 'view.removed', id: 214 });
      check('and closing it takes it back out again',
        shape() === '(horizontal/split:210 (vertical/split:211 212 213))');
      focusOn(211);
      open(215);
      check('a window opened mid-stack lands in the middle of it',
        shape() === '(horizontal/split:210 (vertical/split:211 215 212 213))');
      emit({ type: 'view.removed', id: 215 });
      check('and closing that one restores the stack around the gap',
        shape() === '(horizontal/split:210 (vertical/split:211 212 213))');
      check('with every window still the one it was', order() === '210,211,212,213');
    }

    {
      /* The spiral again. Five windows flip the root: the cut alternates on
         the count, and a window joining makes it odd. That is the one part of
         this shape that is not just the four-window tree with a leaf on the
         end, which is why it is pinned separately. */
      arrange('spiral');
      focusOn(213);
      open(214);
      check('a fifth window turns the spiral root back across',
        shape() === '(vertical/split:210 (horizontal/split:211 (vertical/split:212 (horizontal/split:213 214))))');
      emit({ type: 'view.removed', id: 214 });
      check('and closing it turns it back the way it was',
        shape() === '(horizontal/split:210 (vertical/split:211 (horizontal/split:212 213)))');
      focusOn(211);
      open(215);
      check('a window opened in the middle of the spiral is nested there',
        shape() === '(vertical/split:210 (horizontal/split:211 (vertical/split:215 (horizontal/split:212 213))))');
      emit({ type: 'view.removed', id: 215 });
      check('and closing it restores the nest around the gap',
        shape() === '(horizontal/split:210 (vertical/split:211 (horizontal/split:212 213)))');
      check('with every window still the one it was', order() === '210,211,212,213');
    }

    {
      /* bsp is the same nest with the other choice of cut. On this 16:9 area
         both answer the same at every level, so the four-window trees above
         are identical — the difference the modes are named for only shows on
         a screen that is not 16:9, which is the case already covered above.
         What is pinned here is that an arrival still goes to the end of the
         nest and a departure still leaves every other window where it was. */
      arrange('bsp');
      focusOn(213);
      open(214);
      check('a window joining bsp extends the nest rather than the root',
        shape() === '(horizontal/split:210 (vertical/split:211 (horizontal/split:212 (vertical/split:213 214))))');
      emit({ type: 'view.removed', id: 214 });
      check('and closing it restores the nest',
        shape() === '(horizontal/split:210 (vertical/split:211 (horizontal/split:212 213)))');
      focusOn(211);
      open(215);
      check('a window opened mid-nest is nested beside the one in focus',
        shape() === '(horizontal/split:210 (vertical/split:211 (horizontal/split:215 (vertical/split:212 213))))');
      emit({ type: 'view.removed', id: 215 });
      check('and closing it restores the nest around the gap',
        shape() === '(horizontal/split:210 (vertical/split:211 (horizontal/split:212 213)))');
      check('with every window still the one it was', order() === '210,211,212,213');
    }

    {
      /* The grid, where an arrival changes the row counts rather than
         extending anything: five on this screen are two rows of three and
         two, and the remainder goes to the earlier row. */
      arrange('grid');
      focusOn(213);
      open(214);
      check('a fifth window makes the grid three and two',
        shape() === '(vertical/split:(horizontal/split:210 211 212) (horizontal/split:213 214))');
      emit({ type: 'view.removed', id: 214 });
      check('and closing it goes back to two rows of two',
        shape() === '(vertical/split:(horizontal/split:210 211) (horizontal/split:212 213))');
      focusOn(211);
      open(215);
      check('a window opened mid-grid fills the row it was opened in',
        shape() === '(vertical/split:(horizontal/split:210 211 215) (horizontal/split:212 213))');
      emit({ type: 'view.removed', id: 215 });
      check('and closing it leaves no hole behind',
        shape() === '(vertical/split:(horizontal/split:210 211) (horizontal/split:212 213))');
      check('with every window still the one it was', order() === '210,211,212,213');
    }

    {
      /* Who is master, and what focus has to do with it.
       *
       * The master is the first window in tree order — the one that has been
       * there longest, unless something moved. Focus is not part of that
       * rule: clicking a window in the stack does not hand it the big pane,
       * which would rearrange the desktop under every click. What focus
       * decides is where the *next* window lands, because insertLeaf puts it
       * beside the focused one and the arrangement is built from the order
       * that produces. */
      arrange('master-stack');
      focusOn(211);
      open(216);
      check('a window opened from the stack lands beside it, not in the master pane',
        shape() === '(horizontal/split:210 (vertical/split:211 216 212 213))');
      check('and the master is still the window that was there longest',
        globalThis.__shell.dynamicOrderForTest(home())[0] === 210);
      emit({ type: 'view.removed', id: 216 });
      focusOn(210);
      open(216);
      check('opening one from the master puts it first in the stack',
        shape() === '(horizontal/split:210 (vertical/split:216 211 212 213))');
      emit({ type: 'view.removed', id: 216 });
      check('and the arrangement closes back up over it',
        shape() === '(horizontal/split:210 (vertical/split:211 212 213))');
    }

    {
      /* Promoting the focused window to master.
       *
       * There is no promote command: master is order[0], so moving a window
       * to the front of the order leads the next arrangement. The move is
       * made from inside the arrangement itself — a move in a dynamic mode
       * permutes the order the arrangement is built from — and repeated
       * presses walk the window through the stack until it holds the pane. */
      arrange('master-stack');
      focusOn(213);
      for (let step = 0; step < 3; step++) move('left');
      check('moving the focused window left carries it to the front of the order',
        order() === '213,210,211,212');
      check('and the arrangement hands it the master pane',
        shape() === '(horizontal/split:213 (vertical/split:210 211 212))');

      /* And the master leaving, which is the other way the pane changes
         hands: the next window in order takes it, with no gap left where the
         master was. */
      focusOn(213);
      emit({ type: 'view.removed', id: 213 });
      check('closing the master gives the pane to the next window in order',
        shape() === '(horizontal/split:210 (vertical/split:211 212))');
      focusOn(212);
      open(217);
      check('and the arrangement closes back up over the loss',
        shape() === '(horizontal/split:210 (vertical/split:211 212 217))');
    }

    {
      /* Switching arrangement rearranges the same windows.
       *
       * Every mode reads its order off the tree the previous one built, so a
       * switch that loses a window loses it for good — the compositor is
       * still drawing it, and nothing will ever put it back in the tree. The
       * order has to survive too, or the window that was master becomes a
       * different window by nobody's choice. */
      const beforeSwitch = order();
      const elements = beforeSwitch.split(',')
        .map((id) => globalThis.__shell.views.get(Number(id))?.el);
      const rounds = [];
      for (const name of ['spiral', 'bsp', 'grid', 'master-stack']) {
        arrange(name);
        rounds.push(order());
      }
      check('every arrangement is built from the same windows, in the same order',
        rounds.every((round) => round === beforeSwitch)
        && beforeSwitch === '210,211,212,217');
      check('and no window left the desk along the way',
        order().split(',').every((id) => globalThis.__shell.views.has(Number(id))));
      check('each window is still drawn in the element it was drawn in',
        beforeSwitch.split(',').every((id, at) =>
          globalThis.__shell.views.get(Number(id))?.el === elements[at]));
      check('with the last one back where it was pinned',
        shape() === '(horizontal/split:210 (vertical/split:211 212 217))');
    }

    {
      /* A tabbed or stacked root whose children already match the wanted
       * arrangement is not an applied arrangement: `shapeOf` used to compare
       * only dir/children, so `arrangeWorkspace` skipped the adopt that
       * clears `layout` to 'split', leaving the root tabbed in a dynamic mode
       * forever. Mutating the live root's `layout` here is the same direct
       * tree edit the later blocks in this file use (they assign
       * `home.children`/`home.dir`). The setup needs the root's current
       * shape to equal the arrangement `arrange('master-stack')` wants, so
       * that without the fix the adopt is skipped; assert that precondition
       * against the pre-fix shape (dir/children only) rather than assuming
       * it. At this point the desk is master-stack
       * (horizontal/split:210 (vertical/split:211 212 217)). */
      const rootBefore = home();
      const dirChildrenOnly = (node) => node.type === 'leaf'
        ? String(node.id)
        : `(${node.dir}:${node.children.map(dirChildrenOnly).join(' ')})`;
      const preFixShape = dirChildrenOnly(rootBefore);
      check('the tabbed-root fixture starts with the wrong layout on the right tree',
        rootBefore.layout === 'split'
        && preFixShape === '(horizontal:210 (vertical:211 212 217))');
      rootBefore.layout = 'tabbed';
      check('shapeOf now distinguishes a tabbed root from the applied arrangement',
        shape() === '(horizontal/tabbed:210 (vertical/split:211 212 217))');
      /* `layout.mode master-stack` here would be a no-op — it is already the
       * mode, and the handler only relayouts on a change — so go via spiral
       * and back, which runs `arrangeWorkspace` on the way into each. */
      arrange('spiral');
      arrange('master-stack');
      check('arranging a tabbed root with matching children clears it to split',
        home().layout === 'split'
        && shape() === '(horizontal/split:210 (vertical/split:211 212 217))');
      check('and keeps every window, in the same order',
        order() === '210,211,212,217');
    }

    /* Back to the desk these cases borrowed. */
    for (const id of [210, 211, 212, 217]) emit({ type: 'view.removed', id });
    arrange('manual');
    emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
    emit({ type: 'view.focused', id: 4 });
    check('the desk is back on its own workspace, four windows and all',
      ids().join(',') === '1,2,3,4');
  }

  {
    /* Dragging the gap between two windows, with something between them in
       the tree that is not on screen.
     *
       An unclaimed session slot is a leaf with no window, so it renders
       nothing — and the divider used to be told which gap it was by counting
       the elements that did render. Against `children` that number names a
       different pair: with a slot first, the gap between the two windows
       carried index 0, and dragging it resized the slot. */
    const home = root();
    const shape = JSON.stringify(home);
    const [firstWindow, secondWindow] = ids();
    home.children = [
      { type: 'leaf', id: -500, app: 'ghost', weight: 1 },
      { type: 'leaf', id: firstWindow, weight: 1 },
      { type: 'leaf', id: secondWindow, weight: 1 },
    ];
    home.dir = 'horizontal';
    emit({ type: 'view.focused', id: firstWindow });

    const area = globalThis.__shell.outputs
      .get(globalThis.__shell.activeOutput).windowsEl;
    const divider = area.querySelector('.divider');
    check('a gap between the two windows is drawn', divider !== null);
    if (divider) {
      const [ghost, left, right] = home.children;
      for (const fn of divider.listeners.mousedown ?? []) {
        fn({
          preventDefault() {}, stopPropagation() {},
          currentTarget: divider, clientX: 100, clientY: 100,
        });
      }
      for (const fn of windowListeners.mousemove ?? []) {
        fn({ clientX: 160, clientY: 100 });
      }
      for (const fn of windowListeners.mouseup ?? []) fn({});

      check('dragging it resizes the two windows it sits between',
        left.weight !== 1 && right.weight !== 1);
      check('and leaves the slot nobody can see alone', ghost.weight === 1);
    }

    Object.assign(home, JSON.parse(shape));
    emit({ type: 'view.focused', id: firstWindow });
  }

  {
    /* Mod4 + right drag, from an edge other than the one the layout used to
       assume. The compositor names the corner the press landed nearest; which
       sibling gives up the space follows from it, so that in every case the
       edge under the hand is the one that moves.
     *
       Before this, every drag pulled the bottom right corner: taking hold of
       a window on its left and pulling left made it *smaller*, because the
       only edge that ever moved was the far one. */
    const home = root();
    const shape = JSON.stringify(home);
    const [firstWindow, secondWindow] = ids();
    home.children = [
      { type: 'leaf', id: firstWindow, weight: 1 },
      { type: 'leaf', id: secondWindow, weight: 1 },
    ];
    home.dir = 'horizontal';
    emit({ type: 'view.focused', id: firstWindow });

    const weights = () => home.children.map((child) => child.weight);

    /* The right-hand window, dragged by its left edge: it grows, and the one
       it takes the space from is the neighbour that edge faces. */
    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: [String(secondWindow), '-100', '0', 'top-left'] });
    let [left, right] = weights();
    check('dragging a left edge left grows that window', right > 1);
    check('and the neighbour it faces gives up the space', left < 1);

    Object.assign(home, JSON.parse(shape));
    home.children = [
      { type: 'leaf', id: firstWindow, weight: 1 },
      { type: 'leaf', id: secondWindow, weight: 1 },
    ];
    home.dir = 'horizontal';

    /* The same window by its right edge, which is where a resize used to
       start whatever the hand was on: the other direction grows it. */
    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: [String(secondWindow), '100', '0', 'bottom-right'] });
    [left, right] = weights();
    check('and dragging its right edge right grows it too', right > 1);

    Object.assign(home, JSON.parse(shape));
    home.children = [
      { type: 'leaf', id: firstWindow, weight: 1 },
      { type: 'leaf', id: secondWindow, weight: 1 },
    ];
    home.dir = 'horizontal';

    /* The leftmost window has nothing to its left to trade with, so its left
       edge trades with the other side instead — which still grows it, and is
       the only thing that keeps a drag on an outermost edge from doing
       nothing at all. */
    emit({ type: 'shell.command', command: 'layout.resize.delta',
      args: [String(firstWindow), '-100', '0', 'top-left'] });
    [left, right] = weights();
    check('the outermost edge has no neighbour and takes from the other side',
      left > 1 && right < 1);

    Object.assign(home, JSON.parse(shape));
    emit({ type: 'view.focused', id: firstWindow });
  }

  /* A close on a background workspace collapses that workspace's own tree. The
     root guard asks the layout mode so it does not inline a scrolling
     workspace's only column — but it asked with no workspace, which answers for
     the one being rendered, so a close behind a tiling workspace flattened the
     column into the root and the stack became side-by-side columns. */
  {
    const sh = globalThis.__shell;
    const away = 12;
    sh.workspacePolicyForTest.runtime.set(away, { layout: 'scrolling' });

    const back = sh.outputs.get(sh.activeOutput).workspace;
    emit({ type: 'shell.command', command: 'workspace.switch', args: [String(away)] });
    for (const id of [310, 311]) {
      emit({ type: 'view.added', id, title: `s${id}`, app_id: 'stack',
        output: 'DP-1', min_width: 0, min_height: 0, floating: false,
        width: 800, height: 600 });
    }
    /* One column holding both windows: the shape a scrolling root must keep. */
    sh.workspaces.set(away, {
      type: 'split', dir: 'horizontal', weight: 1, layout: 'split', active: 0,
      children: [{
        type: 'split', dir: 'vertical', weight: 1, layout: 'split', active: 0,
        children: [
          { type: 'leaf', id: 310, weight: 1 },
          { type: 'leaf', id: 311, weight: 1 },
        ],
      }],
    });

    emit({ type: 'shell.command', command: 'workspace.switch', args: [String(back)] });
    emit({ type: 'view.removed', id: 310 });

    const root = sh.workspaces.get(away);
    check('a close on a background scrolling workspace keeps its column',
      root?.children?.length === 1 && root.children[0].type === 'split');
    check('and the surviving window is still inside that column',
      root?.children?.[0]?.children?.some((c) => c.id === 311) === true);

    emit({ type: 'view.removed', id: 311 });
    sh.workspacePolicyForTest.runtime.delete(away);
  }
} else if (mode === 'scrolling') {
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
} else if (mode === 'matrix') {
  /* The matrix.
   *
   * The other layout that computes rectangles, and the other one this harness
   * can check properly: calculateLayout() is a pure function of (windows,
   * screen) with no DOM in it at all, so it can be handed a synthetic screen
   * and asked what it produced. Where those rectangles land on a real panel is
   * tests/layout.test.js, which needs one. */
  const matrix = globalThis.__shell.matrixForTest;
  const SCREEN = { x: 0, y: 0, width: 1920, height: 1050 };
  const { gap, primaryRatio, minSlotHeight } = matrix.MATRIX;
  const lay = (n, screen = SCREEN) =>
    matrix.calculate(Array.from({ length: n }, (_, i) => i + 1), screen);

  {
    const one = lay(1);
    check('one window is the whole screen', one.length === 1
      && one[0].width === SCREEN.width && one[0].height === SCREEN.height);
    /* Sixty per cent with a hole beside it is not a layout anybody asked for:
       the split only means something once there is something to put in it. */
    check('and it is the primary', one[0].tier === 'primary');
  }

  {
    const two = lay(2);
    const [primary, second] = two;
    check('the focused window takes the share of the width it is meant to',
      Math.abs(primary.width - (SCREEN.width - gap) * primaryRatio) <= 1);
    check('at full height, on the left',
      primary.x === 0 && primary.y === 0 && primary.height === SCREEN.height);
    check('and the column is what is left of the width, less the gap',
      second.x === primary.width + gap
      && second.x + second.width === SCREEN.width);
    /* Two windows: there is nothing to give the other half of the column to,
       so the second one has all of it rather than half and a hole. */
    check('a lone second window has the whole column',
      second.height === SCREEN.height);
  }

  {
    /* The halving itself. Each slot takes half of what the one before it left,
       and the last one placed takes the remainder — so the column is full to
       the bottom whatever the count. */
    const four = lay(4);
    const slots = four.filter((g) => g.tier === 'slot');
    check('every window past the first is a slot in the column',
      slots.length === 3 && four.length === 4);
    check('and each slot is about half of the one above it',
      Math.abs(slots[1].height - slots[0].height / 2) <= gap
      && Math.abs(slots[2].height - slots[1].height) <= gap);
    check('the slots do not overlap',
      slots.every((s, i) => i === 0
        || s.y === slots[i - 1].y + slots[i - 1].height + gap));
    check('and the column reaches the bottom of the screen',
      slots.at(-1).y + slots.at(-1).height === SCREEN.height);
  }

  {
    /* Logarithmic depth. The bound is a minimum height, not a count, so how
       many windows the column shows is a function of how tall it is — and it
       is the *same* function the placement uses, which is why capacity() is
       asked rather than a number being written down here. */
    const capacity = matrix.capacity(SCREEN.height, gap, minSlotHeight);
    check('a column divides into a handful of slots, not a hundred',
      capacity >= 3 && capacity <= 6);
    check('and a shorter screen divides into fewer',
      matrix.capacity(SCREEN.height / 4, gap, minSlotHeight) < capacity);
    check('never into none, however short',
      matrix.capacity(10, gap, minSlotHeight) === 1);

    const many = lay(40);
    check('every window handed in comes back with a rectangle',
      many.length === 40);

    const drawn = many.filter((g) => !g.hidden);
    check('but only as many are drawn as the column has room for',
      drawn.length === capacity + 1);
    check('and nothing drawn is under the minimum',
      drawn.filter((g) => g.tier !== 'primary')
        .every((g) => g.height >= minSlotHeight));

    /* Past the bound they are stacked in the deepest slot: one on top and the
       rest in the buffer behind it, all at the same rectangle so that
       whichever comes forward needs no second arithmetic. */
    const stacked = many.filter((g) => g.tier === 'stacked');
    check('the overflow is stacked in the last slot',
      stacked.length === 40 - capacity
      && stacked.every((g) => g.slot === capacity - 1));
    check('exactly one of the stack is visible',
      stacked.filter((g) => !g.hidden).length === 1
      && stacked[0].hidden === false);
    check('and they all share one rectangle',
      stacked.every((g) => g.x === stacked[0].x && g.y === stacked[0].y
        && g.width === stacked[0].width && g.height === stacked[0].height));
  }

  {
    /* The gap is the theme's, not this file's. A layout that hard-coded eight
       pixels would drift the moment a config theme set --gap to anything else,
       and the drift is invisible until you look at two windows side by side. */
    const wide = matrix.calculate([1, 2, 3], SCREEN, { gap: 40 });
    check('the gap between the primary and the column is the one asked for',
      wide[1].x === wide[0].width + 40);
    check('and so is the gap between two slots',
      wide[2].y === wide[1].y + wide[1].height + 40);
    check('a wider gap leaves the primary narrower rather than overflowing',
      wide[0].width < lay(3)[0].width
      && wide[1].x + wide[1].width === SCREEN.width);

    /* And the outer one, which is the padding on `.windows`: an absolutely
       positioned field is laid out against the padding box rather than inside
       it, so nothing takes that off unless this does. Measured through the live
       path, since it is matrixAreaOf that has to do the subtracting. */
    const workspace = globalThis.__shell.workspaceOfForTest(1);
    const live = matrix.recalculate(workspace);
    const inset = matrix.MATRIX.gap;
    check('the layout is inset from the edge of the tiling area', live.length > 0
      && live[0].x === inset && live[0].y === inset);
    check('on all four sides, not merely the two it starts at',
      live.every((g) => g.x + g.width <= 1920 - inset
        && g.y + g.height <= 1050 - inset));
    check('and the column still reaches the inset bottom',
      live.filter((g) => g.tier !== 'primary').at(-1).y
      + live.filter((g) => g.tier !== 'primary').at(-1).height === 1050 - inset);
  }

  {
    /* A gap wider than the screen. The compositor accepts a gap up to
       1<<20, so `gapPx` can hand the kernel a number no output can hold;
       building `columnX` and the halving from it unclamped placed the
       column clean off the screen (gap 200 on 100px put it at x=201) and
       left every secondary window drawn nowhere. The effective gap is
       clamped against the area before anything is placed, so the column
       stays inside and a too-wide gap degrades to a narrow one. */
    const tiny = { x: 0, y: 0, width: 100, height: 100 };
    const squeezed = matrix.calculate([1, 2], tiny, { gap: 200 });
    check('a gap wider than the screen still places the column on it',
      squeezed.length === 2
      && squeezed.every((g) => g.x >= 0 && g.x + g.width <= tiny.width
        && g.y >= 0 && g.y + g.height <= tiny.height));
    check('and the column reaches the far edge rather than past it',
      squeezed[1].x + squeezed[1].width === tiny.width);

    const huge = matrix.calculate([1, 2, 3], SCREEN, { gap: 1 << 20 });
    check('the largest gap the compositor accepts fits a real screen',
      huge.length === 3
      && huge.every((g) => g.x >= 0 && g.x + g.width <= SCREEN.width
        && g.y >= 0 && g.y + g.height <= SCREEN.height
        && g.width >= 1 && g.height >= 1));

    /* The edge gap is the other half: `inner + outer` past the output made
       matrixAreaOf answer null, which planMatrix reads as an empty plan and
       blanks the workspace. The live path now yields a one-pixel area
       instead, inset by as much of the edge as the output can hold. */
    emit({ type: 'config', layout: 'matrix', gaps: { inner: 4000, outer: 4000, smart: false } });
    const blanked = matrix.recalculate(globalThis.__shell.workspaceOfForTest(1));
    check('an edge gap wider than the output does not blank the workspace',
      blanked.length > 0
      && blanked.every((g) => g.x >= 0 && g.y >= 0
        && g.x + g.width <= 1920 && g.y + g.height <= 1050));
    emit({ type: 'config', layout: 'matrix', gaps: { inner: 8, outer: 0, smart: false } });
  }

  {
    /* Deterministic, which is the whole claim: the same two arguments give the
       same rectangles, and nothing about when it was called reaches them. */
    check('the layout is a function of its arguments and nothing else',
      JSON.stringify(lay(7)) === JSON.stringify(lay(7)));
    check('and it survives a screen with nothing to divide',
      matrix.calculate([], SCREEN).length === 0
      && matrix.calculate([1], { x: 0, y: 0, width: 0, height: 0 }).length === 0);

    /* On screen by construction rather than by clamping. */
    check('no window is placed off the screen it was given',
      lay(12).every((g) => g.x >= 0 && g.y >= 0
        && g.x + g.width <= SCREEN.width
        && g.y + g.height <= SCREEN.height));
  }

  {
    /* The state transition. Focus is the entire input to the order, so a
       view.focused has to move the window it names to the front of the history
       and leave everything else in the order it already had. */
    emit({ type: 'view.focused', id: 3 });
    check('focusing a window puts it at the head of the history',
      matrix.stack[0] === 3);
    const behind = matrix.stack.slice(1).filter((id) => id <= 4 && id !== 1);
    emit({ type: 'view.focused', id: 1 });
    check('and the one it displaced is next',
      matrix.stack[0] === 1 && matrix.stack[1] === 3);
    check('with the rest in the order they already had',
      matrix.stack.slice(2).filter((id) => id <= 4).join() === behind.join());

    const workspace = globalThis.__shell.workspaceOfForTest(1);
    const order = matrix.order(workspace);
    check('which is the order the layout is built in',
      order[0] === 1 && order[1] === 3);
    const live = matrix.recalculate(workspace, SCREEN);
    check('so the window in focus is the one holding the primary slot',
      live[0].id === 1 && live[0].tier === 'primary');
  }

  {
    /* Leaving the layout has to undo it, for the same reason solar does: a
       window still carrying a slot's left/top would be placed in the middle of
       a tiling column, and one still hidden under a stack would stay invisible
       for the rest of the session. */
    const view = globalThis.__shell.views.get(2);
    check('the matrix positions a window absolutely',
      view.el.classList.contains('tile') && view.el.style.left !== '');
    emit({ type: 'config', layout: 'tiling' });
    check('and leaving it clears that off again',
      view.el.style.left === '' && view.el.style.top === ''
      && !view.el.classList.contains('tile') && view.el.hidden === false);
    emit({ type: 'config', layout: 'matrix' });
  }

  {
    /* The halving, at the three depths that matter.
     *
     * Two windows (nothing to divide — the column is one slot and it takes the
     * whole height), four (the column's whole depth on this screen) and eight
     * (past it, so the series stops and the overflow stacks in the last slot
     * rather than shrinking under the minimum). Whichever it is, the column is
     * the same geometric series: each slot takes half of what the one above it
     * left, the last rectangle placed takes the remainder instead of a half,
     * and the column therefore ends flush with the bottom edge with no dead
     * space under it. */
    for (const n of [2, 4, 8]) {
      const laid = lay(n);
      const slots = laid.filter((g) => g.tier === 'slot');
      const stacked = laid.filter((g) => g.tier === 'stacked');
      const drawn = laid.filter((g) => g.tier !== 'primary' && !g.hidden);

      check(`${n} windows all come back with a rectangle`,
        laid.length === n && new Set(laid.map((g) => g.id)).size === n);
      check(`and exactly one of them is the primary`,
        laid.filter((g) => g.tier === 'primary').length === 1);
      /* Every slot that is not the last rectangle placed has to be half of the
         one above it, to the pixel — a rounding rule of its own would drift the
         column away from the bottom edge by a pixel per window. Anchored twice:
         the first slot against the column's own height, so a split that halves
         the wrong quantity is caught at the top, and every later one against
         its predecessor, so a per-slot error is caught where it is introduced. */
      check(`the ${n}-window column halves slot by slot`,
        (slots.length < 2
          || Math.abs(slots[0].height - (SCREEN.height - gap) / 2) <= 1)
        && slots.every((s, i) => i === 0
          || (i === slots.length - 1 && stacked.length === 0)
          || Math.abs(s.height - (slots[i - 1].height - gap) / 2) <= 1));
      check(`and no slot is ever given less than the minimum`,
        slots.every((s) => s.height >= minSlotHeight));
      check(`the ${n}-window column has no gap and no overlap`,
        drawn.every((g, i) => i === 0
          || g.y === drawn[i - 1].y + drawn[i - 1].height + gap));
      check(`and it reaches the bottom edge exactly`,
        drawn.at(-1).y + drawn.at(-1).height === SCREEN.height);
    }
  }

  {
    /* Captured while the first workspace is still showing, with its first
       window in focus: arriving back on it later focuses exactly that window,
       so the round trip moves nothing and the comparison is of the arrangement
       alone. */
    const treeFirst1 = globalThis.__shell.idsOfForTest(1)[0];
    emit({ type: 'view.focused', id: treeFirst1 });
    const ws1Order = matrix.order(1);
    const ws1Layout = matrix.recalculate(1, SCREEN);

    /* The order the halves follow is the focus history, not the tree.
     *
     * Eight windows on a workspace of their own, opened in tree order and then
     * focused out of order, so the two disagree: the primary is the window
     * focused last rather than the first the tree hands back, and the column
     * under it is the rest of the history in the order it was focused. That is
     * the whole claim this layout makes, and it is the one thing a tree of rows
     * and columns cannot express. */
    emit({ type: 'shell.command', command: 'workspace.switch', args: [2] });
    check('a workspace of its own to fill', globalThis.__shell.outputs.get('DP-1').workspace === 2);

    const many = [601, 602, 603, 604, 605, 606, 607, 608];
    for (const id of many) {
      emit({ type: 'view.added', id, title: `m${id}`, app_id: 'matrix-many',
        output: 'DP-1', min_width: 0, min_height: 0, floating: false,
        width: 800, height: 600 });
    }
    emit({ type: 'view.focused', id: 604 });

    const eight = matrix.recalculate(2, SCREEN);
    check('the primary is the window focused last, not the first in the tree',
      eight[0].id === 604 && eight[0].tier === 'primary');
    check('the column is the rest of the history, most recent first',
      eight.slice(1, 4).map((g) => g.id).join() === '608,607,606');
    check('and the overflow is stacked in the last slot, still in history order',
      eight.filter((g) => g.tier === 'stacked').map((g) => g.id).join()
        === '605,603,602,601');
    check('so the history, not the tree, decides where the halving falls',
      Math.abs(eight[1].height - (SCREEN.height - gap) / 2) <= 1
        && Math.abs(eight[2].height - (eight[1].height - gap) / 2) <= 1);

    /* Closing a window that is not the focused one, and is not even adjacent
       to it. The slot it held has to close up — the windows below move up, the
       series continues — rather than being left as a hole in the column. */
    const primaryBefore = eight[0];
    const topBefore = eight[1];
    emit({ type: 'view.removed', id: 607 });

    const seven = matrix.recalculate(2, SCREEN);
    check('the closed window leaves the history and the order',
      !matrix.stack.includes(607) && !matrix.order(2).includes(607));
    check('the focused window closes over it with the rectangle it had',
      seven[0].id === 604 && seven[0].x === primaryBefore.x
        && seven[0].y === primaryBefore.y && seven[0].width === primaryBefore.width
        && seven[0].height === primaryBefore.height);
    check('the slot above the gap keeps the rectangle it had',
      seven[1].id === 608 && seven[1].y === topBefore.y
        && seven[1].height === topBefore.height);
    check('and the windows below move up into the slot it left',
      seven[2].id === 606
        && seven[2].y === seven[1].y + seven[1].height + gap);
    check('the column is still flush with the bottom, nothing left over',
      seven.filter((g) => g.tier !== 'primary' && !g.hidden).at(-1).y
        + seven.filter((g) => g.tier !== 'primary' && !g.hidden).at(-1).height
        === SCREEN.height);
    check('and every remaining window still has one rectangle',
      seven.length === 7 && new Set(seven.map((g) => g.id)).size === 7);

    /* Focus is a splice, not an append. A window already in the history at any
       depth moves to the front and the list keeps its length; a duplicate entry
       would hand one window two slots and leave the column a window short. */
    const depth = matrix.stack.length;
    emit({ type: 'view.focused', id: 604 });
    check('focusing the window already in focus changes nothing',
      matrix.stack[0] === 604 && matrix.stack.length === depth
        && matrix.stack.filter((id) => id === 604).length === 1);
    emit({ type: 'view.focused', id: 605 });
    check('and focusing one from the middle moves it rather than copying it',
      matrix.stack[0] === 605 && matrix.stack.length === depth
        && matrix.stack.filter((id) => id === 605).length === 1);
    check('the history never names the same window twice',
      new Set(matrix.stack).size === matrix.stack.length);
    const ord = matrix.order(2);
    check('nor does the order the layout is built from',
      ord[0] === 605 && ord.length === 7 && new Set(ord).size === 7);

    /* A switch is not a reset. The history is one list for the whole session,
       so leaving a workspace and coming back has to put its windows back in the
       same rectangles: nothing on the workspace carries the arrangement, the
       order it is laid out in is what remembered it. Each workspace's first
       window is focused above, so arriving focuses one that is already at the
       head — the round trip moves nothing and what is compared is the
       arrangement alone. A switch that rebuilt the column from tree order
       instead of from the history fails every one of these. */
    emit({ type: 'view.focused', id: globalThis.__shell.idsOfForTest(2)[0] });
    const ws2Order = matrix.order(2);
    const ws2Layout = matrix.recalculate(2, SCREEN);

    emit({ type: 'shell.command', command: 'workspace.switch', args: [1] });
    check('switching shows the workspace that was asked for',
      globalThis.__shell.outputs.get('DP-1').workspace === 1);
    check('and arriving focuses the workspace\'s first window in tree order',
      globalThis.__shell.focusedIdForTest === treeFirst1);
    check('the first workspace comes back with its history as it was',
      matrix.order(1).join() === ws1Order.join());
    check('so its arrangement is the one it had before the switch, exactly',
      JSON.stringify(matrix.recalculate(1, SCREEN)) === JSON.stringify(ws1Layout));

    emit({ type: 'shell.command', command: 'workspace.switch', args: [2] });
    check('and the workspace left behind keeps its own arrangement',
      globalThis.__shell.outputs.get('DP-1').workspace === 2
        && matrix.order(2).join() === ws2Order.join());
    check('restored to the same rectangles it had before the switch',
      JSON.stringify(matrix.recalculate(2, SCREEN)) === JSON.stringify(ws2Layout));

    /* Leave the session as it was found: the eight windows gone, the first
       workspace showing, and a history with no ids of removed windows in it. */
    for (const id of many) emit({ type: 'view.removed', id });
    emit({ type: 'shell.command', command: 'workspace.switch', args: [1] });
    check('and the emptied workspace leaves nothing of itself behind',
      matrix.order(2).length === 0
        && matrix.stack.every((id) => globalThis.__shell.views.has(id))
        && globalThis.__shell.outputs.get('DP-1').workspace === 1);
  }

  const laidOut = new Set(sent.filter((m) => m.type === 'view.layout')
    .map((m) => m.id).filter((id) => id <= 4));
  check('every window still reachable', laidOut.size === 4);
} else if (mode === 'canvas') {
  /* The canvas.
   *
   * Two things worth checking and one that cannot be. The projection is a pure
   * function of (items, viewport, area) and is checked directly. So is what
   * panning, zooming and following do to a viewport. What cannot be checked
   * here is that a click lands on the window it appears to — that is the
   * compositor's hit test, it has no scale in it, and the zoom cap at 1.0 is
   * this layout's answer to that until it does. See the header of canvas.js.
   */
  const canvas = globalThis.__shell.canvasForTest;
  /* The one output this harness has. Named once: the live checks below move
     its workspace about, and a name repeated eight times is a name that gets
     changed in seven places. */
  const S_NAME = 'DP-1';
  const AREA = { x: 8, y: 8, width: 1904, height: 1034 };
  const near = (a, b, slack = 0.5) => Math.abs(a - b) <= slack;
  const at = (x, y, zoom = 1) => ({ x, y, zoom });
  const item = (id, x, y, width = 400, height = 300) =>
    ({ id, rect: { x, y, width, height } });

  {
    /* The projection, at 1:1. A window at the world origin is drawn at the top
       left of the area — not of the output, which is the whole point of the
       area carrying an inset. */
    const [one] = canvas.project([item(1, 0, 0)], at(0, 0), AREA);
    check('a window at the origin is drawn at the top left of the area',
      one.x === AREA.x && one.y === AREA.y);
    check('and at 1:1 it is drawn at its own size',
      one.width === 400 && one.height === 300 && one.scale === 1);

    /* Panning right is looking further right, so the windows move left. The
       map convention, not the scrollbar one. */
    const [panned] = canvas.project([item(1, 0, 0)], at(200, 0), AREA);
    check('panning right moves the windows left',
      panned.x === AREA.x - 200 && panned.y === AREA.y);
  }

  {
    /* The invariant the whole layout exists for: zooming out changes what is
       *drawn*, never what the client is. A window half-size on screen is still
       reported at its own width, with the factor beside it — geometry.js sends
       both and the compositor scales the buffer, so nothing is reconfigured by
       a pan or a zoom. */
    const [small] = canvas.project([item(1, 0, 0)], at(0, 0, 0.5), AREA);
    check('zooming out does not resize the client',
      small.width === 400 && small.height === 300);
    check('it only says what to draw it at', small.scale === 0.5);
    check('and the drawing is half as far across the screen',
      small.x === AREA.x && canvas.project([item(1, 400, 0)],
        at(0, 0, 0.5), AREA)[0].x === AREA.x + 200);
  }

  {
    /* Off the edge of the view is not drawn at all, which is what keeps a
       plane holding fifty windows costing what four do. Overlapping the edge
       is a different answer: that one is drawn and cropped. */
    const far = canvas.project([item(1, 100000, 0)], at(0, 0), AREA)[0];
    check('a window past the edge of the view is off screen', far.offscreen);
    const straddling = canvas.project(
      [item(1, AREA.width - 100, 0)], at(0, 0), AREA)[0];
    check('one hanging over it is still drawn', !straddling.offscreen);
    const behind = canvas.project([item(1, -399, 0)], at(0, 0), AREA)[0];
    check('and one pixel of a window is enough', !behind.offscreen);
  }

  {
    /* Fitting. The cap is the interesting half: a plane that would fit at 3x
       is shown at 1.0, because 1.0 is the only scale the compositor can route
       a click through. */
    const spread = [item(1, 0, 0), item(2, 4000, 2000)];
    const fitted = canvas.fit(spread, AREA);
    check('fitting a wide plane zooms out', fitted.zoom < 1);
    check('but never past the floor',
      fitted.zoom >= canvas.CANVAS.minZoom);

    const tight = canvas.fit([item(1, 0, 0)], AREA);
    check('and fitting something that already fits does not zoom in',
      tight.zoom === 1);

    /* Centred, so the fit lands on the middle of the plane rather than on its
       top left corner — which is what a clamped zoom would otherwise do. */
    const placed = canvas.project(spread, fitted, AREA);
    const centre = {
      x: (placed[0].x + placed[1].x + placed[1].width * fitted.zoom) / 2,
      y: (placed[0].y + placed[1].y + placed[1].height * fitted.zoom) / 2,
    };
    check('with the plane centred in the area',
      near(centre.x, AREA.x + AREA.width / 2, 2)
      && near(centre.y, AREA.y + AREA.height / 2, 2));
  }

  {
    /* Following focus moves as little as it can: a window already on screen
       does not move the view at all, which is what stops every focus change
       from sliding the whole plane about. */
    const viewport = at(0, 0);
    const still = canvas.follow({ x: 200, y: 200, width: 400, height: 300 },
      viewport, AREA);
    check('following a window already in view moves nothing',
      still.x === viewport.x && still.y === viewport.y);

    const away = { x: 3000, y: 0, width: 400, height: 300 };
    const moved = canvas.follow(away, viewport, AREA);
    check('following one off to the right pans right',
      moved.x > viewport.x);
    /* Flush with the area, which is where the gaps already are: the area is
       the output inset by the edge gap, and the projection puts that inset in
       front of every place. A margin on top of it would be a second gap. */
    check('by just enough to fit it, and no gap on top of the area',
      canvas.followMargin(AREA) === 0
      && near(moved.x, away.x + away.width - AREA.width));
    check('and following never changes the zoom',
      moved.zoom === viewport.zoom);

    /* An area that lost the gap — what smart gaps do to a plane holding one
       window — gets it back here, so following leaves the configured gap
       whatever the area is doing. */
    const bare = { x: 0, y: 0, width: 1920, height: 1050 };
    const off = canvas.follow(away, viewport, bare);
    check('an area with no gap of its own is followed with one',
      canvas.followMargin(bare) > 0
      && near(off.x,
        away.x + away.width + canvas.followMargin(bare) - bare.width));

    /* An oversized window shows its start rather than its end: both branches
       fire and the top-left one wins. */
    const huge = canvas.follow({ x: 0, y: 0, width: 9000, height: 9000 },
      at(500, 500), AREA);
    check('an oversized window is followed to its top left',
      near(huge.x, 0) && near(huge.y, 0));
  }

  {
    /* Zoom is multiplicative about the middle of the screen, so out and back
       in is where it started. Additive steps do not compose and anchoring at
       the viewport origin walks the plane sideways on every press. */
    const start = at(400, 400, 0.8);
    const out = canvas.zoomed(start, 1 / canvas.CANVAS.zoomStep, AREA);
    const back = canvas.zoomed(out, canvas.CANVAS.zoomStep, AREA);
    check('zooming out and back in returns to the same view',
      near(back.x, start.x) && near(back.y, start.y)
      && near(back.zoom, start.zoom, 1e-9));

    let zoom = at(0, 0, 1);
    for (let i = 0; i < 6; i++) zoom = canvas.zoomed(zoom, 2, AREA);
    check('and zooming in stops at 1:1', zoom.zoom === 1);
    check('which is the cap the compositor can hit-test',
      canvas.clamp(4) === 1 && canvas.CANVAS.maxZoom === 1);
  }

  {
    const capture = [...sent].reverse().find((m) => m.type === 'gesture.capture');
    check('the canvas captures live two-finger pinches',
      capture?.gestures?.length === 1
        && capture.gestures[0].kind === 'pinch'
        && capture.gestures[0].fingers === 2);

    const workspace = globalThis.__shell.workspaceOfForTest(1);
    emit({ type: 'shell.command', command: 'canvas.home', args: [] });
    const start = { ...canvas.viewport(workspace) };
    const centre = {
      x: start.x + AREA.width / 2 / start.zoom,
      y: start.y + AREA.height / 2 / start.zoom,
    };
    emit({ type: 'gesture.begin', kind: 'pinch', fingers: 2 });
    emit({ type: 'gesture.update', kind: 'pinch', dx: 0, dy: 0,
      scale: 0.8, rotation: 0 });
    emit({ type: 'gesture.update', kind: 'pinch', dx: 0, dy: 0,
      scale: 0.5, rotation: 0 });
    const pinched = canvas.viewport(workspace);
    check('a live pinch applies cumulative scale against its starting view',
      pinched.zoom === 0.5);
    check('and keeps the screen centre on the same world point',
      near(pinched.x + AREA.width / 2 / pinched.zoom, centre.x)
        && near(pinched.y + AREA.height / 2 / pinched.zoom, centre.y));
    emit({ type: 'gesture.end', kind: 'pinch', cancelled: false });

    emit({ type: 'shell.command', command: 'canvas.home', args: [] });
    const restored = { ...canvas.viewport(workspace) };
    emit({ type: 'gesture.begin', kind: 'pinch', fingers: 2 });
    emit({ type: 'gesture.update', kind: 'pinch', dx: 0, dy: 0,
      scale: 0.25, rotation: 0 });
    emit({ type: 'gesture.end', kind: 'pinch', cancelled: true });
    const cancelled = canvas.viewport(workspace);
    check('a cancelled live pinch restores its whole starting viewport',
      near(cancelled.x, restored.x) && near(cancelled.y, restored.y)
        && cancelled.zoom === restored.zoom);

    emit({ type: 'gesture.begin', kind: 'pinch', fingers: 2 });
    emit({ type: 'gesture.update', kind: 'pinch', dx: 0, dy: 0,
      scale: 0.4, rotation: 0 });
    emit({ type: 'gesture.begin', kind: 'pinch', fingers: 2 });
    emit({ type: 'gesture.update', kind: 'pinch', dx: 0, dy: 0,
      scale: 0.8, rotation: 0 });
    check('an interrupted begin cancels the old live pinch before replacing it',
      canvas.viewport(workspace).zoom === restored.zoom * 0.8);
    emit({ type: 'gesture.end', kind: 'pinch', cancelled: true });

    const output = globalThis.__shell.outputs.get(globalThis.__shell.activeOutput);
    let relayouts = 0;
    const realReplace = output.windowsEl.replaceChildren.bind(output.windowsEl);
    output.windowsEl.replaceChildren = (...nodes) => {
      relayouts++;
      return realReplace(...nodes);
    };
    const realTimeout = global.setTimeout;
    const realClearTimeout = global.clearTimeout;
    let idle = null;
    global.setTimeout = (fn, ms) => {
      if (ms === 120) idle = fn;
      return 1;
    };
    global.clearTimeout = () => {};
    emit({ type: 'gesture.begin', kind: 'pinch', fingers: 2 });
    emit({ type: 'gesture.update', kind: 'pinch', dx: 0, dy: 0,
      scale: 0.5, rotation: 0 });
    idle();
    relayouts = 0;
    emit({ type: 'gesture.end', kind: 'pinch', cancelled: true });
    check('a delayed live cancellation redraws the restored viewport', relayouts === 1);
    global.setTimeout = realTimeout;
    global.clearTimeout = realClearTimeout;
    delete output.windowsEl.replaceChildren;
  }

  {
    /* And now against the live shell, which has four windows open on one
       workspace. Every one of them is placed: the plane is where windows are,
       and a window with no place would be a window that is nowhere. */
    const workspace = globalThis.__shell.workspaceOfForTest(1);
    const live = canvas.recalculate(workspace, AREA);
    check('every window on the workspace is on the plane',
      new Set(live.map((p) => p.id)).size >= 4);

    /* Nothing overlaps exactly: opening several windows without moving any
       cascades them, or three terminals are one terminal with two behind. */
    const spots = live.map((p) => `${p.x},${p.y}`);
    check('and no two of them are in exactly the same place',
      new Set(spots).size === spots.length);

    const before = { ...canvas.viewport(workspace) };
    emit({ type: 'shell.command', command: 'canvas.pan', args: ['right'] });
    check('panning moves the view',
      canvas.viewport(workspace).x > before.x);

    emit({ type: 'shell.command', command: 'canvas.zoom', args: ['out'] });
    check('zooming out takes it below 1:1',
      canvas.viewport(workspace).zoom < 1);

    emit({ type: 'shell.command', command: 'canvas.fit', args: [] });
    check('fitting keeps it there or further out',
      canvas.viewport(workspace).zoom <= 1);

    emit({ type: 'shell.command', command: 'canvas.home', args: [] });
    check('and home comes back to 1:1',
      canvas.viewport(workspace).zoom === 1);

    /* Tab reaches a window that has been panned off the plane.
     *
     * A window outside the view is left out of the render and reported to the
     * compositor as not on screen, which is what stops its surface being
     * painted into a hole that is not there — and the compositor's own cycle
     * walks what is on screen. So Mod4+Tab could reach the windows around the
     * view and nothing beyond them, and getting to the one you had parked
     * meant panning to it first: the manoeuvre this layout exists to avoid. */
    const far = canvas.places.get(4);
    canvas.places.set(4, { ...far, x: far.x + 100000 });
    /* A focus event ends in a relayout, which is what re-renders the plane. */
    emit({ type: 'view.focused', id: 1 });

    const parked = globalThis.__shell.views.get(4);
    check('the parked window is off the plane and not drawn',
      parked.el.hidden === true);

    const reached = new Set();
    for (let i = 0; i < 8; i++) {
      const mark = sent.length;
      emit({ type: 'shell.command', command: 'layout.focus', args: ['next'] });
      const focus = sent.slice(mark).find((m) => m.type === 'view.focus');
      if (!focus) break;
      reached.add(focus.id);
      /* The compositor answers a view.focus with view.focused, and the shell
         only steps on from where focus actually is. */
      emit({ type: 'view.focused', id: focus.id });
    }
    check('tab reaches the window nobody can see', reached.has(4));
    check('and every other window on the plane as well',
      [1, 2, 3, 4].every((id) => reached.has(id)));

    /* Focusing it panned the view onto it, which is what makes "reached"
       worth anything: a focused window nobody can see is the same bug wearing
       a different hat. */
    emit({ type: 'view.focused', id: 4 });
    check('and following it brought it back on screen',
      globalThis.__shell.views.get(4).el.hidden === false);

    /* And a floating window, which on a plane is a window like any other: the
       canvas gives it a place and pans with it. It is out of the tree, so a
       cycle built from the tree alone walks straight past it — the plane's own
       order is the one that has everything on it. */
    emit({ type: 'view.focused', id: 3 });
    emit({ type: 'shell.command', command: 'layout.float.toggle', args: [] });
    emit({ type: 'view.focused', id: 1 });

    const afloat = new Set();
    for (let i = 0; i < 8; i++) {
      const mark = sent.length;
      emit({ type: 'shell.command', command: 'layout.focus', args: ['next'] });
      const focus = sent.slice(mark).find((m) => m.type === 'view.focus');
      if (!focus) break;
      afloat.add(focus.id);
      emit({ type: 'view.focused', id: focus.id });
    }
    check('tab reaches a floating window on the plane', afloat.has(3));

    emit({ type: 'view.focused', id: 3 });
    emit({ type: 'shell.command', command: 'layout.float.toggle', args: [] });

    /* Back the other way, which is the same cycle read backwards. */
    emit({ type: 'view.focused', id: 1 });
    const mark = sent.length;
    emit({ type: 'shell.command', command: 'layout.focus', args: ['prev'] });
    const back = sent.slice(mark).find((m) => m.type === 'view.focus');
    check('shift+tab steps the other way', back !== undefined && back.id !== 1);

    canvas.places.set(4, far);
    emit({ type: 'view.focused', id: 1 });

    /* Moving a window edits the plane rather than the tree — the tree is what
       every other layout reads, and the canvas leaves it exactly as it found
       it. */
    const tree = JSON.stringify(globalThis.__shell.workspaces.get(workspace));
    const place = { ...canvas.places.get(4) };
    emit({ type: 'view.focused', id: 4 });
    emit({ type: 'shell.command', command: 'window.move', args: ['right'] });
    check('moving a window moves it across the plane',
      canvas.places.get(4).x === place.x + canvas.CANVAS.moveStep);
    check('and leaves the tree alone',
      JSON.stringify(globalThis.__shell.workspaces.get(workspace)) === tree);
  }

  {
    /* The plane is bounded, because a coordinate has to survive the trip to
       the compositor as an i32. A pan into the edge stops at the edge; a pan
       whose arithmetic overflows stops there too, rather than snapping the
       view back to the plane's origin — one oversized delta would otherwise
       lose everything on the plane.
     *
     * Driven through `canvas.pan.delta` because that is the wire path a drag
     * takes: the compositor sends screen pixels and the layout divides by the
     * zoom. At 0.25 that multiplies the delta by four, which is what turns a
     * finite number on the wire into Infinity here. */
    const workspace = globalThis.__shell.workspaceOfForTest(1);
    const MAX = canvas.maxCoord;
    const view = () => canvas.viewport(workspace);
    const setView = (x, y, zoom) => Object.assign(view(), { x, y, zoom });

    setView(1000, 1000, 1);
    emit({ type: 'shell.command', command: 'canvas.pan.delta',
      args: ['-1e308', '0'] });
    check('a pan past the edge of the plane stops at the edge',
      view().x === MAX);
    check('and leaves the other axis where it was', view().y === 1000);

    emit({ type: 'shell.command', command: 'canvas.pan.delta',
      args: ['-240', '0'] });
    check('and one more step at the edge moves nothing', view().x === MAX);

    /* The case a plain finite-number clamp gets wrong: clampCanvasCoord
       answers zero to a non-finite number, which for arithmetic is the
       *opposite* edge of the plane. */
    setView(1000, 0, canvas.CANVAS.minZoom);
    emit({ type: 'shell.command', command: 'canvas.pan.delta',
      args: ['-1e308', '0'] });
    check('an overflowing pan saturates instead of returning to the origin',
      view().x === MAX);

    setView(0, 500, canvas.CANVAS.minZoom);
    emit({ type: 'shell.command', command: 'canvas.pan.delta',
      args: ['0', '-1e308'] });
    check('the same on the vertical axis',
      view().y === MAX && view().x === 0);

    setView(0, 0, canvas.CANVAS.minZoom);
    emit({ type: 'shell.command', command: 'canvas.pan.delta',
      args: ['1e308', '0'] });
    check('and the far side of the plane saturates at its own bound',
      view().x === -MAX);

    setView(500, 500, 1);
    emit({ type: 'shell.command', command: 'canvas.pan.delta',
      args: ['abc', '0'] });
    check('a pan of something that is not a number moves nothing',
      view().x === 500 && view().y === 500);

    /* A dragged window is a coordinate on the same plane and holds at the
       same bound. */
    const dragged = canvas.places.get(3);
    const wasAt = { x: dragged.x, y: dragged.y };
    setView(0, 0, canvas.CANVAS.minZoom);
    emit({ type: 'shell.command',
      command: 'layout.move.delta', args: ['3', '-1e308', '0'] });
    check('and a window dragged past it stops at the bound too',
      dragged.x === -MAX);
    dragged.x = wasAt.x;
    dragged.y = wasAt.y;

    emit({ type: 'shell.command', command: 'layout.drag.end', args: [] });
    setView(0, 0, 1);
  }

  {
    /* Zoom lives inside [minZoom, maxZoom]. The floor is where a window stops
       being something you could act on and the ceiling is where the compositor
       would be enlarging a buffer the client painted smaller — so both ends
       are hard, and neither drifts when pressed again. */
    const workspace = globalThis.__shell.workspaceOfForTest(1);
    const MIN = canvas.CANVAS.minZoom;
    const MAX = canvas.CANVAS.maxZoom;
    const view = () => canvas.viewport(workspace);
    const setView = (x, y, zoom) => Object.assign(view(), { x, y, zoom });

    setView(500, 400, 1);
    for (let i = 0; i < 12; i++) {
      emit({ type: 'shell.command', command: 'canvas.zoom', args: ['out'] });
    }
    check('zooming out stops at the floor', view().zoom === MIN);

    const atFloor = { x: view().x, y: view().y };
    for (let i = 0; i < 4; i++) {
      emit({ type: 'shell.command', command: 'canvas.zoom', args: ['out'] });
    }
    check('and pressing out again at the floor moves nothing',
      view().x === atFloor.x && view().y === atFloor.y
      && view().zoom === MIN);

    for (let i = 0; i < 12; i++) {
      emit({ type: 'shell.command', command: 'canvas.zoom', args: ['in'] });
    }
    check('zooming in stops at 1:1', view().zoom === MAX);

    /* An exact factor is clamped the same way, and one asked for below the
       floor lands on the floor rather than stepping *in* — which is where
       reading a non-positive number as "not an exact zoom" sent it. */
    setView(500, 400, 0.5);
    emit({ type: 'shell.command', command: 'canvas.zoom', args: ['0'] });
    check('a zoom asked below the floor goes out, not in', view().zoom === MIN);

    setView(500, 400, 0.5);
    emit({ type: 'shell.command', command: 'canvas.zoom', args: ['-2'] });
    check('and so does a negative one', view().zoom === MIN);

    setView(500, 400, 0.5);
    emit({ type: 'shell.command', command: 'canvas.zoom', args: ['99'] });
    check('and one asked past the ceiling stops at 1:1', view().zoom === MAX);

    check('the clamp itself holds both ends',
      canvas.clamp(0.0001) === MIN && canvas.clamp(4) === MAX
      && canvas.clamp(NaN) === 1);

    /* A restored viewport is clamped too: a session file written by an older
       build can carry a zoom that is not one. */
    canvas.restore({ places: [],
      viewports: { [workspace]: { x: 0, y: 0, zoom: 8 } } });
    check('a restored zoom above the ceiling comes back at 1:1',
      canvas.viewport(workspace).zoom === MAX);
    canvas.restore({ places: [],
      viewports: { [workspace]: { x: 0, y: 0, zoom: 0.01 } } });
    check('and one below the floor comes back on it',
      canvas.viewport(workspace).zoom === MIN);

    setView(0, 0, 1);
  }

  {
    /* Focusing a window that is off the plane pans the view onto it, and no
       further: the plane moves only as far as the window needs, on each axis
       independently, and the zoom the user chose is not touched. */
    const off = canvas.follow({ x: 4000, y: 3000, width: 400, height: 300 },
      at(0, 0), AREA);
    const [onto] = canvas.project([item(1, 4000, 3000)], off, AREA);
    check('a window off the bottom right is followed into view',
      !onto.offscreen
      && onto.x >= AREA.x && onto.y >= AREA.y
      && onto.x + onto.width <= AREA.x + AREA.width
      && onto.y + onto.height <= AREA.y + AREA.height);
    check('flush against the edges it came in from, not centred',
      near(onto.x + onto.width, AREA.x + AREA.width)
      && near(onto.y + onto.height, AREA.y + AREA.height));
    check('and the zoom it was being looked at with is kept',
      off.zoom === 1);

    /* Minimal: a window one pixel over the right edge moves the view one
       pixel, which is what stops every focus change sliding the plane. */
    const nudge = canvas.follow(
      { x: AREA.width - 399, y: 0, width: 400, height: 300 }, at(0, 0), AREA);
    check('and a window one pixel over the edge moves the view one pixel',
      nudge.x === 1);

    /* The same through the live shell, where the follow is driven by the
       focus event rather than called. */
    const workspace = globalThis.__shell.workspaceOfForTest(1);
    const place = canvas.places.get(2);
    const wasAt = { x: place.x, y: place.y };
    const before = { ...canvas.viewport(workspace) };
    place.x = before.x + 100000;
    place.y = before.y + 100000;

    emit({ type: 'view.focused', id: 2 });
    const after = canvas.viewport(workspace);
    const area = canvas.area(globalThis.__shell.outputs.get(S_NAME));
    const [shown] = canvas.project([{ id: 2, rect: place }], after, area);
    check('focusing a window nobody can see pans the plane onto it',
      after.x > before.x && after.y > before.y);
    check('and it is drawn, flush with the edges it came in from',
      !shown.offscreen
      && near(shown.x + shown.width, area.x + area.width)
      && near(shown.y + shown.height, area.y + area.height));
    check('and following focus leaves the zoom alone',
      after.zoom === before.zoom);

    place.x = wasAt.x;
    place.y = wasAt.y;
    emit({ type: 'view.focused', id: 1 });
  }

  {
    /* Two planes, two views. Each workspace's origin is its own and nothing
       relates one to another, which has to hold for the viewport as well as
       for the places: panning, zooming or fitting one plane must leave every
       other plane exactly where its user left it, and the session file has to
       keep them apart. */
    const workspace = globalThis.__shell.workspaceOfForTest(1);
    const other = workspace === 9 ? 8 : 9;
    /* Read through the accessor rather than holding the object: a zoom
       replaces the viewport in the map rather than mutating it, as a write to
       the plane should not be reachable by a stale reference. */
    const here = () => canvas.viewport(workspace);
    const there = () => canvas.viewport(other);

    Object.assign(here(), { x: 0, y: 0, zoom: 1 });
    Object.assign(there(), { x: 2500, y: 1200, zoom: 0.5 });

    emit({ type: 'shell.command', command: 'canvas.pan.delta',
      args: ['-480', '-240'] });
    check('panning one plane does not move another',
      there().x === 2500 && there().y === 1200 && there().zoom === 0.5);
    check('and the plane that was panned did move', here().x !== 0);

    emit({ type: 'shell.command', command: 'canvas.zoom', args: ['out'] });
    check('nor does zooming one plane zoom another', there().zoom === 0.5);
    check('while the one being looked at did zoom', here().zoom < 1);

    emit({ type: 'shell.command', command: 'canvas.fit', args: [] });
    check('nor does fitting one plane fit another',
      there().x === 2500 && there().y === 1200 && there().zoom === 0.5);

    /* And the session keeps the two apart in both directions: each plane's
       view is written under its own key, and restoring one does not put the
       other back to the origin. */
    Object.assign(here(), { x: 0, y: 0, zoom: 1 });
    Object.assign(there(), { x: 700, y: 900, zoom: 0.5 });
    const saved = canvas.serialise();
    check('the session writes each plane\'s view under its own key',
      saved.viewports[workspace]?.x === 0
      && saved.viewports[workspace]?.zoom === 1
      && saved.viewports[other]?.x === 700
      && saved.viewports[other]?.zoom === 0.5);

    canvas.restore({ places: [],
      viewports: { [other]: { x: 40, y: 60, zoom: 0.5 } } });
    check('restoring one plane puts it back where the session had it',
      canvas.viewport(other).x === 40 && canvas.viewport(other).y === 60);
    check('and leaves the plane the session said nothing about alone',
      canvas.viewport(workspace).x === 0
      && canvas.viewport(workspace).y === 0
      && canvas.viewport(workspace).zoom === 1);

    emit({ type: 'shell.command', command: 'layout.drag.end', args: [] });
    Object.assign(canvas.viewport(workspace), { x: 0, y: 0, zoom: 1 });
    Object.assign(canvas.viewport(other), { x: 0, y: 0, zoom: 1 });
  }

  {
    /* Two planes do not crowd each other.
     *
     * A workspace nothing has drawn yet starts empty, and the first window on
     * it belongs in the middle of it — not cascaded past windows on another
     * workspace it will never share a screen with. That is what an empty
     * second monitor looks like, and comparing against every place in the map
     * rather than the ones on this plane got it visibly wrong. */
    const workspace = globalThis.__shell.workspaceOfForTest(1);
    const other = workspace === 9 ? 8 : 9;
    const outs = globalThis.__shell.outputs;
    const host = outs.get(S_NAME);
    const wasWorkspace = host.workspace;

    host.workspace = other;
    emit({ type: 'view.added', id: 30, title: 'alone', app_id: 'alone',
      output: S_NAME, min_width: 0, min_height: 0, floating: false,
      width: 800, height: 600 });

    const area = canvas.area(host);
    const view = canvas.viewport(other);
    const alone = canvas.places.get(30);
    check('the first window on an empty plane is in the middle of it',
      alone !== undefined
      && Math.abs((alone.x + alone.width / 2)
        - (view.x + area.width / 2)) <= 1
      && Math.abs((alone.y + alone.height / 2)
        - (view.y + area.height / 2)) <= 1);

    /* And a second one steps off it — by enough to see, not merely by not
       being identical. */
    emit({ type: 'view.added', id: 31, title: 'beside', app_id: 'beside',
      output: S_NAME, min_width: 0, min_height: 0, floating: false,
      width: 800, height: 600 });
    const beside = canvas.places.get(31);
    check('and the next one is offset far enough to see',
      Math.abs(beside.x - alone.x) >= canvas.CANVAS.cascade
      && Math.abs(beside.y - alone.y) >= canvas.CANVAS.cascade);

    emit({ type: 'view.removed', id: 31 });

    /* Filling leaves the gaps even under smart gaps, which is the case that
       made this measure the output instead of trusting the area: edgeGapPx
       drops the inner gap for a workspace holding one window, and a plane
       holding one window would otherwise fill to the bare edge of the
       monitor. Smart gaps are about a tiled workspace with nothing to divide
       and have nothing to say about a plane. */
    /* Carrying the harness's rules, because a config message replaces them
       and the window rules are what a dozen checks below this one stand on. */
    emit({ type: 'config', layout: 'canvas', rules: HARNESS_RULES,
      gaps: { inner: 8, outer: 0, smart: true } });
    emit({ type: 'view.focused', id: 30 });
    const bare = canvas.area(host);
    /* The area lost the inner gap, and the follow margin is where it comes
       back: zero when the area already carries the gap, the whole of it when
       smart gaps have taken it off. */
    const margin = canvas.followMargin(bare);
    check('the test set smart gaps up: the area itself lost the inner gap',
      bare.x === 0 && margin > 0);

    const zoom = canvas.viewport(other).zoom;
    emit({ type: 'shell.command', command: 'canvas.fill', args: [] });
    const lone = canvas.places.get(30);
    const screen = host.windowsEl.getBoundingClientRect();
    const gap = bare.x + margin;
    check('filling a lone window still stops where the gaps begin',
      near(lone.width, (screen.width - gap * 2) / zoom)
      && near(lone.height, (screen.height - gap * 2) / zoom));

    emit({ type: 'config', layout: 'canvas', rules: HARNESS_RULES,
      gaps: { inner: 8, outer: 0, smart: false } });
    emit({ type: 'view.removed', id: 30 });
    host.workspace = wasWorkspace;
    emit({ type: 'view.focused', id: 4 });
  }

  {
    /* The pointer gestures, which is how a canvas is actually used.
     *
     * All three arrive as deltas in *screen* pixels from the compositor — it
     * knows where the pointer went and nothing about the plane — so all three
     * have to divide by the zoom. Checked at 0.5 for exactly that reason: at
     * 1.0 a missing division is invisible, which is how it would have shipped.
     */
    const workspace = globalThis.__shell.workspaceOfForTest(1);
    emit({ type: 'view.focused', id: 3 });
    emit({ type: 'shell.command', command: 'canvas.zoom', args: ['0.5'] });
    const zoom = canvas.viewport(workspace).zoom;
    check('the view is zoomed out for these', zoom === 0.5);

    const before = { ...canvas.places.get(3) };
    emit({ type: 'shell.command',
      command: 'layout.move.delta', args: ['3', '100', '60'] });
    const dragged = canvas.places.get(3);
    check('Mod4 + left drag moves the window across the plane',
      dragged.x === before.x + 100 / zoom
      && dragged.y === before.y + 60 / zoom);
    check('and it is not floated to do it',
      globalThis.__shell.floatingForTest(3) === null);

    emit({ type: 'shell.command',
      command: 'layout.resize.delta', args: ['3', '80', '40'] });
    const resized = canvas.places.get(3);
    check('Mod4 + right drag resizes it, in world units',
      resized.width === before.width + 80 / zoom
      && resized.height === before.height + 40 / zoom);

    /* The corner the hand took hold of, which the compositor works out from
       which quarter of the window the press landed in and sends along with
       the delta. Dragging the top left corner up and left grows the window
       and leaves the bottom right one where it was — the whole point of
       resizing from an edge other than the one the layout used to assume. */
    {
      const start = { ...canvas.places.get(3) };
      emit({ type: 'shell.command', command: 'layout.resize.delta',
        args: ['3', '-60', '-20', 'top-left'] });
      const pulled = canvas.places.get(3);
      check('a drag on the top left corner grows the window',
        pulled.width === start.width + 60 / zoom
        && pulled.height === start.height + 20 / zoom);
      check('and the bottom right corner stays where it was',
        pulled.x + pulled.width === start.x + start.width
        && pulled.y + pulled.height === start.y + start.height);
    }

    /* A corner that runs into the minimum stops moving with the pointer: a
       window that has stopped shrinking must not keep sliding across the
       plane from an edge that can no longer move. */
    {
      const start = { ...canvas.places.get(3) };
      emit({ type: 'shell.command', command: 'layout.resize.delta',
        args: ['3', '99999', '99999', 'top-left'] });
      const floored = canvas.places.get(3);
      check('a top left drag stops at the minimum',
        floored.width === canvas.CANVAS.minSize
        && floored.height === canvas.CANVAS.minSize);
      check('and stops sliding there too',
        floored.x + floored.width === start.x + start.width
        && floored.y + floored.height === start.y + start.height);
    }

    /* A resize cannot go to nothing: a rectangle too small to take hold of is
       one that cannot be grown again. */
    emit({ type: 'shell.command',
      command: 'layout.resize.delta', args: ['3', '-99999', '-99999'] });
    const tiny = canvas.places.get(3);
    check('and never below the minimum',
      tiny.width === canvas.CANVAS.minSize
      && tiny.height === canvas.CANVAS.minSize);

    /* Mod4+r fills the screen without going fullscreen. Checked at 0.5 like
       everything else in this block: the size is in world units, so at half
       zoom a screen-filling window is twice the screen wide on the plane, and
       a missing division would be invisible at 1.0. */
    const filling = { ...canvas.viewport(workspace) };
    const host = globalThis.__shell.outputs.get(S_NAME);
    const screen = host.windowsEl.getBoundingClientRect();
    const area = canvas.area(host);
    /* Where the gaps begin, which is the area's own edge here: without smart
       gaps in play the area already carries the whole of it, so the follow
       margin on top is zero. */
    const gap = area.x + canvas.followMargin(area);
    check('and the follow margin adds nothing to an area that has the gap',
      canvas.followMargin(area) === 0 && gap > 0);
    emit({ type: 'shell.command', command: 'canvas.fill', args: [] });
    const filled = canvas.places.get(3);
    check('canvas.fill sizes the focused window to the screen, less the gaps',
      near(filled.width, (screen.width - gap * 2) / filling.zoom)
      && near(filled.height, (screen.height - gap * 2) / filling.zoom));
    /* Drawn where the gap ends: the projection puts area.x in front of the
       place, so the place carries the difference between the two. */
    check('and starts where the gaps do',
      near(filled.x * filling.zoom + area.x - filling.x * filling.zoom, gap)
      && near(filled.y * filling.zoom + area.y - filling.y * filling.zoom, gap));
    check('and moves the view not at all: it is a resize, not a pan',
      near(canvas.viewport(workspace).x, filling.x)
      && near(canvas.viewport(workspace).y, filling.y)
      && canvas.viewport(workspace).zoom === filling.zoom);
    check('and the window is not fullscreen',
      globalThis.__shell.fullscreenOnForTest(workspace) !== 3);

    /* Dragging the desktop moves the view the other way: the plane follows the
       hand, rather than sliding out from under it. */
    const view = { ...canvas.viewport(workspace) };
    emit({ type: 'shell.command',
      command: 'canvas.pan.delta', args: ['120', '40'] });
    const panned = canvas.viewport(workspace);
    check('dragging the desktop pans the plane with the hand',
      panned.x === view.x - 120 / zoom && panned.y === view.y - 40 / zoom);

    /* And every window on the plane moves with it rather than easing after it.
       A pan moves all of them, so none carries the dragged window's own class
       — the container says it for the lot, and only while the hand is down. */
    const out = globalThis.__shell.outputs.get(globalThis.__shell.activeOutput);
    check('a pan drag draws the plane without its animations',
      out.windowsEl.classList.contains('gesture'));
    emit({ type: 'shell.command', command: 'layout.drag.end', args: [] });
    check('and the release puts the animations back',
      !out.windowsEl.classList.contains('gesture'));

    emit({ type: 'shell.command', command: 'canvas.home', args: [] });
    emit({ type: 'view.focused', id: 4 });
  }

  {
    /* A client's minimum size scales with the picture.
     *
     * addView puts the minimum on the element so flexbox enforces it, which is
     * right in a layout made of flexboxes and wrong in one that draws a window
     * smaller than it is: `min-width` is in drawn pixels and beats `width`, so
     * an unscaled minimum stops the element shrinking partway through a zoom
     * out. reportGeometry then divides the measured size by the scale and asks
     * the compositor to make the *client* bigger — so zooming out grows every
     * client instead of shrinking its picture, and a click lands where the
     * window is laid out rather than where it is drawn. Chrome shows it first,
     * having the largest minimum of anything most people run. */
    const workspace = globalThis.__shell.workspaceOfForTest(1);
    emit({ type: 'view.added', id: 35, title: 'chrome', app_id: 'chrome',
      output: S_NAME, min_width: 500, min_height: 400, floating: false,
      width: 900, height: 700 });
    const view = globalThis.__shell.views.get(35);
    check('the client named a minimum size',
      view.minWidth === 500 && view.minHeight === 400);

    emit({ type: 'view.focused', id: 35 });
    emit({ type: 'shell.command', command: 'canvas.zoom', args: ['0.5'] });
    const zoom = canvas.viewport(workspace).zoom;
    check('and the drawn minimum comes down with the zoom',
      zoom === 0.5
      && view.el.style.minWidth === `${Math.round(500 * zoom)}px`
      && view.el.style.minHeight === `${Math.round(400 * zoom)}px`);

    /* The place is the size the client is *asked* to be, so it is the one
       thing that must never go under the client's own minimum — a window drawn
       at a size it refused has a picture and an idea of itself that disagree. */
    emit({ type: 'shell.command',
      command: 'layout.resize.delta', args: ['35', '-9999', '-9999'] });
    const place = canvas.places.get(35);
    check('and the place never goes below what the client accepts',
      place.width === 500 && place.height === 400);

    /* Leaving the layout hands the unscaled minimum back, or a window that had
       been zoomed out arrives in a tiling column able to shrink to a quarter of
       what the client accepts. */
    /* Through `layout.model` rather than a `config` message: a config without
       a `rules` key clears the window rules, and the block below needs the one
       that floats its dialog. */
    emit({ type: 'shell.command', command: 'layout.model', args: ['tiling'] });
    check('and leaving the canvas restores the client\'s own minimum',
      view.el.style.minWidth === '500px'
      && view.el.style.minHeight === '400px');
    emit({ type: 'shell.command', command: 'layout.model', args: ['canvas'] });

    emit({ type: 'view.removed', id: 35 });
    emit({ type: 'shell.command', command: 'canvas.home', args: [] });
    emit({ type: 'view.focused', id: 4 });
  }

  {
    /* A floating window is on the plane like everything else.
     *
     * Solar and the matrix leave floating windows out, because a dialog floats
     * precisely so that it will not be tiled. A plane is not a division of
     * space and nothing on it is tiled, so there is nothing for that argument
     * to say here — and leaving them out is not neutral: relayoutAll writes a
     * floating window's rect straight onto the element in screen coordinates,
     * so one left off the plane sits still while everything around it pans.
     * Which windows the compositor floats is not visible to the person at the
     * screen, so it arrives as "this one window ignores me". */
    const workspace = globalThis.__shell.workspaceOfForTest(1);
    /* The view as it stands *before* the window arrives, because that is the
       one its place is worked out against — focus follows the new window a
       moment later, and reading the viewport afterwards would be comparing the
       rect against a plane that has since moved under it. */
    const opened = { ...canvas.viewport(workspace) };
    emit({ type: 'view.added', id: 34, title: 'dialogy', app_id: 'dialogy',
      output: S_NAME, min_width: 0, min_height: 0, floating: false,
      width: 300, height: 200 });
    check('the harness floated it, as its rule says',
      globalThis.__shell.floatingForTest(34) !== null);
    const place = canvas.places.get(34);
    check('and a floating window is given a place on the plane',
      place !== undefined);

    /* At the rect it was told to open at, rather than wherever a new window
       would go: a rule that says where an application opens still decides. */
    const rule = globalThis.__shell.floatingForTest(34);
    const area = canvas.area(globalThis.__shell.outputs.get(S_NAME));
    check('at the rect it was opened with, not in the middle of the screen',
      Math.abs(place.x - (opened.x + rule.x - area.x)) <= 1
      && Math.abs(place.y - (opened.y + rule.y - area.y)) <= 1
      && place.width === rule.width && place.height === rule.height);

    const before = globalThis.__shell.views.get(34).el.style.left;
    emit({ type: 'shell.command', command: 'canvas.pan', args: ['right'] });
    const after = globalThis.__shell.views.get(34).el.style.left;
    check('and it pans with the plane rather than staying on the screen',
      before !== '' && after !== '' && before !== after);

    emit({ type: 'view.removed', id: 34 });
    emit({ type: 'shell.command', command: 'canvas.home', args: [] });
    emit({ type: 'view.focused', id: 4 });
  }

  {
    /* A dialog opens on the window it belongs to.
     *
     * The rectangle a dialog arrives with is chosen to centre it on the
     * *screen*, which is right wherever the window it belongs to is also on
     * the screen. On a plane with no edges the parent can be anywhere, and the
     * dialog would open in the middle of the view attached to nothing while
     * the window that raised it sat off to one side. The compositor knows
     * whose dialog it is — it reads the same parent link to decide the window
     * floats at all — and now says so. */
    const workspace = globalThis.__shell.workspaceOfForTest(1);
    const host = canvas.places.get(2);
    /* Put the parent somewhere the view is definitely not centred on, and put
       it back afterwards — the blocks below read this window's place and a
       test that moves the furniture should move it back. */
    const wasAt = { x: host.x, y: host.y };
    host.x = 6000;
    host.y = 4000;

    emit({ type: 'view.added', id: 36, title: 'save as', app_id: 'dialogy',
      output: S_NAME, min_width: 0, min_height: 0, floating: false,
      parent: 2, width: 300, height: 200 });
    const dialog = canvas.places.get(36);
    check('a dialog is placed on its parent, not in the middle of the view',
      dialog !== undefined
      && Math.abs((dialog.x + dialog.width / 2)
        - (host.x + host.width / 2)) <= 1
      && Math.abs((dialog.y + dialog.height / 2)
        - (host.y + host.height / 2)) <= 1);
    check('and keeps the size it was opened at',
      dialog.width === 300 && dialog.height === 200);

    /* A dialog whose parent the compositor could not name is not a dialog as
       far as this is concerned, and falls back to the rect it came with.
       Against the view as it stands *before* it arrives, which is the one its
       place is worked out from — focus follows it a moment later. */
    const opened = { ...canvas.viewport(workspace) };
    emit({ type: 'view.added', id: 37, title: 'orphan', app_id: 'dialogy',
      output: S_NAME, min_width: 0, min_height: 0, floating: false,
      width: 300, height: 200 });
    const orphan = canvas.places.get(37);
    const rule = globalThis.__shell.floatingForTest(37);
    const area = canvas.area(globalThis.__shell.outputs.get(S_NAME));
    check('and one with no parent still opens where it was told to',
      orphan !== undefined
      && Math.abs(orphan.x - (opened.x + rule.x - area.x)) <= 1
      && Math.abs(orphan.y - (opened.y + rule.y - area.y)) <= 1);

    /* A parent whose client refused to be as small as it was asked to be.
     *
     * The compositor raises a configure to the client's minimum rather than
     * sending a request it knows will be refused, and said nothing about it —
     * so the shell held a rectangle for a window that is a different size, and
     * a dialog centred on that rectangle came out half the difference off.
     * Which is exactly how this was found. */
    const asked = { width: host.width, height: host.height };
    emit({ type: 'view.configured', id: 2,
      width: asked.width + 400, height: asked.height + 200 });
    const corrected = canvas.places.get(2);
    check('the place takes the size the client was actually given',
      corrected.width === asked.width + 400
      && corrected.height === asked.height + 200);
    check('and the client\'s minimum with it, on the axis that was raised',
      globalThis.__shell.views.get(2).minWidth === corrected.width
      && globalThis.__shell.views.get(2).minHeight === corrected.height);

    emit({ type: 'view.added', id: 39, title: 'save', app_id: 'dialogy',
      output: S_NAME, min_width: 0, min_height: 0, floating: false,
      parent: 2, width: 300, height: 200 });
    const onCorrected = canvas.places.get(39);
    check('so a dialog centres on the window that is really there',
      Math.abs((onCorrected.x + onCorrected.width / 2)
        - (corrected.x + corrected.width / 2)) <= 1
      && Math.abs((onCorrected.y + onCorrected.height / 2)
        - (corrected.y + corrected.height / 2)) <= 1);
    emit({ type: 'view.removed', id: 39 });

    /* And a dialog told whose it is *after* it has opened, which is what a
       portal file chooser is: another process's window, parented over
       xdg-foreign once an export and an import have gone round, long after it
       mapped. Until that message it is a window belonging to nothing, and the
       canvas has already put it in the middle of the view. */
    emit({ type: 'view.added', id: 38, title: 'open file', app_id: 'portal',
      output: S_NAME, min_width: 0, min_height: 0, floating: false,
      width: 300, height: 200 });
    const stray = { ...canvas.places.get(38) };
    check('a dialog with no parent yet is placed somewhere of its own',
      Math.abs((stray.x + stray.width / 2)
        - (host.x + host.width / 2)) > 1);

    emit({ type: 'view.parent', id: 38, parent: 2 });
    const settled = canvas.places.get(38);
    check('and moves onto its parent once it is named',
      Math.abs((settled.x + settled.width / 2)
        - (host.x + host.width / 2)) <= 1
      && Math.abs((settled.y + settled.height / 2)
        - (host.y + host.height / 2)) <= 1);

    /* But not a window someone has already dragged: a late message from a
       client does not get to undo a placement a person made. */
    emit({ type: 'shell.command',
      command: 'layout.move.delta', args: ['38', '300', '150'] });
    const dragged = { ...canvas.places.get(38) };
    emit({ type: 'view.parent', id: 38, parent: 2 });
    check('a dialog the user has moved stays where they put it',
      canvas.places.get(38).x === dragged.x
      && canvas.places.get(38).y === dragged.y);

    emit({ type: 'view.removed', id: 36 });
    emit({ type: 'view.removed', id: 37 });
    emit({ type: 'view.removed', id: 38 });
    host.x = wasAt.x;
    host.y = wasAt.y;
    emit({ type: 'view.focused', id: 4 });
  }

  {
    /* A window sent to another workspace lands where it looked like it was.
     *
     * Each plane's coordinates are its own — nothing relates workspace 1's
     * origin to workspace 7's — so carrying the numbers across names a
     * different place. Both ways that fails are worse than they sound: the
     * window arrives off the screen and sending it away looks like losing it,
     * and then focus follows it into view and drags the whole destination
     * plane across to find it, so the windows already there are the ones that
     * vanish. Sending one window away moved everything.
     *
     * What crosses is the position on the *screen*: the offset it had from the
     * corner of its old view, it has from the corner of the new one. */
    const from = globalThis.__shell.workspaceOfForTest(1);
    const to = 7;
    const canvasView = canvas.viewport(to);
    canvasView.x = 4000;
    canvasView.y = 1500;

    /* Focus first, then read the view: focusing a window pans the plane to
       bring it in, so a snapshot taken before would be of a view the move no
       longer happens from. */
    emit({ type: 'view.focused', id: 2 });
    const source = { ...canvas.viewport(from) };
    const before = { ...canvas.places.get(2) };
    const offset = {
      x: (before.x - source.x) * source.zoom,
      y: (before.y - source.y) * source.zoom,
    };

    emit({ type: 'shell.command', command: 'workspace.move',
      args: [String(to)] });
    check('the window went to the other workspace',
      globalThis.__shell.workspaceOfForTest(2) === to);

    const after = canvas.places.get(2);
    const target = canvas.viewport(to);
    check('and its place is rewritten for the plane it arrived on',
      after.x !== before.x);
    check('keeping the offset it had from the corner of the view',
      Math.abs((after.x - target.x) * target.zoom - offset.x) <= 1
      && Math.abs((after.y - target.y) * target.zoom - offset.y) <= 1);

    /* Which is the whole point: it is already in sight, so nothing has to pan
       to find it and the windows already on that plane stay where they are. */
    const settled = { ...canvas.viewport(to) };
    emit({ type: 'view.focused', id: 2 });
    check('so following it moves the destination plane not at all',
      canvas.viewport(to).x === settled.x
      && canvas.viewport(to).y === settled.y);

    emit({ type: 'shell.command', command: 'workspace.move',
      args: [String(from)] });
    emit({ type: 'view.focused', id: 4 });
  }

  {
    /* Surviving a reload.
     *
     * A reload is a new page: both maps come back empty and every window is
     * replayed. The plane *is* the layout here, so losing it loses more than a
     * reload costs any other model — hence a place in the session file, keyed
     * by application as the floating rects are, claimed as the windows return.
     */
    const saved = globalThis.__shell.sessionForTest.serialise();
    check('the session file carries the plane',
      Array.isArray(saved.canvas?.places) && saved.canvas.places.length >= 4);
    check('with an application on each place, which is what claims it',
      saved.canvas.places.every((p) => typeof p.app === 'string' && p.app
        && Number.isFinite(p.x) && Number.isFinite(p.y)
        && p.width > 0 && p.height > 0));
    check('and where each plane was being looked at from',
      saved.canvas.viewports !== undefined
      && Object.keys(saved.canvas.viewports).length > 0);

    /* And back the other way: a replayed window takes the place its
       application left rather than being seeded in the middle. */
    const workspace = globalThis.__shell.workspaceOfForTest(1);
    canvas.restore({ places: [{ app: 'returning', workspace,
      x: 4321, y: 1234, width: 640, height: 480 }], viewports: {} });
    check('a saved place waits to be claimed', canvas.slots.length === 1);

    emit({ type: 'view.added', id: 32, title: 'returning',
      app_id: 'returning', output: S_NAME, min_width: 0, min_height: 0,
      floating: false, width: 800, height: 600, replay: true });
    const back = canvas.places.get(32);
    check('and a window coming back lands on it',
      back?.x === 4321 && back?.y === 1234
      && back?.width === 640 && back?.height === 480);
    check('which takes the place out of the list', canvas.slots.length === 0);

    /* A place nothing came back for is dropped rather than handed to whatever
       opens next. */
    canvas.restore({ places: [{ app: 'never', workspace,
      x: 10, y: 10, width: 100, height: 100 }], viewports: {} });
    canvas.drop();
    emit({ type: 'view.added', id: 33, title: 'later', app_id: 'later',
      output: S_NAME, min_width: 0, min_height: 0, floating: false,
      width: 800, height: 600 });
    const later = canvas.places.get(33);
    check('an unclaimed place is not given to a later window',
      later !== undefined && !(later.x === 10 && later.y === 10));

    /* The viewport comes back too, so a reload does not scroll the plane back
       to where it started. */
    canvas.restore({ places: [], viewports: { [workspace]: {
      x: 250, y: 125, zoom: 0.5 } } });
    const view = canvas.viewport(workspace);
    check('and the view is where it was left',
      view.x === 250 && view.y === 125 && view.zoom === 0.5);

    emit({ type: 'view.removed', id: 32 });
    emit({ type: 'view.removed', id: 33 });
    emit({ type: 'shell.command', command: 'canvas.home', args: [] });
  }

  {
    /* Leaving the layout has to undo it, for the same reason solar and the
       matrix do: a window still carrying a place would be positioned in the
       middle of a tiling column. The places themselves survive on purpose —
       coming back should find the plane as it was left. */
    const view = globalThis.__shell.views.get(2);
    check('the canvas positions a window absolutely',
      view.el.classList.contains('plane') && view.el.style.left !== '');
    const kept = { ...canvas.places.get(2) };
    emit({ type: 'config', layout: 'tiling' });
    check('and leaving it clears that off again',
      view.el.style.left === '' && view.el.style.top === ''
      && !view.el.classList.contains('plane') && view.el.hidden === false);
    check('but the plane remembers where everything was',
      canvas.places.get(2).x === kept.x && canvas.places.get(2).y === kept.y);
    emit({ type: 'config', layout: 'canvas' });
    check('and going back puts it back there',
      canvas.places.get(2).x === kept.x);
  }

  const laidOut = new Set(sent.filter((m) => m.type === 'view.layout')
    .map((m) => m.id).filter((id) => id <= 4));
  check('every window still reachable', laidOut.size === 4);
} else {
  /* Solar.
   *
   * The only layout here whose rectangles are arithmetic rather than flexbox,
   * which is exactly the part a stubbed DOM can check and the part it usually
   * cannot: getBoundingClientRect returns a fixed number, so what
   * reportGeometry sends under this harness is fiction — but
   * recalculateSolarLayout() is a pure function of (ids, sun, area) and can be
   * handed a synthetic output and asked what it produced. Where the rectangles
   * land on a real screen is tests/layout.test.js, which needs one. */
  const solar = globalThis.__shell.solarForTest;
  const AREA = { x: 0, y: 0, width: 1920, height: 1050 };
  const place = (ids, sun) =>
    solar.placements({ ids, sun, area: AREA }).here;
  const by = (list, id) => list.find((p) => p.id === id);

  {
    const one = place([1], 1);
    check('one window is the whole system', one.length === 1);
    const sun = one[0];
    check('and it is the sun', sun.tier === 'sun');

    /* Sixty per cent of the area, at the area's aspect ratio: the square root
       on each axis is what makes the product come out at the fraction asked
       for rather than at its square. Two pixels of slack for the rounding on
       each side. */
    const share = (sun.width * sun.height) / (AREA.width * AREA.height);
    check('the sun takes the share of the screen it is meant to',
      Math.abs(share - solar.SOLAR.sunArea) < 0.005);
    check('at the output-s aspect ratio', Math.abs(
      (sun.width / sun.height) - (AREA.width / AREA.height)) < 0.01);
    check('centred', Math.abs((sun.x + sun.width / 2) - AREA.width / 2) <= 1
      && Math.abs((sun.y + sun.height / 2) - AREA.height / 2) <= 1);
    check('drawn at full size and fully opaque',
      sun.scale === 1 && sun.opacity === 1);
    /* The compositor gives the shell two z-bands and this is how the model
       reaches the top one — without it the window being typed into is behind
       its own orbits. */
    check('and lifted above its orbits', sun.lift === true);
  }

  {
    /* On screen by construction rather than by clamping: the projection is
       onto the boundary of a rectangle inset by the window's own size, so
       there is no angle at which anything can leave the output. This is the
       property that makes the clamping code that would otherwise be needed
       unnecessary, so it is worth checking at every count. */
    let escaped = null;
    for (let n = 1; n <= 30 && escaped === null; n++) {
      const ids = Array.from({ length: n }, (_, i) => i + 1);
      for (const p of place(ids, 1)) {
        const w = p.width * p.scale;
        const h = p.height * p.scale;
        if (p.x < AREA.x || p.y < AREA.y
          || p.x + w > AREA.x + AREA.width + 1
          || p.y + h > AREA.y + AREA.height + 1) escaped = `${n}: ${p.id}`;
      }
    }
    check('no window ever leaves the output, at any count', escaped === null);
  }

  {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    const all = place(ids, 1);
    check('every window is placed', all.length === ids.length);
    check('exactly one sun',
      all.filter((p) => p.tier === 'sun').length === 1);

    const inner = all.filter((p) => p.tier === 'inner');
    const outer = all.filter((p) => p.tier === 'outer');
    check('the inner orbit fills before the outer one',
      inner.length === solar.SOLAR.innerSlots.length);
    check('and the rest go cold', outer.length === ids.length - 1 - inner.length);

    check('a cold window is drawn small',
      outer.every((p) => p.scale === solar.SOLAR.outerScale));
    /* Drawn small, not made small. A focus change reshuffles every orbit, so
       giving a cold client a genuinely smaller rectangle would reconfigure
       half the workspace several times a second. */
    check('but is not itself resized',
      outer.every((p) => p.width === inner[0].width));
    check('the tiers are dimmed apart',
      inner.every((p) => p.opacity === solar.SOLAR.opacity.inner)
      && outer.every((p) => p.opacity === solar.SOLAR.opacity.outer));
    check('and nothing but the sun is lifted',
      all.filter((p) => p.lift).length === 1);
  }

  {
    /* Fixed slots, not redistribution. Opening a third window must leave the
       first two exactly where they were: a layout in which everything shifts
       whenever anything opens is one you cannot build any habit around. */
    const three = place([1, 2, 3], 1);
    const four = place([1, 2, 3, 4], 1);
    check('opening a window does not move the ones already there',
      [1, 2, 3].every((id) => {
        const a = by(three, id);
        const b = by(four, id);
        return a.x === b.x && a.y === b.y;
      }));

    /* Focusing a satellite swaps it with the sun and leaves everything else
       alone, which is the other half of the same property. */
    const focusedTwo = place([1, 2, 3, 4], 2);
    check('and focusing a satellite swaps only it and the sun',
      by(focusedTwo, 2).tier === 'sun'
      && by(focusedTwo, 1).x === by(four, 2).x
      && by(focusedTwo, 3).x === by(four, 3).x);
  }

  {
    /* An empty area is the case a monitor being reconfigured goes through, and
       a NaN written into a style there loses the window for good. */
    check('a degenerate output places nothing rather than placing nonsense',
      solar.placements({ ids: [1, 2], sun: 1,
        area: { x: 0, y: 0, width: 0, height: 0 } }).here.length === 0);
    check('and every coordinate is a real number',
      place([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 1)
        .every((p) => [p.x, p.y, p.width, p.height].every(Number.isFinite)));
  }

  /* --- orbit placement across window counts -------------------------------
   *
   * The cases above pin the sun alone and a full inner orbit spilling cold.
   * These pin the counts in between as structure rather than as pixels:
   * which tier each window is in, which slot it sits in, and that the
   * arithmetic's one promise — nothing ever leaves the output — holds where
   * the sizes are small enough for rounding to matter. */

  const inside = (p, a) => p.x >= a.x && p.y >= a.y
    && p.x + p.width * p.scale <= a.x + a.width + 0.6
    && p.y + p.height * p.scale <= a.y + a.height + 0.6;
  const tierOf = (list, id) => by(list, id)?.tier;
  const centre = { cx: AREA.x + AREA.width / 2, cy: AREA.y + AREA.height / 2 };
  /* The drawn centre a placement reports, which is what ray-cast focus
   * scores against — the centre of what is on screen, not of the client's
   * rectangle on a scaled tier. */
  const rel = (p) => ({ dx: p.cx - centre.cx, dy: p.cy - centre.cy });

  {
    /* Two windows: a sun and a single satellite at the first inner slot,
     * 45 degrees — down and to the right, the bottom-right corner. No
     * redistribution to balance the pair: the slot table is the table. */
    const two = place([1, 2], 1);
    check('two windows are a sun and one satellite', two.length === 2
      && tierOf(two, 1) === 'sun' && tierOf(two, 2) === 'inner');
    const sat = by(two, 2);
    const d = rel(sat);
    check('and the satellite sits at the first slot, down-right',
      d.dx > 0 && d.dy > 0);
    check('at a corner, so both offsets reach their inset edge',
      Math.abs(rel(sat).dx) > 0.9 * (AREA.width - sat.width) / 2 * solar.SOLAR.innerClearance
      && Math.abs(rel(sat).dy) > 0.9 * (AREA.height - sat.height) / 2 * solar.SOLAR.innerClearance);
    check('drawn at full size', sat.scale === 1 && sat.lift === false);
    check('and the sun stays centred with its satellite out',
      Math.abs(by(two, 1).cx - centre.cx) <= 1
      && Math.abs(by(two, 1).cy - centre.cy) <= 1);
  }

  {
    /* Three windows: the first two satellites take the first two slots —
     * bottom-right (45) then top-right (315) — directly above one another on
     * the right-hand side. */
    const three = place([1, 2, 3], 1);
    check('three windows are a sun and two satellites',
      three.length === 3
      && three.filter((p) => p.tier === 'inner').length === 2);
    const [a, b] = [by(three, 2), by(three, 3)];
    check('the satellites stack on the right, first below the sun',
      rel(a).dx > 0 && rel(a).dy > 0 && rel(b).dx > 0 && rel(b).dy < 0
      && a.cx === b.cx);
    check('and above it at the same distance out',
      Math.abs(Math.abs(rel(a).dy) - Math.abs(rel(b).dy)) <= 2);
  }

  {
    /* Seven windows: six satellites fill the four corners first, then the
     * right and left edges — the top slot (270) is still empty, because the
     * bar is there. Every satellite is a distinct slot, and none repeats the
     * sun's rectangle. */
    const seven = place([1, 2, 3, 4, 5, 6, 7], 1);
    const sats = seven.filter((p) => p.tier === 'inner');
    check('seven windows are a sun and six inner satellites',
      seven.length === 7 && sats.length === 6);
    check('in six distinct slots', new Set(sats.map((p) => `${p.x},${p.y}`)).size === 6);
    const signs = sats.map((p) => `${Math.sign(rel(p).dx)},${Math.sign(rel(p).dy)}`);
    check('the four corners come first',
      signs.slice(0, 4).join(' ') === '1,1 1,-1 -1,1 -1,-1');
    check('then the right and left edges, level with the sun',
      rel(by(seven, 6)).dy === 0 || Math.abs(rel(by(seven, 6)).dy) <= 1);
    check('neither edge satellite is above the centre',
      rel(by(seven, 6)).dx > 0 && rel(by(seven, 7)).dx < 0
      && Math.abs(rel(by(seven, 7)).dy) <= 1);
    /* All six share one size: the satellite size is ρ of the sun and does
     * not depend on the slot. */
    check('and every satellite is the same size',
      new Set(sats.map((p) => `${p.width}x${p.height}`)).size === 1);
    check('at ρ of the sun, within rounding',
      Math.abs(sats[0].width - solar.SOLAR.innerRatio * by(seven, 1).width) <= 1
      && Math.abs(sats[0].height - solar.SOLAR.innerRatio * by(seven, 1).height) <= 1);
  }

  {
    /* Focus change re-centering, through the pure kernel and through the
     * shell. Focusing a satellite promotes it to the sun's rectangle; the
     * old sun re-enters the order at the head, so it takes the first
     * satellite slot, and the windows after the swap point do not move. */
    const before = place([1, 2, 3, 4, 5, 6, 7], 1);
    const after = place([1, 2, 3, 4, 5, 6, 7], 3);
    check('focusing a satellite makes it the sun',
      tierOf(after, 3) === 'sun' && by(after, 3).x === by(before, 1).x
      && by(after, 3).y === by(before, 1).y
      && by(after, 3).width === by(before, 1).width);
    /* Removing the new sun from the order and the old sun's slot is the
     * first slot, so the old sun takes it — and the windows that were
     * between them in tree order (2, before 3) step one slot earlier,
     * while the windows after the swap point do not move at all. */
    check('and the old sun takes the first satellite slot',
      tierOf(after, 1) === 'inner' && by(after, 1).x === by(before, 2).x
      && by(after, 1).y === by(before, 2).y);
    check('while the windows after the swap point stay exactly where they were',
      [4, 5, 6, 7].every((id) => by(after, id).x === by(before, id).x
        && by(after, id).y === by(before, id).y));
    check('and there is still exactly one sun, still lifted',
      after.filter((p) => p.tier === 'sun').length === 1
      && after.filter((p) => p.lift).length === 1);

    /* The shell agrees: a view.focused for a satellite re-centres the
     * desktop on it, and focusing back re-centres on the first window.
     * sunOf is the shell's own answer rather than the kernel's, so this
     * checks the wiring and not just the arithmetic. */
    emit({ type: 'view.focused', id: 2 });
    check('focusing a satellite through the shell makes it the sun',
      globalThis.__shell.solarForTest.sunOf(1) === 2);
    const sunView = globalThis.__shell.views.get(2);
    check('and it is drawn as the sun',
      sunView?.solar?.tier === 'sun' && sunView?.solar?.lift === true);
    emit({ type: 'view.focused', id: 1 });
    check('and focusing the first window re-centres on it again',
      globalThis.__shell.solarForTest.sunOf(1) === 1);
  }

  {
    /* Window close reflow. Closing a satellite frees its slot and the
     * satellites after it step one slot earlier in the table — the windows
     * before it do not move, and the sun does not move. Closing the sun
     * re-centres the system on the next window rather than leaving a hole
     * at the centre with no sun at all. */
    const seven = place([1, 2, 3, 4, 5, 6, 7], 1);
    const six = place([1, 2, 4, 5, 6, 7], 1);
    check('closing a satellite leaves the sun and earlier satellites put',
      by(six, 1).x === by(seven, 1).x && by(six, 1).y === by(seven, 1).y
      && by(six, 2).x === by(seven, 2).x && by(six, 2).y === by(seven, 2).y);
    check('and the satellites after it step into the freed slot',
      by(six, 4).x === by(seven, 3).x && by(six, 4).y === by(seven, 3).y
      && by(six, 5).x === by(seven, 4).x && by(six, 5).y === by(seven, 4).y);
    check('with no window placed twice and none lost',
      six.length === 6 && new Set(six.map((p) => p.id)).size === 6
      && new Set(six.map((p) => `${p.x},${p.y}`)).size === 6);

    const withoutSun = place([2, 3, 4], 2);
    check('closing the sun re-centres on the next window',
      tierOf(withoutSun, 2) === 'sun'
      && by(withoutSun, 2).x === by(seven, 1).x
      && by(withoutSun, 2).y === by(seven, 1).y);

    /* Through the shell: closing the sun reflows the rest, the closed
     * window is forgotten, and the desktop still has a centre. A fresh
     * window (910) is used rather than one of the harness's own four: it is
     * focused so it is the sun when it closes — the case with no remembered
     * centre to fall back on — and closing it leaves the harness tree, and
     * therefore every later section, exactly as it found them. */
    emit({ type: 'view.added', id: 910, title: 'close-me', app_id: 'closer2',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      width: 800, height: 600 });
    emit({ type: 'view.focused', id: 910 });
    const touched = sent.length;
    emit({ type: 'view.removed', id: 910 });
    check('closing the sun through the shell drops it from the system',
      !globalThis.__shell.views.has(910));
    check('and the workspace still has a centre',
      [1, 2, 3, 4].includes(globalThis.__shell.solarForTest.sunOf(1)));
    check('and the survivors are laid out again',
      /* Under the stubbed DOM every element measures the same fixed rect, so
       * reportGeometry only re-sends the window whose rect actually changed
       * — the new sun. The satellites' reflow onto their new slots is the
       * kernel case above; here the shell-level facts are that the
       * survivors still carry solar tiers and the new sun was laid out. */
      sent.slice(touched).some((m) => m.type === 'view.layout'
        && globalThis.__shell.solarForTest.sunOf(1) === m.id)
      && [1, 2, 3, 4].every((id) => globalThis.__shell.views.get(id)?.solar?.tier != null));
    emit({ type: 'view.focused', id: 1 });
    check('and focus is back on the first window afterwards',
      globalThis.__shell.solarForTest.sunOf(1) === 1);
  }

  {
    /* A very small work area. The projection promises containment by
     * construction at every size, and the sizes that break a promise made
     * of rounding are the small ones: a 1px-wide area rounds a satellite's
     * size to zero, and a window placed for a zero-size rectangle but then
     * clamped to 1px starts entirely off the output. The sun is clamped
     * the same way and must stay inside too. */
    const tinyAreas = [
      { x: 0, y: 0, width: 1, height: 1 },
      { x: 0, y: 0, width: 1, height: 1050 },
      { x: 0, y: 0, width: 1920, height: 1 },
      { x: 0, y: 0, width: 2, height: 2 },
      { x: 0, y: 0, width: 3, height: 3 },
      { x: 0, y: 0, width: 320, height: 200 },
      { x: 100, y: 50, width: 20, height: 15 },
    ];
    for (const area of tinyAreas) {
      const ids = [1, 2, 3, 4, 5, 6, 7];
      const placed = solar.placements({ ids, sun: 1, area }).here;
      check(`no window leaves a ${area.width}x${area.height} area`,
        placed.length === ids.length && placed.every((p) => inside(p, area)));
      check(`and every rect on a ${area.width}x${area.height} area is positive`,
        placed.every((p) => p.width >= 1 && p.height >= 1
          && Number.isInteger(p.x) && Number.isInteger(p.y)));
    }
    /* The sun itself on a 1px area: clamped to 1x1, at the area's corner,
     * not pushed a pixel past it by the centring arithmetic. */
    const onePxSun = solar.placements({ ids: [1], sun: 1,
      area: { x: 0, y: 0, width: 1, height: 1 } }).here[0];
    check('the sun on a 1px area is 1x1 inside it',
      onePxSun.width === 1 && onePxSun.height === 1
      && onePxSun.x === 0 && onePxSun.y === 0);
  }

  /* --- driven through the shell, rather than called --- */

  const root = () => globalThis.__shell.workspaces.get(1);
  const shape = () => JSON.stringify(root());

  {
    const before = shape();
    emit({ type: 'shell.command', command: 'solar.spin', args: ['1'] });
    check('spinning leaves the tree alone', shape() === before);

    const rects = () => new Map(sent.filter((m) => m.type === 'view.layout')
      .map((m) => [m.id, `${m.x},${m.y}`]));
    const wasFocused = globalThis.__shell.solarForTest.sunOf(1);
    emit({ type: 'shell.command', command: 'solar.spin', args: ['1'] });
    check('and does not move focus off the sun',
      globalThis.__shell.solarForTest.sunOf(1) === wasFocused);
    check('but does move the satellites', rects().size > 0);
  }

  {
    const mass = solar.SOLAR.sunArea;
    emit({ type: 'shell.command', command: 'solar.mass', args: ['1'] });
    check('the sun can be grown', solar.SOLAR.sunArea > mass);
    emit({ type: 'shell.command', command: 'solar.mass', args: ['-1'] });
    check('and shrunk back', Math.abs(solar.SOLAR.sunArea - mass) < 1e-9);

    /* Bounded at both ends: a sun at the whole output leaves no ring, and one
       at nothing leaves no centre. */
    for (let i = 0; i < 40; i++) {
      emit({ type: 'shell.command', command: 'solar.mass', args: ['1'] });
    }
    check('and cannot be grown past its limit',
      solar.SOLAR.sunArea === solar.SOLAR.sunAreaMax);
    for (let i = 0; i < 40; i++) {
      emit({ type: 'shell.command', command: 'solar.mass', args: ['-1'] });
    }
    check('nor shrunk past it', solar.SOLAR.sunArea === solar.SOLAR.sunAreaMin);
    while (solar.SOLAR.sunArea < mass) {
      emit({ type: 'shell.command', command: 'solar.mass', args: ['1'] });
    }
  }

  {
    /* Ray-cast focus. Under this harness every measured rect is the same fixed
       number, so which window it picks is not a meaningful question — that it
       asks for one at all, and that it never asks for the window it was cast
       from, is. One ray per assertion: emit() replays the focus the shell asks
       for, so the sun has already moved by the time a second one is cast. */
    for (const direction of ['left', 'right', 'up', 'down']) {
      emit({ type: 'view.focused', id: 1 });
      const before = sent.length;
      emit({ type: 'shell.command', command: 'solar.ray', args: [direction] });
      const asked = sent.slice(before).filter((m) => m.type === 'view.focus');
      check(`a ray cast ${direction} asks for a window`, asked.length > 0);
      check(`and ${direction} never lands on the sun it left`,
        asked.every((m) => m.id !== 1));
    }
  }

  {
    /* Every tier's opacity reaches the compositor, because no stylesheet can:
       the frame is the shell's and the contents are a surface it never
       touches. Enough windows to overflow the inner orbit, because until it
       overflows there is no cold tier to dim. */
    const cold = [];
    for (let id = 120; id < 120 + solar.SOLAR.innerSlots.length + 3; id++) {
      cold.push(id);
      emit({ type: 'view.added', id, title: `cold${id}`, app_id: 'cold',
        output: 'DP-1', min_width: 0, min_height: 0, floating: false,
        width: 800, height: 600 });
    }
    const dimmed = sent.filter((m) => m.type === 'view.opacity'
      && m.opacity === solar.SOLAR.opacity.outer);
    check('cold windows are dimmed over IPC', dimmed.length > 0);
    check('and drawn small, which is the whole reason they are not resized',
      sent.filter((m) => m.type === 'view.layout'
        && m.scale === solar.SOLAR.outerScale).length > 0);
    for (const id of cold) emit({ type: 'view.removed', id });
  }

  {
    /* Leaving the layout has to undo it. A window still carrying an orbit's
       left/top would be positioned in the middle of a tiling column, and one
       still at 0.4 would stay dim for the rest of the session. */
    const view = globalThis.__shell.views.get(2);
    emit({ type: 'config', layout: 'tiling' });
    check('leaving solar clears the orbit off a window',
      view.el.style.left === '' && view.el.style.top === ''
      && !view.el.classList.contains('orbit'));
    check('and puts its opacity back',
      sent.filter((m) => m.type === 'view.opacity' && m.id === 2)
        .at(-1)?.opacity === 1);
    emit({ type: 'config', layout: 'solar' });
    check('and coming back rebuilds it', globalThis.__shell.views.get(2)
      .el.classList.contains('orbit'));
  }

  {
    /* layout.model is the runtime switch, and an unknown name must not leave
       the shell in a layout that does not exist. */
    emit({ type: 'shell.command', command: 'layout.model', args: ['nonesuch'] });
    check('an unknown layout name is not adopted',
      globalThis.__shell.LAYOUT_MODES.includes(globalThis.__shell.layoutMode));
    emit({ type: 'shell.command', command: 'layout.model', args: ['solar'] });
    check('and it can be asked for by name',
      globalThis.__shell.layoutMode === 'solar');
  }

  const laidOut = new Set(sent.filter((m) => m.type === 'view.layout')
    .map((m) => m.id).filter((id) => id <= 4));
  check('every window still reachable', laidOut.size === 4);
}

/* Focus crossing outputs at the strip ends moved to tests/shell-layout.test.js. */

/* Scrolling column widths, drag resize, smart gaps and strip clipping moved to tests/shell-layout.test.js. */

/* Workspace border/decoration/float_gaps rules and move FLIP animation moved to tests/shell-layout.test.js. */

if (mode === 'scrolling') {
  /* A three-finger swipe scrolls the strip under the fingers, then settles on
   * whichever column it was left on — without that last step the next relayout
   * would scroll straight back to wherever focus happened to be. */
  const outs = globalThis.__shell.outputs;
  const ws = outs.get(globalThis.__shell.activeOutput).workspace;
  const offsets = globalThis.__shell.scrollOffsets;

  const capture = [...sent].reverse().find((m) => m.type === 'gesture.capture');
  check('the scrolling layout captures live three-finger swipes',
    capture?.gestures?.length === 1
      && capture.gestures[0].kind === 'swipe'
      && capture.gestures[0].fingers === 3);

  emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
  const liveStart = offsets.get(ws) ?? 0;
  emit({ type: 'gesture.begin', kind: 'swipe', fingers: 3 });
  emit({ type: 'gesture.update', kind: 'swipe', dx: -125.5, dy: 0 });
  check('a live swipe tracks fractional screen pixels one for one',
    Math.abs((offsets.get(ws) ?? 0) - (liveStart + 125.5)) < 1e-9);
  emit({ type: 'gesture.update', kind: 'swipe', dx: -200, dy: 0 });
  check('live swipe updates are cumulative rather than compounded',
    Math.abs((offsets.get(ws) ?? 0) - (liveStart + 200)) < 1e-9);
  emit({ type: 'gesture.end', kind: 'swipe', cancelled: true });
  check('a cancelled live swipe restores its starting offset',
    (offsets.get(ws) ?? 0) === liveStart);

  const liveFocus = sent.length;
  emit({ type: 'gesture.begin', kind: 'swipe', fingers: 3 });
  emit({ type: 'gesture.update', kind: 'swipe', dx: -600, dy: 0 });
  emit({ type: 'gesture.end', kind: 'swipe', cancelled: false });
  check('a completed live swipe settles onto a column',
    sent.slice(liveFocus).some((m) => m.type === 'view.focus'));

  emit({ type: 'shell.command', command: 'layout.focus', args: ['first'] });
  const before = offsets.get(ws) ?? 0;

  emit({ type: 'shell.command', command: 'gesture.scroll', args: ['600'] });
  check('a swipe moves the strip', (offsets.get(ws) ?? 0) > before);

  const focusBefore = sent.length;
  emit({ type: 'shell.command', command: 'gesture.settle', args: [] });
  check('and settles onto a column',
    sent.slice(focusBefore).some((m) => m.type === 'view.focus'));

  /* Scrolling left of the first column is not a thing. */
  emit({ type: 'shell.command', command: 'gesture.scroll', args: ['-99999'] });
  check('the strip does not scroll past its start',
    (offsets.get(ws) ?? 0) === 0);
  emit({ type: 'shell.command', command: 'gesture.settle', args: [] });
}

/* Workspace back-toggle, switch fades and thumb-button paging moved to tests/shell-layout.test.js. */

/* The overview draws every window shrunk rather than resizing it: a thumbnail
 * is smaller than many windows' minimum size, so resizing would be refused as
 * often as it was honoured. The compositor is told the real size plus a scale. */
{
  /* Park a window on a workspace no output is displaying. Showing every
     workspace at once is the point of the overview, so it must still be drawn
     — visibility normally follows whether a monitor is showing the workspace,
     and that rule has to be suspended here. */
  const views = globalThis.__shell.views;
  const parked = [...views.keys()][0];
  emit({ type: 'view.focused', id: parked });
  emit({ type: 'shell.command', command: 'workspace.move', args: ['7'] });

  const onScreen = [...globalThis.__shell.outputs.values()]
    .some((o) => o.workspace === 7);
  check('the test parked a window off screen', !onScreen);
  check('and it is hidden while parked', views.get(parked).el.hidden);

  const before = sent.length;
  emit({ type: 'shell.command', command: 'layout.overview', args: [] });

  check('the overview draws a window from an off-screen workspace',
    !views.get(parked).el.hidden);

  const announced = sent.slice(before)
    .find((m) => m.type === 'shell.overview');
  check('the compositor is told to route input to the shell',
    announced?.active === true);

  /* A thumbnail is a picture of a monitor, so it is shaped like one. The grid
     tracks are not: three workspaces across an ultrawide gives tracks nothing
     like the output, and a thumbnail stretched to its track is a monitor drawn
     in the wrong shape. */
  {
    const thumbs = [...globalThis.__shell.overviewThumbs.values()];
    check('the overview has thumbnails to check', thumbs.length > 0);
    const area = { width: 1920, height: 1050 };  // what the stub reports
    const wrong = thumbs.filter((cell) => {
      const width = parseFloat(cell.style.width);
      const height = parseFloat(cell.style.height);
      if (!Number.isFinite(width) || !Number.isFinite(height) || height === 0) {
        return true;
      }
      return Math.abs(width / height - area.width / area.height) > 0.01;
    });
    check('every thumbnail has the output\'s aspect ratio', wrong.length === 0);
  }

  const scaled = sent.slice(before)
    .filter((m) => m.type === 'view.layout' && m.scale !== undefined);
  check('windows are laid out with a scale', scaled.length > 0);
  check('the scale shrinks them',
    scaled.every((m) => m.scale > 0 && m.scale < 1));
  check('and their reported size is the real one, not the shrunken one',
    scaled.every((m) => m.width > 0 && m.height > 0));

  /* Dragging a window from one thumbnail to another moves it to that
     workspace, and leaves the overview open so more can be arranged. */
  {
    const views = globalThis.__shell.views;
    const dragged = [...views.keys()].find((vid) => !views.get(vid).el.hidden);
    if (dragged !== undefined) {
      const el = views.get(dragged).el;
      const listeners = el.listeners.mousedown ?? [];
      const before = globalThis.__shell.workspaceOfForTest(dragged);

      /* Press on the window, release over a different thumbnail. */
      const thumbs = globalThis.__shell.overviewThumbs;
      const [[otherWs, otherCell]] = [...thumbs]
        .filter(([n]) => n !== before);
      otherCell.__rect = { left: 5000, top: 900, width: 100, height: 100 };

      for (const fn of listeners) {
        fn({ preventDefault() {}, stopPropagation() {} });
      }
      for (const fn of windowListeners.mouseup ?? []) {
        fn({ clientX: 5050, clientY: 950 });
      }

      check('dragging a window between thumbnails moves it',
        globalThis.__shell.workspaceOfForTest(dragged) === otherWs);
      check('and the overview stays open for more',
        sent.filter((m) => m.type === 'shell.overview').pop()?.active === true);
    }
  }

  /* A window closing while the overview is up.
   *
   * The overview keeps per-window state — the scale each window is drawn at
   * and the thumbnail bounding it — alongside the window record rather than
   * inside it. Nothing enforces that the two agree, so this closes a window
   * from under the overview and then makes the shell use that state again:
   * every remaining window must still report a shrunken size and a clip, and
   * the closed one must be gone from every structure rather than lingering in
   * one of them. */
  {
    const views = globalThis.__shell.views;
    const visible = [...views.keys()].filter((vid) => !views.get(vid).el.hidden);
    const doomed = visible[visible.length - 1];
    if (doomed !== undefined) {
      const at = sent.length;
      emit({ type: 'view.removed', id: doomed });

      check('closing a window in the overview drops it from the view list',
        !views.has(doomed));
      check('and stops it being laid out',
        !sent.slice(at).some((m) => m.type === 'view.layout' &&
          m.id === doomed));

      /* Structure, not pixels. The survivors are not re-measured here — the
         stub's getBoundingClientRect never changes, so reportGeometry finds
         nothing moved and sends nothing — which is a property of this harness
         and not of the shell. What is worth asserting is that they are still
         overview windows and that nothing of the closed one is left. */
      check('and leaves no overview state behind for it',
        globalThis.__shell.overviewStateForTest(doomed).scale === undefined &&
        globalThis.__shell.overviewStateForTest(doomed).cell === undefined);
      check('the windows left behind are still drawn in the overview',
        visible.filter((vid) => vid !== doomed)
          .every((vid) => !views.get(vid).el.hidden));
      check('and keep the scale the overview gave them',
        visible.filter((vid) => vid !== doomed).every((vid) => {
          const scale = globalThis.__shell.overviewStateForTest(vid).scale;
          return scale > 0 && scale < 1;
        }));
    }
  }

  const exitAt = sent.length;
  emit({ type: 'shell.command', command: 'layout.overview', args: [] });
  check('leaving the overview hands input back',
    sent.slice(exitAt).find((m) => m.type === 'shell.overview')
      ?.active === false);
  check('and drops the scale',
    !sent.slice(exitAt).some((m) => m.type === 'view.layout' &&
      m.scale !== undefined));
}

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
  if (mode === 'tiling') {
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
  emit({ type: 'config', layout: mode, gaps: { inner: 8, outer: 0, smart: false },
    workspaces: [{ workspace: policyWorkspace, output: 'DP-1', layout: 'matrix',
      tiling_mode: 'grid', gaps: { inner: 13, outer: 2, smart: true } }] });
  check('a workspace rule selects its own layout',
    policy.layout(policyWorkspace) === 'matrix');
  check('a workspace rule selects its own tiling mode',
    policy.tiling(policyWorkspace) === 'grid');
  check('workspace gap fields override global gaps',
    policy.edge(policyWorkspace) === 15);
  check('a workspace output becomes its remembered home',
    policy.homes.get(policyWorkspace) === 'DP-1');
  setActiveOutput([...globalThis.__shell.outputs.entries()]
    .find(([, output]) => output.workspace === policyWorkspace)?.[0]);
  emit({ type: 'view.focused', id: 0 });
  handleShellCommand('layout.model', ['canvas']);
  const policySession = globalThis.__shell.sessionForTest.serialise();
  check('runtime workspace layout state is saved in session.json',
    policySession.workspace_state[policyWorkspace].layout === 'canvas');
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

  /* AI usage arrives independently of the two-second machine status sample.
     Credentials never enter this page; only normalized windows and balances
     do. */
  emit({ type: 'config', layout: mode, bar_widgets: [
    { type: 'ai', provider: 'claude' },
    { type: 'ai', provider: 'openai' },
    { type: 'ai', provider: 'openrouter' },
  ] });
  emit({ type: 'ai.usage', usage: [
    { provider: 'claude', primary: 42.5, secondary: 18,
      primary_seconds: 18000, secondary_seconds: 604800,
      primary_reset: '2026-08-26T12:00:00Z' },
    { provider: 'openai', primary: 30, primary_seconds: 604800 },
    { provider: 'openrouter', remaining: 12.75 },
  ] });
  check('Claude usage shows both subscription windows',
    wout.widgetsEls[0].textContent === 'Claude 5h 43% 7d 18%');
  check('OpenAI uses the window duration reported by the account',
    wout.widgetsEls[1].textContent === 'OpenAI 7d 30%');
  check('OpenRouter shows credits left',
    wout.widgetsEls[2].textContent === 'OpenRouter $12.75');
  check('AI reset times stay in the tooltip rather than crowding the bar',
    wout.widgetsEls[0].title.includes('5h resets'));
  let aiBefore = sent.length;
  wout.widgetsEls[1].listeners.click.forEach((fn) =>
    fn({ preventDefault() {}, stopPropagation() {} }));
  check('clicking authenticated OpenAI does not replace its login',
    !sent.slice(aiBefore).some((m) => m.type === 'ai.login'));
  emit({ type: 'ai.usage', usage: [] });
  check('unavailable passive providers collapse while OpenAI offers login',
    wout.widgetsEls[0].textContent === '' &&
    wout.widgetsEls[1].textContent === 'OpenAI sign in' &&
    wout.widgetsEls[2].textContent === '');
  aiBefore = sent.length;
  wout.widgetsEls[1].listeners.click.forEach((fn) =>
    fn({ preventDefault() {}, stopPropagation() {} }));
  check('clicking signed-out OpenAI starts OAuth',
    sent.slice(aiBefore).some((m) => m.type === 'ai.login' && m.provider === 'openai'));
  emit({ type: 'ai.auth', provider: 'openai', state: 'pending',
    url: 'https://auth.openai.com/codex/device', code: 'ABCD-EFGH' });
  check('device OAuth leaves its one-time code visible on the bar',
    wout.widgetsEls[1].textContent === 'OpenAI ABCD-EFGH');
  check('and opens the verification page only after a requested login',
    sent.some((m) => m.type === 'shell.exec' &&
      m.command.includes('https://auth.openai.com/codex/device')));
  emit({ type: 'config', layout: mode });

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
     percentage and opens the profile picker. */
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

    let before = sent.length;
    (el.listeners.click ?? []).forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
    check('clicking it opens the profile picker',
      globalThis.__shell.powerEl.hidden === false);
    check('and names the overlay so it draws over the windows',
      sent.slice(before).some((m) => m.type === 'shell.overlay'));

    /* `powerEl` is only the docking box; the dialog centred inside it —
       `.power-dialog`, the same split renderPowerPicker's own comment
       explains for the reason — is where the rows actually live. */
    const rows = globalThis.__shell.powerEl.children[0]?.children[0]?.children ?? [];
    check('every profile the compositor listed is a row',
      rows.length === 3 && rows[1].children[0].textContent === 'balanced');

    before = sent.length;
    (rows[0].listeners.click ?? []).forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
    check('choosing a row asks the compositor to switch profile',
      sent.slice(before).some((m) => m.type === 'power.profile' &&
        m.profile === 'power-saver'));
    check('and takes the picker down',
      globalThis.__shell.powerEl.hidden === true);

    /* Placement on a two-monitor desk — see the clipboard picker's own
       placement test for why 50%/50% is the wrong centre and what the
       harness can check about the fix instead. `powerEl` is the docking box
       renderPowerPicker sizes and positions from the active output's rect. */
    emit({ type: 'output.layout', outputs: [
      { name: 'DP-1', x: 0, y: 0, width: 2560, height: 1440,
        usable_x: 0, usable_y: 30, usable_width: 2560, usable_height: 1410,
        scale: 1, transform: 'normal', modes: [], enabled: true },
      { name: 'DP-2', x: 2560, y: 0, width: 2560, height: 1440,
        usable_x: 2560, usable_y: 30, usable_width: 2560, usable_height: 1410,
        scale: 1, transform: 'normal', modes: [], enabled: true },
    ] });
    emit({ type: 'shell.command', command: 'output.focus', args: ['DP-2'] });
    (el.listeners.click ?? []).forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
    check('the docking box sits over the active output, not the middle of the page',
      globalThis.__shell.powerEl.style.left === '2560px' &&
      globalThis.__shell.powerEl.style.top === '0px' &&
      globalThis.__shell.powerEl.style.width === '2560px' &&
      globalThis.__shell.powerEl.style.height === '1440px');
    (el.listeners.click ?? []).forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
    emit({ type: 'output.layout', outputs: [
      { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
        usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
        scale: 1, transform: 'normal', modes: [], enabled: true },
    ] });

    emit({ type: 'power.update', batteries: [], on_battery: false,
      lid_closed: false });
    check('and no battery takes the widget off the bar',
      el.textContent === '');
    emit({ type: 'config', layout: mode });
  }

  /* Time remaining and profile descriptions. The battery line is a fact
     about the battery, drawn once above the verbs; the descriptions are
     facts about the choice, drawn on the row. Both are absent when there is
     nothing truthful to say — an unknown duration, a battery UPower declined
     to estimate, a profile name this page has no sentence for. */
  {
    const power = globalThis.__shell.powerForTest;
    /* The em dash the battery line is built around, named as a code point
       rather than copied from power.js: a literal here cannot drift from the
       source only by accident, and one written out as hex digits states what
       the character is without relying on this file and that one sharing an
       encoding. */
    const dash = String.fromCodePoint(0x2014);

    /* The duration formatter, stated exactly: seconds never reach the page,
       a sub-minute remainder rounds up rather than down to nothing, and an
       unknown estimate is empty rather than a guess. */
    check('a duration under an hour is minutes',
      power.duration(45 * 60) === '45m');
    check('and an hour and a quarter is hours and minutes',
      power.duration(2 * 3600 + 15 * 60) === '2h 15m');
    check('and whole hours drop the minutes',
      power.duration(2 * 3600) === '2h');
    check('and a remainder under a minute rounds up, not down to nothing',
      power.duration(30) === '1m');
    check('and no estimate formats as nothing',
      power.duration(undefined) === '' && power.duration(0) === '' &&
        power.duration(-60) === '' && power.duration(NaN) === '');

    check('a discharging battery quotes its time to empty',
      power.text({ percentage: 87, state: 'discharging', time_to_empty: 8100 }) ===
        `87% ${dash} about 2h 15m left`);
    check('a charging battery quotes its time to full',
      power.text({ percentage: 40, state: 'charging', time_to_full: 2700 }) ===
        `40% ${dash} about 45m to full`);
    /* A discharging battery with no estimate draws no line at all — the
       percentage is already on the bar, and a bare `87%` in the picker would
       say nothing but take a row to say it. A charging one still says so: the
       bar shows a bolt or its own glyph for that, but the words are the
       picker's whole job here. */
    check('a battery with no estimate to quote draws no line',
      power.text({ percentage: 87, state: 'discharging' }) === '' &&
        power.text({ percentage: 40, state: 'charging' }) ===
          `40% ${dash} charging`);
    check('a battery with no time to empty does not quote its time to full',
      power.text({ percentage: 87, state: 'discharging', time_to_full: 2700 }) ===
        '');
    check('and no battery, or no percentage, draws no line at all',
      power.text(null) === '' && power.text({ state: 'discharging' }) === '');

    /* The descriptions, stated exactly. A name the daemon defines today gets
       its sentence; a name it does not — a vendor profile, a typo — gets
       nothing rather than a wrong explanation. */
    check('each known profile is explained in one line',
      power.describe('power-saver') === 'Saves battery, at some speed' &&
        power.describe('balanced') === 'A balance of speed and battery' &&
        power.describe('performance') === 'Full speed, uses more battery');
    check('and an unknown profile gets no explanation',
      power.describe('vendor-boost') === '');

    /* The same facts, as drawn. The profile rows carry name and description
       as separate children (the way network.js splits a row), so the name is
       still the row's first child and the description its second; a name
       with no sentence draws no second child at all. The battery line is one
       `.power-time` over the separator, present only when there is an
       estimate to quote. */
    emit({ type: 'power.update',
      batteries: [{ percentage: 87, state: 'discharging', time_to_empty: 8100 }],
      on_battery: true, lid_closed: false, profile: 'balanced',
      profiles: ['power-saver', 'balanced', 'performance', 'vendor-boost'] });
    emit({ type: 'shell.command', command: 'power', args: [] });
    const dialog = globalThis.__shell.powerEl.children[0];
    const list = dialog.children.find((c) => c._classes.has('power-list'));
    const rows = list.children;
    check('a profile row carries its one-line description',
      rows[0].children.length === 2 &&
        rows[0].children[0].textContent === 'power-saver' &&
        rows[0].children[1].textContent === 'Saves battery, at some speed');
    check('and the keyboard reader hears the name and its meaning',
      rows[1].attrs['aria-label'] ===
        'balanced, A balance of speed and battery' &&
        rows[1].attrs['aria-checked'] === 'true');
    check('t_cb0d37f1: the profiles are a radiogroup of radios, not a listbox '
      + 'of options carrying a checked state they cannot validly hold',
      list.getAttribute('role') === 'radiogroup' &&
        rows.every((r) => r.getAttribute('role') === 'radio') &&
        rows.every((r) => r.getAttribute('aria-selected') === null));
    check('t_cb0d37f1: exactly the in-force profile is checked, '
      + 'and a profile with no sentence still carries its row',
      rows[1].getAttribute('aria-checked') === 'true' &&
        rows[0].getAttribute('aria-checked') === 'false' &&
        rows[3].getAttribute('aria-checked') === 'false');
    check('an unknown profile draws no description',
      rows[3].children.length === 1 &&
        rows[3].children[0].textContent === 'vendor-boost' &&
        rows[3].attrs['aria-label'] === 'vendor-boost');
    const time = dialog.children.find((c) => c._classes.has('power-time'));
    check('and the picker carries the time remaining over the verbs',
      !!time && time.textContent ===
        `87% ${dash} about 2h 15m left`);

    /* And the other half of "hide it when unknown": a battery with no
       estimate draws no line at all, rather than an empty row. */
    emit({ type: 'shell.command', command: 'power', args: [] });
    emit({ type: 'power.update',
      batteries: [{ percentage: 87, state: 'discharging' }],
      on_battery: true, lid_closed: false, profile: 'balanced',
      profiles: ['balanced'] });
    emit({ type: 'shell.command', command: 'power', args: [] });
    const bare = globalThis.__shell.powerEl.children[0];
    check('a battery with no estimate draws no time line',
      !bare.children.some((c) => c._classes.has('power-time')));
    emit({ type: 'shell.command', command: 'power', args: [] });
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

    /* Under Do Not Disturb the warning is kept off screen, and lifting DND
       does not replay it: the threshold was spent when it fired. */
    emit({ type: 'shell.command', command: 'notifications.dnd', args: ['on'] });
    power(90, 'charging');
    power(10, 'discharging', 1800);
    check('Do Not Disturb keeps the low battery toast off screen',
      cards().length === 0);
    emit({ type: 'shell.command', command: 'notifications.dnd', args: ['off'] });
    power(9, 'discharging', 1740);
    check('and lifting DND does not replay the spent warning',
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

  /* The power rows. The four that sit below any profiles — suspend, power
     off, reboot, quit — and the two of them this compositor is the session
     for. Drawn with no profiles on offer, because that is the desk that has
     nothing to choose but a verb: a lid set to off and no battery daemon is
     still a machine. */
  {
    emit({ type: 'config', layout: mode, bar_widgets: [{ type: 'battery' }] });
    emit({ type: 'power.update', batteries: [], on_battery: false,
      lid_closed: false, profiles: [] });

    /* From a shell command, the verb the battery module click sends — so a
       desk that has no touch screen can bring the picker up the same way. */
    emit({ type: 'shell.command', command: 'power', args: [] });
    check('a "power" shell command opens the picker',
      globalThis.__shell.powerEl.hidden === false);

    /* The profile rows (when any) live inside the `.power-list` the dialog
       holds; the action rows are the dialog's own `.power-row` children,
       drawn after the divider. */
    const dialog = globalThis.__shell.powerEl.children[0];
    const actions = dialog.children.filter((el) => el._classes.has('power-row'));
    check('below the profiles it always draws the five power rows',
      actions.length === 5 &&
        actions.map((r) => r.textContent).join(' ') ===
          'Lock Suspend Power Off Reboot Quit');
    check('the ones that end the machine wear their colour, and only those',
      actions.filter((r) => r._classes.has('danger'))
        .map((r) => r.textContent).join(' ') ===
        'Power Off Reboot Quit' &&
        !actions[0]._classes.has('danger') &&
        !actions[1]._classes.has('danger'));
    /* Verbs are commands, not choices between options: they sit outside the
       profile listbox and must not carry the list-shaped role the keyboard
       helper puts on every row it touches. A reader told "Suspend, option
       4 of 8" has been told a thing the markup contradicts. */
    check('t_cb0d37f1: the action rows are plain buttons, not options '
      + 'outside any listbox',
      actions.every((r) => r.getAttribute('role') === null) &&
        actions.every((r) => r.getAttribute('aria-selected') === null) &&
        actions.every((r) => r.getAttribute('aria-checked') === null));
    check('t_cb0d37f1: the action rows are still keyboard stops',
      actions.every((r) => r._classes.has('kbd-row')));

    /* Lock is not a logind verb. What locking means is the compositor's
       answer — a locker named in the config file, or the shell's own lock
       screen — and this row says nothing about which. */
    let before = sent.length;
    (actions[0].listeners.click ?? []).forEach((fn) =>
      fn({ preventDefault() {}, stopPropagation() {} }));
    check('lock asks the compositor to lock, not logind to do something',
      sent.slice(before).some((m) => m.type === 'session.lock') &&
        !sent.slice(before).some((m) => m.type === 'power.action'));
    check('and it takes the picker down',
      globalThis.__shell.powerEl.hidden === true);

    emit({ type: 'shell.command', command: 'power', args: [] });

    before = sent.length;
    (actions[1].listeners.click ?? []).forEach((fn) =>
      fn({ preventDefault() {}, stopPropagation() {} }));
    check('suspend hands its verb to the compositor',
      sent.slice(before).some((m) => m.type === 'power.action' &&
        m.action === 'suspend'));
    check('and it takes the picker down too',
      globalThis.__shell.powerEl.hidden === true);

    before = sent.length;
    (actions[2].listeners.click ?? []).forEach((fn) =>
      fn({ preventDefault() {}, stopPropagation() {} }));
    check('power off is the same row, second word',
      sent.slice(before).some((m) => m.type === 'power.action' &&
        m.action === 'poweroff'));

    before = sent.length;
    (actions[3].listeners.click ?? []).forEach((fn) =>
      fn({ preventDefault() {}, stopPropagation() {} }));
    check('reboot goes out the same way',
      sent.slice(before).some((m) => m.type === 'power.action' &&
        m.action === 'reboot'));

    before = sent.length;
    (actions[4].listeners.click ?? []).forEach((fn) =>
      fn({ preventDefault() {}, stopPropagation() {} }));
    check('quit is a message of its own, not a fifth power verb',
      sent.slice(before).some((m) => m.type === 'quit') &&
        !sent.slice(before).some((m) => m.type === 'power.action'));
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

  /* The keys on an empty desktop, drawn from what the compositor says is
     really bound.
     From the compositor and not from a table here, because the keymap is not
     knowable from this side: a few chords exist only in one layout and a
     config file may add or shadow any of them, so a list written in the shell
     would be describing a keyboard nobody has — and would be wrong in exactly
     the case someone is most likely to be reading it. */
  {
    const bindList = [
      { chord: 'Mod4+Return', action: 'exec foot', description: 'open a terminal' },
      { chord: 'Mod4+Shift+q', action: 'close' },
      { chord: 'Mod4+bracketleft', action: 'shell canvas.pan left' },
      { chord: 'h', action: 'shell layout.resize left', mode: 'resize' },
    ];
    emit({ type: 'config', layout: mode, binds: bindList });
    check('the shell keeps the keymap it was sent',
      globalThis.__shell.keybindsForTest().length === 4);

    const keys = globalThis.__shell.outputs.get('DP-1')
      .emptyEl.querySelector('.keys');
    const rows = keys.children;
    check('and draws one row per chord in the ordinary keymap',
      rows.length === 3);
    check('with the chord and what it does, both as a config file spells them',
      rows[0].children[0].textContent === 'Mod4+Return'
      && rows[0].children[1].textContent === 'open a terminal');
    check('a binding with no description still shows its action',
      rows[1].children[1].textContent === 'close');
    check('a binding mode is left out: its keys are not live right now',
      [...rows].every((row) =>
        row.children[0].textContent !== 'h'));

    /* Every Config after a layer-shell change carries the same keymap; an
       unchanged list must not rebuild (and rebind) every tutorial row. */
    const firstRow = rows[0];
    emit({ type: 'config', layout: mode, binds: bindList });
    check('an unchanged keymap reuses the tutorial rows',
      keys.children.length === 3 && keys.children[0] === firstRow);

    /* A compositor that sends no keymap leaves the two lines the markup ships
       with, rather than emptying the box: a shell that cannot say what the
       keys are should still say the two that start a terminal and a menu. */
    const before = keys.children.length;
    emit({ type: 'config', layout: mode });
    check('and a config with no keymap changes nothing',
      keys.children.length === before);
  }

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
  /* The clock is the module that does answer a click, in the override path as
     well as in the shipped markup: it opens the calendar under itself. Nothing
     is spawned to do it — the date is arithmetic this page can do — which is
     what the check above still says. */
  check('but the clock module opens the calendar under it',
    globalThis.__shell.calendarEl.hidden === false);
  documentListeners.click.forEach((fn) => fn({ preventDefault() {} }));

  emit({ type: 'config', layout: mode });

  /* The empty desktop's two parts, switched from the config file. */
  const root = document.documentElement.classList;
  emit({ type: 'config', layout: mode, logo: false, tutorial: false });
  check('logo: false hides the mark', root.contains('no-logo'));
  check('tutorial: false hides the note', root.contains('no-tutorial'));

  emit({ type: 'config', layout: mode, logo: true, tutorial: true });
  check('turning them back on shows them again',
    !root.contains('no-logo') && !root.contains('no-tutorial'));

  emit({ type: 'config', layout: mode });
  check('a config that says nothing leaves them on',
    !root.contains('no-logo') && !root.contains('no-tutorial'));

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
 * There were two implementations of this — the Mod4+Shift+N binding and the
 * overview drag — and only the second one knew that floating windows exist.
 * The binding looked the window up in the tiling tree, did not find it, and
 * returned, so a floating window could be dragged between thumbnails but not
 * sent anywhere with the keyboard.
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
  if (mode !== 'solar' && mode !== 'canvas') {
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
  if (mode !== 'canvas') {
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

    /* Resize mode looks the focused window up in the tree, and a floating
       window is not in it — so every press was ignored. On the canvas there is
       no resize mode at all: nothing shares space with anything, so there is
       no neighbour to take it from and the gesture is a drag instead. */
    emit({ type: 'view.focused', id: 90 });
    const before = globalThis.__shell.floatingForTest(90).width;
    emit({ type: 'shell.command', command: 'layout.resize', args: ['right'] });
    const after = globalThis.__shell.floatingForTest(90).width;
    check('resize mode grows a floating window', after > before);
    emit({ type: 'shell.command', command: 'layout.resize', args: ['left'] });
    check('and shrinks it again',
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
  if (mode !== 'canvas') {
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

/* --- custom bar widgets ------------------------------------------------
 *
 * A user script named in `widget_extensions` registers a widget through
 * `registerWidget`, and a `bar_widgets` or `bar_items` entry of
 * `{ type: 'custom', name }` places it on the bar. What is checkable from
 * here is the lifecycle the contract states — mount once on first placement,
 * update straight after and again on every status sample, destroy before
 * removal — and that registration refuses the several ways a user script can
 * be wrong, so a bad script cannot take the bar down with it. The feature is
 * being built in parallel; if the shell has not landed it yet every check
 * below fails without throwing, so the rest of the suite still runs.
 * --------------------------------------------------------------------- */

{
  const sh = globalThis.__shell;
  const out = sh.outputs.get('DP-1');
  const reg = sh.registerWidget;
  const registry = sh.widgetRegistry;
  const hasApi = typeof reg === 'function' && registry instanceof Map;

  /* Kept in this block's closure, because they have to survive the emit()
     calls below: the shell holds the descriptor across configs, so every
     lifecycle call lands in the same counters. */
  const seen = { mounts: 0, updates: 0, destroys: 0, ctx: null };
  const descriptor = {
    mount(el, ctx) { seen.mounts++; seen.ctx = ctx; },
    update() { seen.updates++; },
    destroy() { seen.destroys++; },
  };
  const throws = (fn) => { try { fn(); return false; } catch (_) { return true; } };

  let registered = false;
  if (hasApi) {
    /* Guarded so a throwing registerWidget fails this check rather than the
       whole run; the rest of the block then fails on its own terms. */
    try { reg('probe', descriptor); } catch (_) { /* reported below */ }
    /* Kept, and it is the descriptor that was handed over — mount is the
       function reference the test will watch. */
    registered = registry.has('probe')
      && registry.get('probe')?.mount === descriptor.mount;
  }
  check('a valid widget descriptor registers and is kept', registered);

  check('an invalid widget name is rejected',
    hasApi && throws(() => reg('bad name', descriptor)));
  check('a descriptor with no mount is rejected',
    hasApi && throws(() => reg('nomount', { update() {} })));
  check('a built-in widget name is rejected',
    hasApi && throws(() => reg('disk', descriptor)));
  check('a duplicate widget name is rejected',
    hasApi && throws(() => reg('probe', descriptor)));

  /* Placed from `bar_widgets`: the shell builds the element, mounts the
     widget once, and updates it straight away. */
  const placeProbe = () => emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    bar_widgets: [{ type: 'custom', name: 'probe', options: { tag: 'a' } }] });
  placeProbe();
  const probeEl = (out.widgetsEls ?? [])[0];
  check('a custom widget is built on the bar',
    hasApi && out.widgetsEls?.length === 1 && probeEl !== undefined);
  check('its element names the widget it stands for',
    hasApi && probeEl?.dataset.widget === 'custom:probe');
  check('it is mounted once', hasApi && seen.mounts === 1);
  check('and updated straight after mounting', hasApi && seen.updates >= 1);
  check('the context carries the widget name and its options',
    hasApi && seen.ctx?.name === 'probe' && seen.ctx?.options?.tag === 'a');

  /* The Config reply to every output.layout carries the same two bar lists;
     an unchanged list must not run renderBars() (twice) again. The one
     relayout of the Config still updates the mounted widget once. */
  const updatesBeforeRepeat = seen.updates;
  const mountsBeforeRepeat = seen.mounts;
  placeProbe();
  check('an unchanged bar_widgets list does not re-render the bar',
    hasApi && seen.updates - updatesBeforeRepeat <= 1
      && seen.mounts === mountsBeforeRepeat);

  /* Every status sample updates it again, without remounting. */
  const updatesAfterPlace = seen.updates;
  const mountsAfterPlace = seen.mounts;
  emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
    net_rx: 0, net_tx: 0, disk_free: 0, disk_total: 0,
    mounts: [], volume: -1, mic_volume: -1, muted: false });
  check('a status sample updates the custom widget, does not remount it',
    hasApi && seen.updates > updatesAfterPlace
      && seen.mounts === mountsAfterPlace);

  /* The context's send and exec reach the compositor as ordinary messages. */
  const beforeMessages = sent.length;
  seen.ctx?.exec('echo hi');
  seen.ctx?.send({ type: 'shell.exec', command: 'echo bye' });
  const sentSince = sent.slice(beforeMessages);
  check('ctx.exec sends a shell.exec message',
    hasApi && sentSince.some((m) => m.type === 'shell.exec'
      && m.command === 'echo hi'));
  check('ctx.send sends the message it is handed',
    hasApi && sentSince.some((m) => m.type === 'shell.exec'
      && m.command === 'echo bye'));

  /* A config that drops the widget removes it, and removal destroys it. */
  const destroysBefore = seen.destroys;
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, bar_widgets: [] });
  check('removing the custom widget destroys it',
    hasApi && seen.destroys > destroysBefore);
  check('and leaves no widget element behind',
    hasApi && (out.widgetsEls ?? []).length === 0);

  /* The same widget, placed from a `bar_items` override beside a bare module. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    bar_items: ['clock', { type: 'custom', name: 'probe' }] });
  const itemEls = out.barItemsEls ?? [];
  check('a custom widget places through bar_items too',
    hasApi && itemEls.length === 2
      && itemEls[1]?.dataset.widget === 'custom:probe');
  check('and is mounted there as well', hasApi && seen.mounts > mountsAfterPlace);
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });

  /* A `custom` entry with no registration behind it builds nothing, says so on
     the error stream, and does not take the bar down with it. */
  const realError = console.error;
  let logged = false;
  let threw = false;
  console.error = () => { logged = true; };
  try {
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      bar_widgets: [{ type: 'custom', name: 'nope' }] });
  } catch (_) { threw = true; }
  console.error = realError;
  check('an unregistered custom widget does not throw', hasApi && !threw);
  check('it renders nothing',
    hasApi && ((out.widgetsEls ?? [])[0]?.textContent ?? '') === '');
  check('and logs the failure', hasApi && logged);

  /* A monitor that goes away takes the widgets mounted on its bar with it:
     destroy runs for each, as it already does for the wallpaper extension,
     the film and the calendar in the same removal loop. A widget's own
     timers and listeners are the widget's to stop, and unplug is the one
     removal path that never re-visits the element to run them. */
  const outs = (names) => emit({ type: 'output.layout', outputs: names.map(
    (name, at) => ({ name, x: at * 1920, y: 0, width: 1920, height: 1080,
      usable_x: at * 1920, usable_y: 30, usable_width: 1920,
      usable_height: 1050, scale: 1, transform: 'normal', modes: [],
      enabled: true })) });
  outs(['DP-1', 'DP-3']);
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    bar_widgets: [{ type: 'custom', name: 'probe' }] });
  const mountsBeforeUnplug = seen.mounts;
  const destroysBeforeUnplug = seen.destroys;
  outs(['DP-1']);
  check('unplugging a monitor destroys the widget mounted on its bar',
    hasApi && seen.destroys === destroysBeforeUnplug + 1
      && seen.mounts === mountsBeforeUnplug);
  check('and the monitor that stayed keeps its widget mounted',
    hasApi && (sh.outputs.get('DP-1')?.widgetsEls ?? [])[0]?._custom?.descriptor
      === sh.widgetRegistry.get('probe'));

  /* Back to the default bar and the one monitor everything after this
     expects. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}

/* Custom wallpaper and OLED panel-drive suites moved to tests/shell-lock-wallpaper.test.js. */

/* --- wallpaper extension options in the settings panel -----------------
 *
 * An extension may declare an options schema; the panel draws it as real
 * controls and writes the values back through config.wallpaper_options. The
 * schema is validated at registration, the controls are read from the config
 * value, and changing one sends the merged options object.
 * --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const reg = sh.registerWallpaper;
  const registry = sh.wallpaperRegistry;
  const hasApi = typeof reg === 'function' && registry instanceof Map;
  const throws = (fn) => { try { fn(); return false; } catch (_) { return true; } };
  const all = (root, cls) => {
    const found = [];
    const stack = [...root.children];
    while (stack.length) {
      const el = stack.shift();
      if (el._classes.has(cls)) found.push(el);
      stack.push(...el.children);
    }
    return found;
  };
  const dialog = () => sh.settingsEl.children[0];
  const controls = (label) => all(dialog(), 'settings-row')
    .find((row) => row.children[0]?.textContent === label)
    ?.children[1]?.children ?? [];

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
  check('an option of a type the panel does not draw is rejected',
    hasApi && throws(() => reg('badtype', { apply() {},
      options: [{ key: 'x', type: 'slider' }] })));

  /* The panel draws the option from the config value, not the default. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper_extension: 'optprobe', wallpaper_options: { duration: 30 } });
  emit({ type: 'shell.command', command: 'settings', args: [] });
  check('the extension option is drawn from the config value',
    hasApi && controls('duration')[0]?.value === '30');

  /* Changing the control writes the merged options object back. */
  const input = controls('duration')[0];
  const before = sent.length;
  if (hasApi && input) {
    input.value = '45';
    (input.listeners.change ?? []).forEach((fn) => fn({}));
  }
  check('changing the option writes config.wallpaper_options',
    hasApi && sent.slice(before).some((m) => m.type === 'config.wallpaper_options'
      && m.options?.duration === 45));

  /* Above the declared max the panel refuses rather than silently
     clamping: the value stays in the box with the reason beside it and
     nothing is sent — the same refuse-don't-clamp the panel's own whole-
     number fields use (settingsWholeNumberIssue). */
  const refusalLine = () => {
    const row = all(dialog(), 'settings-row')
      .find((candidate) => candidate.children[0]?.textContent === 'duration');
    const line = row?.nextSibling;
    return line?._classes.has('settings-invalid') ? line : undefined;
  };
  const saveButton = () => dialog().querySelector('.settings-save');
  let outBefore = sent.length;
  input.value = '241';
  (input.listeners.change ?? []).forEach((fn) => fn({}));
  /* Refused while typing, like settingsNumber: the reason is shown and
     Save held off, before anything is committed at all. */
  input.dispatch('input');
  check('an out-of-range option value is refused as it is typed',
    hasApi && refusalLine()?.textContent === 'Cannot be more than 240.');
  check('and Save is held off while the option is refused',
    hasApi && saveButton()?.disabled === true);
  check('and nothing is sent while it is refused',
    hasApi && !sent.slice(outBefore).some((m) => m.type === 'config.wallpaper_options'));
  /* The commit itself refuses too: no clamped 240, nothing at all. */
  (input.listeners.change ?? []).forEach((fn) => fn({}));
  check('committing an out-of-range option sends nothing, not the clamped bound',
    hasApi && !sent.slice(outBefore).some((m) => m.type === 'config.wallpaper_options'));
  (input.listeners.keydown ?? []).forEach((fn) =>
    fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} }));
  check('Escape puts the applied option value back and clears the refusal',
    hasApi && input.value === '30' && refusalLine() === undefined
      && saveButton()?.disabled === false);

  /* No extension selected means no extension section. */
  emit({ type: 'shell.command', command: 'settings', args: [] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, wallpaper_extension: '' });
  emit({ type: 'shell.command', command: 'settings', args: [] });
  check('no extension selected draws no option rows',
    hasApi && controls('duration').length === 0);
  emit({ type: 'shell.command', command: 'settings', args: [] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}

/* --- widget extension options in the settings panel --------------------
 *
 * The widget half of the wallpaper options pattern: a custom widget may
 * declare an options schema, the panel draws it as real controls per bar
 * instance, and changing one writes the whole bar list back through
 * config.bar_widgets (or config.bar_items when an override is present). The
 * schema is validated at registration; a repeated name is drawn per instance.
 * --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const reg = sh.registerWidget;
  const registry = sh.widgetRegistry;
  const hasApi = typeof reg === 'function' && registry instanceof Map;
  const throws = (fn) => { try { fn(); return false; } catch (_) { return true; } };
  const all = (root, cls) => {
    const found = [];
    const stack = [...root.children];
    while (stack.length) {
      const el = stack.shift();
      if (el._classes.has(cls)) found.push(el);
      stack.push(...el.children);
    }
    return found;
  };
  const dialog = () => sh.settingsEl.children[0];
  const controls = (label) => all(dialog(), 'settings-row')
    .find((row) => row.children[0]?.textContent === label)
    ?.children[1]?.children ?? [];
  const headings = () => all(dialog(), 'settings-heading').map((h) => h.textContent);

  let registered = false;
  if (hasApi) {
    try {
      reg('optwidget', {
        options: [
          { key: 'zone', label: 'Zone', type: 'text', default: 'UTC' },
          { key: 'hours', label: 'Hours', type: 'number', default: 24, min: 1, max: 48 },
        ],
        mount() {}, update() {},
      });
      registered = registry.has('optwidget');
    } catch (_) { /* reported below */ }
  }
  check('a widget with an options schema registers', registered);
  check('a malformed widget options schema is rejected',
    hasApi && throws(() => reg('badwidget', { options: 'nope', mount() {} })));
  check('a widget option entry without a key is rejected',
    hasApi && throws(() => reg('badwidget2', { options: [{ type: 'number' }], mount() {} })));

  /* Placed through bar_widgets: the panel reads the instance's options. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    bar_widgets: [{ type: 'custom', name: 'optwidget',
      options: { zone: 'Asia/Tokyo', hours: 12 } }] });
  emit({ type: 'shell.command', command: 'settings', args: [] });
  check('the widget option is drawn from the config value',
    hasApi && controls('Zone')[0]?.value === 'Asia/Tokyo'
      && controls('Hours')[0]?.value === '12');

  /* Changing a control writes the whole bar list back, the one key changed. */
  const input = controls('Hours')[0];
  const before = sent.length;
  if (hasApi && input) {
    input.value = '36';
    (input.listeners.change ?? []).forEach((fn) => fn({}));
  }
  check('changing a widget option writes config.bar_widgets',
    hasApi && sent.slice(before).some((m) => m.type === 'config.bar_widgets'
      && m.widgets?.[0]?.options?.hours === 36
      && m.widgets?.[0]?.options?.zone === 'Asia/Tokyo'));

  /* A bar_items override wins over bar_widgets, exactly as the bar draws it. */
  emit({ type: 'shell.command', command: 'settings', args: [] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    bar_items: ['clock', { type: 'custom', name: 'optwidget', options: { zone: 'UTC' } }],
    bar_widgets: [{ type: 'custom', name: 'optwidget', options: { zone: 'Asia/Tokyo' } }] });
  emit({ type: 'shell.command', command: 'settings', args: [] });
  check('a bar_items override is the list the panel reads',
    hasApi && controls('Zone')[0]?.value === 'UTC');
  const oinput = controls('Zone')[0];
  const obefore = sent.length;
  if (hasApi && oinput) {
    oinput.value = 'Europe/London';
    (oinput.listeners.change ?? []).forEach((fn) => fn({}));
  }
  check('changing under an override writes config.bar_items',
    hasApi && sent.slice(obefore).some((m) => m.type === 'config.bar_items'
      && m.items?.[1]?.options?.zone === 'Europe/London'
      && m.items?.[0] === 'clock'));

  /* A repeated name is two instances, drawn and labelled separately. */
  emit({ type: 'shell.command', command: 'settings', args: [] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    bar_widgets: [
      { type: 'custom', name: 'optwidget', options: { zone: 'UTC' } },
      { type: 'custom', name: 'optwidget', options: { zone: 'Asia/Tokyo' } },
    ] });
  emit({ type: 'shell.command', command: 'settings', args: [] });
  check('a repeated widget name is labelled by occurrence',
    hasApi && headings().includes('optwidget (1)')
      && headings().includes('optwidget (2)'));
  const first = controls('Zone')[0];
  const fbefore = sent.length;
  if (hasApi && first) {
    first.value = 'Europe/Paris';
    (first.listeners.change ?? []).forEach((fn) => fn({}));
  }
  check('changing the first instance leaves the second alone',
    hasApi && sent.slice(fbefore).some((m) => m.type === 'config.bar_widgets'
      && m.widgets?.[0]?.options?.zone === 'Europe/Paris'
      && m.widgets?.[1]?.options?.zone === 'Asia/Tokyo'));

  /* An unchanged text option is not an edit, exactly as the number branch
     treats it: blurring a box nobody touched must send nothing — the setter
     it would fire rebuilds the whole panel and takes the caret with it. And
     an unchanged Enter must not latch either: in a real browser the `change`
     and `blur` behind it still fire, and if the latch were already set the
     edit after it would be swallowed until Escape. A fresh panel, because
     the instance above has spent its one commit. */
  emit({ type: 'shell.command', command: 'settings', args: [] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    bar_widgets: [{ type: 'custom', name: 'optwidget',
      options: { zone: 'Asia/Tokyo', hours: 12 } }] });
  emit({ type: 'shell.command', command: 'settings', args: [] });
  const zone = controls('Zone')[0];
  let zbefore = sent.length;
  if (hasApi && zone) {
    (zone.listeners.blur ?? []).forEach((fn) => fn({}));
  }
  check('blurring an untouched text option sends nothing',
    hasApi && zone && !sent.slice(zbefore).some((m) => m.type === 'config.bar_widgets'));
  zbefore = sent.length;
  if (hasApi && zone) {
    zone.value = 'Europe/Madrid';
    (zone.listeners.change ?? []).forEach((fn) => fn({}));
  }
  check('and the text edit after an unchanged blur still goes out',
    hasApi && zone && sent.slice(zbefore).some((m) => m.type === 'config.bar_widgets'
      && m.widgets?.[0]?.options?.zone === 'Europe/Madrid'));

  /* The Enter half of the same pair: an untouched Enter sends nothing, and
     the value typed next still reaches the compositor. */
  emit({ type: 'shell.command', command: 'settings', args: [] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    bar_widgets: [{ type: 'custom', name: 'optwidget',
      options: { zone: 'Asia/Tokyo', hours: 12 } }] });
  emit({ type: 'shell.command', command: 'settings', args: [] });
  const enterZone = controls('Zone')[0];
  zbefore = sent.length;
  if (hasApi && enterZone) {
    (enterZone.listeners.keydown ?? []).forEach((fn) =>
      fn({ key: 'Enter', repeat: false, preventDefault() {}, stopPropagation() {} }));
  }
  check('Enter on an untouched text option sends nothing',
    hasApi && enterZone && !sent.slice(zbefore).some((m) => m.type === 'config.bar_widgets'));
  zbefore = sent.length;
  if (hasApi && enterZone) {
    enterZone.value = 'Europe/Madrid';
    (enterZone.listeners.change ?? []).forEach((fn) => fn({}));
  }
  check('and the edit after an unchanged Enter still goes out',
    hasApi && enterZone && sent.slice(zbefore).some((m) => m.type === 'config.bar_widgets'
      && m.widgets?.[0]?.options?.zone === 'Europe/Madrid'));

  /* A widget with no schema, and no custom widget at all, draw no section. */
  if (hasApi) {
    try { reg('plainwidget', { mount() {} }); } catch (_) { /* reported below */ }
  }
  emit({ type: 'shell.command', command: 'settings', args: [] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    bar_widgets: [{ type: 'custom', name: 'plainwidget' }] });
  emit({ type: 'shell.command', command: 'settings', args: [] });
  check('a widget without a schema draws no option rows',
    hasApi && controls('Zone').length === 0);
  emit({ type: 'shell.command', command: 'settings', args: [] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, bar_widgets: [] });
  emit({ type: 'shell.command', command: 'settings', args: [] });
  check('no custom widget draws no widget extensions section',
    hasApi && !headings().includes('Widget extensions'));
  emit({ type: 'shell.command', command: 'settings', args: [] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}

/* --- notification extensions -------------------------------------------
 *
 * The fourth extension family member: a script registers a descriptor that may
 * filter a notification's popup off screen and/or render (decorate) the popup
 * the shell built. Registration is validated; the filter and render run per
 * notification; a throw is contained so a bad extension cannot silence the
 * desktop or take a popup down.
 * --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const reg = sh.registerNotification;
  const registry = sh.notificationRegistry;
  const select = sh.applyNotificationExtension;
  const active = sh.activeNotificationDescriptor;
  const hasApi = typeof reg === 'function' && registry instanceof Map
    && typeof select === 'function' && typeof active === 'function';
  const throws = (fn) => { try { fn(); return false; } catch (_) { return true; } };
  const strip = () => sh.outputs.get('DP-1').notificationsEl;
  const clearPopups = () => {
    if (sh.notificationsMap) sh.notificationsMap.clear();
    strip().replaceChildren();
  };

  const seen = { filtered: [], rendered: [] };
  let registered = false;
  if (hasApi) {
    try {
      reg('notifprobe', {
        filter(n) { seen.filtered.push(n.summary); return n.summary !== 'hide'; },
        render({ notification, el }) { seen.rendered.push(notification.summary); el.classList.add('notif-probe'); },
      });
      registered = registry.has('notifprobe');
    } catch (_) { /* reported below */ }
  }
  check('a notification descriptor with filter and render registers', registered);
  check('a descriptor with neither filter nor render is rejected',
    hasApi && throws(() => reg('badnotif', {})));
  check('an invalid notification name is rejected',
    hasApi && throws(() => reg('bad name', { render() {} })));
  check('a duplicate notification name is rejected',
    hasApi && throws(() => reg('notifprobe', { render() {} })));

  clearPopups();
  if (hasApi) select('notifprobe');
  check('selecting names the active descriptor', hasApi && active()?.name === 'notifprobe');

  emit({ type: 'notification.add', id: 900, app_name: 'test', summary: 'show',
    body: '', urgency: 1, timeout: 0, actions: [] });
  check('a notification passing the filter is drawn', hasApi && strip().children.length === 1);
  check('render decorated the popup', hasApi && strip().children[0]?._classes.has('notif-probe'));
  check('filter saw the notification', hasApi && seen.filtered.includes('show'));
  check('render saw the notification', hasApi && seen.rendered.includes('show'));

  emit({ type: 'notification.add', id: 901, app_name: 'test', summary: 'hide',
    body: '', urgency: 1, timeout: 0, actions: [] });
  check('a filtered notification is not drawn', hasApi && strip().children.length === 1);
  check('filter still saw the hidden one', hasApi && seen.filtered.includes('hide'));

  if (hasApi) select(null);
  check('deselecting clears the active descriptor', hasApi && active() === null);
  emit({ type: 'notification.add', id: 902, app_name: 'test', summary: 'hide',
    body: '', urgency: 1, timeout: 0, actions: [] });
  check('with no extension the popup shows again', hasApi && strip().children.length === 2);

  /* A throwing render leaves the default popup intact. */
  if (hasApi) {
    reg('notifboom', { render() { throw new Error('boom'); } });
    select('notifboom');
  }
  clearPopups();
  const realError = console.error;
  let logged = false;
  console.error = () => { logged = true; };
  emit({ type: 'notification.add', id: 903, app_name: 'test', summary: 'boom',
    body: '', urgency: 1, timeout: 0, actions: [] });
  console.error = realError;
  check('a throwing render does not take the popup down', hasApi && strip().children.length === 1);
  check('and logs the failure', hasApi && logged);

  clearPopups();
  if (hasApi) select(null);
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

/* --- the settings panel ------------------------------------------------
 *
 * The panel is drawn entirely out of the last `config` event and the last
 * `output.layout`, and every control it draws sends a message. So what there
 * is to check is exactly those two halves: that a value the compositor stated
 * is the value on the switch, and that pressing the switch sends the message
 * the compositor would act on.
 *
 * The display half is worth more than the rest put together, because it is the
 * one that can leave somebody looking at a screen they cannot read: a change
 * has to raise the confirm bar, and the bar's two buttons have to send the two
 * messages that end the compositor's countdown.
 * --------------------------------------------------------------------- */

{
  /* Everything under `root` with this class, which is what a test needs and
     the stub's querySelector — one element, first match — does not give. */
  const all = (root, cls) => {
    const found = [];
    const stack = [...root.children];
    while (stack.length) {
      const el = stack.shift();
      if (el._classes.has(cls)) found.push(el);
      stack.push(...el.children);
    }
    return found;
  };
  const click = (el) => (el.listeners.click ?? []).forEach((fn) =>
    fn({ preventDefault() {}, stopPropagation() {} }));
  const dialog = () => globalThis.__shell.settingsEl.children[0];
  /* The row whose label reads this, as the controls in it. */
  const controls = (label) => all(dialog(), 'settings-row')
    .find((row) => row.children[0]?.textContent === label)
    ?.children[1]?.children ?? [];

  /* A desktop with an opinion about every one of these, so the panel is being
     read rather than guessed at: an absent field would leave the shell's own
     default on the switch and the assertion would pass against nothing. */
  emit({ type: 'config',
    layout: mode,
    rules: HARNESS_RULES,
    gaps: { inner: 12, outer: 3, smart: true },
    border: { radius: 9, width: 4, smart: false },
    wallpaper: 'file:///pic/w.png',
    wallpaper_mode: 'tile',
    dark_mode: false });
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', make: '', model: 'Screen', serial: '',
      physical_width_mm: 344, physical_height_mm: 194,
      x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', enabled: true,
      modes: [
        { width: 1920, height: 1080, refresh: 60000,
          preferred: true, current: true },
        { width: 1920, height: 1080, refresh: 143998,
          preferred: false, current: false },
      ] },
    { name: 'HDMI-A-1', make: '', model: 'Second', serial: '',
      physical_width_mm: 600, physical_height_mm: 340,
      x: 1920, y: 0, width: 1280, height: 720,
      usable_x: 1920, usable_y: 0, usable_width: 1280, usable_height: 720,
      scale: 1, transform: 'normal', enabled: true,
      modes: [{ width: 1280, height: 720, refresh: 60000,
        preferred: true, current: true }] },
  ] });

  let before = sent.length;
  emit({ type: 'shell.command', command: 'settings', args: [] });
  check('a "settings" shell command opens the panel',
    globalThis.__shell.settingsEl.hidden === false);
  check('and the keyboard lands in the panel, ready to Tab through it',
    dialog()._focused === true);
  check('and takes the keyboard, because its fields are real text boxes',
    sent.slice(before).some((m) => m.type === 'shell.focus'));
  check('and asks what the monitors are now rather than trusting an old layout',
    sent.slice(before).some((m) => m.type === 'output.query'));

  /* Read, not guessed: every one of these is a number the compositor stated
     and none of them is the shell's own default. */
  check('the gaps are drawn from what the compositor last said',
    controls('Between windows')[0]?.value === '12' &&
      controls('Around the edge')[0]?.value === '3');
  check('and so is the border',
    controls('Corner radius')[0]?.value === '9' &&
      controls('Thickness')[0]?.value === '4');
  check('a boolean is drawn as what it is, not as what it would become',
    controls('Drop for a lone window')[0]?.textContent === 'On' &&
      controls('Square a lone window')[0]?.textContent === 'Off');
  check('the wallpaper is the URL the compositor resolved',
    controls('Picture')[0]?.value === 'file:///pic/w.png');
  check('and the fitting it is really using is the one marked',
    all(dialog(), 'settings-option')
      .filter((o) => o._classes.has('active'))
      .some((o) => o.textContent === 'tile'));

  /* The picture is a typed path, so it commits the way the number boxes do:
     on `change` and on `blur`, not on Enter alone. Clicking Save takes the
     caret out of the box before the click lands, so a field that only
     listened for Enter sent `config.save` for the wallpaper the compositor
     already had — and the typed path went away behind "Saved to …" as the
     panel redrew from the config that came back. */
  before = sent.length;
  const picture = controls('Picture')[0];
  (picture.listeners.blur ?? []).forEach((fn) => fn({}));
  check('blurring a picture nobody touched sends nothing',
    !sent.slice(before).some((m) => m.type === 'config.wallpaper'));

  before = sent.length;
  picture.value = '~/Pictures/holiday.png';
  (picture.listeners.change ?? []).forEach((fn) => fn({}));
  check('a typed wallpaper commits when the box loses the caret',
    sent.slice(before).filter((m) => m.type === 'config.wallpaper')
      .some((m) => m.path === '~/Pictures/holiday.png'));

  /* `change` and `blur` are the same edit — the browser fires both — so the
     pair has to be one message rather than two panel rebuilds. */
  before = sent.length;
  (picture.listeners.change ?? []).forEach((fn) => fn({}));
  (picture.listeners.blur ?? []).forEach((fn) => fn({}));
  check('change and blur are one commit rather than two',
    !sent.slice(before).some((m) => m.type === 'config.wallpaper'));

  /* And the second edit in the same box still goes out: the compositor never
     saw that value just because the first one was taken. */
  before = sent.length;
  picture.value = '#1a1b26';
  (picture.listeners.blur ?? []).forEach((fn) => fn({}));
  check('a further edit to the same box commits too',
    sent.slice(before).some((m) => m.type === 'config.wallpaper' &&
      m.path === '#1a1b26'));
  check('dark mode is off, because the compositor said so',
    controls('Dark applications')[0]?.textContent === 'Off');

  before = sent.length;
  click(controls('Dark applications')[0]);
  check('the switch sends the state it wants rather than a toggle',
    sent.slice(before).some((m) => m.type === 'config.dark_mode' &&
      m.enabled === true));

  /* Committed on change rather than on every keystroke: typing 20 over 12
     passes through 2, and a two-pixel gap applied for as long as it takes to
     type the second digit is a desktop that jumps while being configured. */
  before = sent.length;
  const inner = controls('Between windows')[0];
  inner.value = '20';
  (inner.listeners.change ?? []).forEach((fn) => fn({}));
  check('a committed number goes out as the setter it belongs to',
    sent.slice(before).some((m) => m.type === 'config.gaps' && m.inner === 20));

  /* A value the panel will not send says so instead of going quietly back to
     the old number. Nothing leaves the page while the line is showing, the
     box keeps what was typed so the mistake stays visible, and Save is off —
     a save that wrote a gap the desktop never applied is a settings file that
     disagrees with the screen. */
  before = sent.length;
  const negative = controls('Corner radius')[0];
  negative.value = '-4';
  (negative.listeners.change ?? []).forEach((fn) => fn({}));
  const refusal = dialog().querySelector('.settings-invalid');
  check('a negative one is refused in the box rather than by the compositor',
    !sent.slice(before).some((m) => m.type === 'config.border'));
  check('the refused value stays in the box so the mistake is visible',
    negative.value === '-4');
  const radiusRow = all(dialog(), 'settings-row')
    .find((r) => r.children[0]?.textContent === 'Corner radius');
  check('and the reason is drawn under the row it belongs to',
    refusal?.textContent === 'Cannot be negative.' &&
      radiusRow?.nextSibling === refusal);
  check('the box is marked invalid for anything reading the page',
    negative.getAttribute('aria-invalid') === 'true');
  check('and Save cannot write a value the panel refused',
    dialog().querySelector('.settings-save').disabled === true);

  /* Escape is the way out: it puts the last applied value back and takes the
     refusal with it, so the panel is saveable again. */
  (negative.listeners.keydown ?? []).forEach((fn) =>
    fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} }));
  check('Escape restores the last applied value',
    negative.value === '9');
  check('and the refusal goes with it',
    dialog().querySelector('.settings-invalid') === null &&
      negative.getAttribute('aria-invalid') === null);
  check('so Save is offered again',
    dialog().querySelector('.settings-save').disabled === false);

  before = sent.length;
  click(all(dialog(), 'settings-option').find((o) => o.textContent === 'fit'));
  check('a fitting is sent without naming the picture again',
    sent.slice(before).some((m) => m.type === 'config.wallpaper' &&
      m.mode === 'fit' && m.path === undefined));

  /* The displays. A mode list the compositor sent, drawn as a list of modes
     rather than a list of pixel sizes: 60 Hz and 143.998 Hz at the same size
     are two different modes and a panel that shows one row for them is a
     panel that cannot select the other. */
  const select = all(dialog(), 'settings-select')[0];
  check('every mode the display offers is on the list',
    select?.children.length === 2 &&
      select.children[0].textContent === '1920×1080 @ 60.0 Hz (preferred)' &&
      select.children[1].textContent === '1920×1080 @ 144.0 Hz');
  check('and the one it is in is the one selected',
    select.value === '1920x1080@60000');

  before = sent.length;
  click(controls('Variable refresh')[0]?.children.find((button) =>
    button.textContent === 'Game or video'));
  check('variable refresh is configured per physical output',
    sent.slice(before).some((m) => m.type === 'output.configure' &&
      m.name === 'DP-1' && m.vrr === 'game-or-video'));

  before = sent.length;
  click(controls('Mirror')[0]?.children.find((button) =>
    button.textContent === 'Mirror HDMI-A-1'));
  check('mirroring names its physical source instead of overlapping coordinates',
    sent.slice(before).some((m) => m.type === 'output.configure' &&
      m.name === 'DP-1' && m.mirror === 'HDMI-A-1'));

  check('physical size and current mode expose the quarter-step recommendation',
    controls('Recommended scale')[0]?.textContent === 'Use 1.5×');
  before = sent.length;
  click(controls('Recommended scale')[0]);
  check('the recommendation uses the existing provisional configure path',
    sent.slice(before).some((m) => m.type === 'output.configure' &&
      m.name === 'DP-1' && m.scale === 1.5) &&
      all(dialog(), 'settings-confirm').length === 1);

  /* Where the caret lands while the bar is up, asked in document order
     because that is how a real `querySelector` answers. The body — with the
     "Use N×" button that recommended the change in the first place — is
     appended above the bar, so looking the bar's buttons up by the shared
     `.settings-button` class returns that button instead: Enter would then
     apply the same provisional change again rather than answer the question
     on screen, and the panel would sit there asking forever. The bar has a
     class of its own for exactly this reason. */
  check('the caret lands on Keep, not on a "Use N×" button higher up the panel',
    dialog().querySelector('.settings-confirm-button')?.textContent === 'Keep' &&
      dialog().querySelector('.settings-confirm-button')?._focused === true);
  check('and the button it must not land on is the one document order meets first',
    dialog().querySelector('.settings-button')?.textContent === 'Use 1.5×');

  click(all(dialog(), 'settings-confirm-button')
    .find((b) => b.textContent === 'Keep'));

  before = sent.length;
  click(controls('Arrange')[0]?.children.find((b) =>
    b.textContent === 'Vertical'));
  const arranged = sent.slice(before).filter((m) => m.type === 'output.configure');
  check('vertical arrangement preserves output order and sends x and y',
    arranged.length === 2 && arranged[0].name === 'DP-1' &&
      arranged[0].x === 0 && arranged[0].y === 0 &&
      arranged[1].name === 'HDMI-A-1' &&
      arranged[1].x === 0 && arranged[1].y === 1080);
  check('arrangement does not fake mirroring with overlapping coordinates',
    arranged[0].x !== arranged[1].x || arranged[0].y !== arranged[1].y);

  before = sent.length;
  click(controls('Arrange')[0]?.children.find((b) =>
    b.textContent === 'Horizontal'));
  const horizontal = sent.slice(before)
    .filter((m) => m.type === 'output.configure');
  check('horizontal arrangement advances by each logical width',
    horizontal.length === 2 && horizontal[0].x === 0 &&
      horizontal[0].y === 0 && horizontal[1].x === 1920 &&
      horizontal[1].y === 0);

  check('bad EDID yields no recommendation', recommendedOutputScale({
    physical_width_mm: 0, physical_height_mm: 1,
    modes: [{ width: 3840, height: 2160, current: true }],
  }) === null);
  check('recommended scale clamps to the supported range',
    recommendedOutputScale({
      physical_width_mm: 100, physical_height_mm: 100,
      modes: [{ width: 3840, height: 3840, current: true }],
    }) === 2);

  before = sent.length;
  select.value = '1920x1080@143998';
  (select.listeners.change ?? []).forEach((fn) => fn({ stopPropagation() {} }));
  check('choosing one sends the three numbers, not an index into the list',
    sent.slice(before).some((m) => m.type === 'output.configure' &&
      m.name === 'DP-1' && m.mode?.width === 1920 &&
      m.mode?.refresh === 143998));
  check('and the panel asks whether the screen came back',
    all(dialog(), 'settings-confirm').length === 1);

  before = sent.length;
  click(all(dialog(), 'settings-confirm-button')
    .find((b) => b.textContent === 'Keep'));
  check('Keep is what ends the compositor\'s countdown',
    sent.slice(before).some((m) => m.type === 'output.confirm'));
  check('and the question goes away with it',
    all(dialog(), 'settings-confirm').length === 0);

  before = sent.length;
  click(all(dialog(), 'settings-option').find((o) => o.textContent === '90°'));
  check('a rotation is the same provisional change',
    sent.slice(before).some((m) => m.type === 'output.configure' &&
      m.transform === '90') &&
      all(dialog(), 'settings-confirm').length === 1);

  before = sent.length;
  click(all(dialog(), 'settings-confirm-button')
    .find((b) => b.textContent === 'Revert'));
  check('and Revert takes it back without waiting out the deadline',
    sent.slice(before).some((m) => m.type === 'output.revert'));

  /* The click that is not a change. Every `output.configure` is a display
     change to the compositor: it applies it and arms the 12 s revert, even
     when the value it was handed is the one already on the screen. So
     clicking the option that is already marked current used to raise the
     Keep bar and hold Save off for 13 s, asking about a change that never
     happened. A choice that is already the value is not an edit. */
  before = sent.length;
  const activeRotation = controls('Rotation')[0].children
    .find((o) => o._classes.has('active'));
  check('the rotation the desktop is using is the one marked current',
    activeRotation?.textContent === 'Normal');
  click(activeRotation);
  check('clicking it sends no configure, because nothing would change',
    !sent.slice(before).some((m) => m.type === 'output.configure'));
  check('and raises no Keep bar, because there is nothing to keep',
    all(dialog(), 'settings-confirm').length === 0);
  check('and leaves Save enabled, because the panel is not waiting on anything',
    dialog().querySelector('.settings-save')?.disabled === false);

  before = sent.length;
  const activeScale = controls('Scale')[0].children
    .find((o) => o._classes.has('active'));
  check('the scale the desktop is using is the one marked current',
    activeScale?.textContent === '1×');
  click(activeScale);
  check('clicking it sends no configure either',
    !sent.slice(before).some((m) => m.type === 'output.configure') &&
      all(dialog(), 'settings-confirm').length === 0);

  /* The expiry half, end to end in the stubbed DOM. `settingsPending`
     arms a 13 s mirror of the compositor's 12 s deadline: when it lapses
     with no answer, the Keep bar and the disabled Save must retire
     together — a bar that outlives the decision it waited for would let
     somebody confirm a change the compositor has already undone. And
     after Keep, the cleared timer must not fire late and take the (now
     settled) panel back to asking. */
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

    before = sent.length;
    click(all(dialog(), 'settings-option').find((o) => o.textContent === '90°'));
    check('a provisional change reaching the shell raises the Keep bar',
      sent.slice(before).some((m) => m.type === 'output.configure' &&
        m.name === 'DP-1' && m.transform === '90') &&
      all(dialog(), 'settings-confirm').length === 1);
    check('the panel mirrors the deadline a touch past the compositor\'s 12 s',
      [...timers.values()].some((t) => t.ms === 13000));
    check('and Save stays disabled while the question is outstanding',
      dialog().querySelector('.settings-save')?.disabled === true);

    /* Let the mirror expire with no answer: doing nothing is Revert. */
    [...timers.values()].filter((t) => t.ms === 13000).forEach((t) => t.fn());
    timers.clear();
    check('expiry retires the Keep bar on its own',
      all(dialog(), 'settings-confirm').length === 0);
    check('and re-enables Save, because the change is settled either way',
      dialog().querySelector('.settings-save')?.disabled === false);
    check('and expiry itself sends nothing — the compositor already undid it',
      !sent.slice(before).some((m) => m.type === 'output.revert') &&
      !sent.slice(before).some((m) => m.type === 'output.confirm'));

    /* Keep again, then fire whatever the fake clock still holds: the
       cleared mirror must not resurrect the question. */
    click(all(dialog(), 'settings-option').find((o) => o.textContent === '90°'));
    check('a fresh provisional change asks again',
      all(dialog(), 'settings-confirm').length === 1);
    before = sent.length;
    click(all(dialog(), 'settings-confirm-button')
      .find((b) => b.textContent === 'Keep'));
    check('Keep sends output.confirm (cancels the compositor revert)',
      sent.slice(before).some((m) => m.type === 'output.confirm'));
    [...timers.values()].forEach((t) => t.fn());
    timers.clear();
    check('a late timer firing after Keep does not bring the question back',
      all(dialog(), 'settings-confirm').length === 0);

    /* Close/reopen inside the window: the unanswered state must survive.
       closeSettings used to clear the timer and flag, so reopening
       re-enabled Save with no Keep bar and config.save silently skipped
       the unconfirmed head while the footer claimed Saved. */
    click(all(dialog(), 'settings-option').find((o) => o.textContent === '90°'));
    check('a provisional change before close raises the Keep bar',
      all(dialog(), 'settings-confirm').length === 1);
    check('and Save is disabled while it is outstanding',
      dialog().querySelector('.settings-save')?.disabled === true);
    emit({ type: 'shell.command', command: 'settings', args: [] });
    check('closing the panel hides it',
      globalThis.__shell.settingsEl.hidden === true);
    emit({ type: 'shell.command', command: 'settings', args: [] });
    check('reopening inside the window restores the Keep bar',
      all(dialog(), 'settings-confirm').length === 1);
    check('and Save stays disabled until the question is answered',
      dialog().querySelector('.settings-save')?.disabled === true);
    check('and the Save title still names the display question',
      dialog().querySelector('.settings-save')?.title ===
        'Answer the display question before saving');
    /* The mirror kept running while closed: firing it after reopen must
       retire the bar and re-enable Save (timer survived the close). */
    [...timers.values()].filter((t) => t.ms === 13000).forEach((t) => t.fn());
    timers.clear();
    check('the surviving mirror retires the bar on expiry after reopen',
      all(dialog(), 'settings-confirm').length === 0);
    check('and re-enables Save once settled',
      dialog().querySelector('.settings-save')?.disabled === false);
    /* A change made, closed over, and reopened after its mirror has
       expired (while closed) must not resurrect a stale bar or a dead Save. */
    click(all(dialog(), 'settings-option').find((o) => o.textContent === '90°'));
    check('a fresh provisional change asks again before the second close',
      all(dialog(), 'settings-confirm').length === 1);
    emit({ type: 'shell.command', command: 'settings', args: [] });
    [...timers.values()].filter((t) => t.ms === 13000).forEach((t) => t.fn());
    timers.clear();
    emit({ type: 'shell.command', command: 'settings', args: [] });
    check('reopening after the mirror expired while closed shows no stale bar',
      all(dialog(), 'settings-confirm').length === 0);
    check('and Save is enabled, because the change is settled',
      dialog().querySelector('.settings-save')?.disabled === false);

    global.setTimeout = realTimeout;
    global.clearTimeout = realClearTimeout;
  }

  /* Saving. The panel says where, because the overlay file is a thing
     somebody may want to go and look at — or delete, which is how the config
     file is put back in charge. */
  before = sent.length;
  click(dialog().querySelector('.settings-save'));
  check('Save asks the compositor to write the settings down',
    sent.slice(before).some((m) => m.type === 'config.save'));
  emit({ type: 'config.saved', path: '/home/me/.config/viewport/settings.json' });
  check('and says where they went',
    dialog().querySelector('.settings-hint').textContent ===
      'Saved to /home/me/.config/viewport/settings.json');

  /* A save the compositor refused. It answers with an `error` whose context is
     `config.save`, and drawing that as the standing "not saved yet" hint is
     how somebody walks away believing their settings are on disk and finds
     them reverted at the next start. */
  click(dialog().querySelector('.settings-save'));
  emit({ type: 'error', context: 'config.save',
    message: 'settings.json: Read-only file system' });
  const failed = dialog().querySelector('.settings-hint');
  check('a refused save is drawn in the compositor\'s own words',
    failed?.textContent.includes('Read-only file system'));
  check('and is not the standing not-saved-yet hint',
    !failed?.textContent.includes('Save keeps them across a restart'));
  check('and is marked as a failure rather than as a hint',
    failed?.classList.contains('settings-hint-error'));

  /* The next attempt clears it before any answer has arrived, so pressing
     Save twice looks like two attempts rather than one lingering error. */
  click(dialog().querySelector('.settings-save'));
  check('trying again takes the failure off the line',
    !dialog().querySelector('.settings-hint').textContent
      .includes('Read-only file system'));
  emit({ type: 'config.saved', path: '/home/me/.config/viewport/settings.json' });
  check('and a save that works replaces it with where they went',
    dialog().querySelector('.settings-hint').textContent ===
      'Saved to /home/me/.config/viewport/settings.json');

  /* A runtime setter the compositor refused. `output.configure` and
     `config.wallpaper` answer with an `error` bearing their own context;
     drawn only in the console, a refused rotation looked applied until the
     panel's 13 s mirror retired the Keep bar, and a refused Arrange left half
     the desk moved with no word. The footer carries it the same way a refused
     save already does, saying what kind of thing did not happen. */
  click(all(dialog(), 'settings-option').find((o) => o.textContent === '90°'));
  emit({ type: 'error', context: 'output.configure',
    message: 'DP-1: no such mode' });
  const refusedChange = dialog().querySelector('.settings-hint');
  check('a refused display change is drawn in the panel footer',
    refusedChange?.textContent.includes('no such mode'));
  check('and says it was not applied rather than not saved',
    refusedChange?.textContent.startsWith('Not applied:'));
  /* The configure was refused, so the compositor armed no revert and
     nothing is waiting to be confirmed: the Keep bar the click raised
     must retire with the refusal, or it would outlive the panel's close
     (closeSettings preserves an outstanding question) and block Save in
     the next block, whose premise is a panel opening with nothing refused. */
  check('and the Keep bar retires with the refusal, since nothing was armed',
    all(dialog(), 'settings-confirm').length === 0);
  check('and Save is offered again, because there is nothing to confirm',
    dialog().querySelector('.settings-save')?.disabled === false);

  emit({ type: 'error', context: 'config.wallpaper',
    message: 'the wallpaper could not be set' });
  check('a refused wallpaper is drawn there too',
    dialog().querySelector('.settings-hint')?.textContent
      .includes('the wallpaper could not be set'));

  /* And a config message from anywhere — an editor saving the config file,
     another client on the socket — redraws the switches under the hand. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    gaps: { inner: 40, outer: 3, smart: true }, dark_mode: true });
  check('a change from outside the panel reaches the panel',
    controls('Between windows')[0]?.value === '40' &&
      controls('Dark applications')[0]?.textContent === 'On');

  /* Escape closes it, from wherever the caret ended up. The only global key
     handler in the shell, and the panel is the only surface it is for. */
  (documentListeners.keydown ?? []).forEach((fn) =>
    fn({ key: 'Escape', preventDefault() {} }));
  check('Escape closes the panel',
    globalThis.__shell.settingsEl.hidden === true);

  (documentListeners.keydown ?? []).forEach((fn) =>
    fn({ key: 'Escape', preventDefault() {} }));
  check('and pressing it again with nothing open does nothing at all',
    globalThis.__shell.settingsEl.hidden === true);

  /* A switched-off display's geometry rows stay drawn but shut.
     *
     * Naming a mode, a scale or a rotation for a dark head maps it back into
     * the compositor's space and arms the revert (`apply/output.rs`), so a
     * live row here would turn a standby monitor on under somebody who asked
     * for it dark. The Enabled switch above is the way back on, and it alone
     * stays live; everything geometry-named refuses at the handler too,
     * because the stub's `click` dispatches straight to the listener and a
     * real keyboard activation is no better behaved than that promise. */
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', make: '', model: 'Screen', serial: '',
      physical_width_mm: 344, physical_height_mm: 194,
      x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 0, usable_width: 1920, usable_height: 1080,
      scale: 1, transform: 'normal', enabled: false,
      modes: [
        { width: 1920, height: 1080, refresh: 60000,
          preferred: true, current: true },
        { width: 1920, height: 1080, refresh: 143998,
          preferred: false, current: false },
      ] },
    { name: 'HDMI-A-1', make: '', model: 'Second', serial: '',
      physical_width_mm: 600, physical_height_mm: 340,
      x: 1920, y: 0, width: 1280, height: 720,
      usable_x: 1920, usable_y: 0, usable_width: 1280, usable_height: 720,
      scale: 1, transform: 'normal', enabled: true,
      modes: [{ width: 1280, height: 720, refresh: 60000,
        preferred: true, current: true }] },
  ] });
  emit({ type: 'shell.command', command: 'settings', args: [] });
  check('a switched-off display still opens the panel',
    globalThis.__shell.settingsEl.hidden === false);

  const offSelect = all(dialog(), 'settings-select')[0];
  check('and its mode row is drawn disabled',
    offSelect?.disabled === true);
  check('and says why',
    offSelect?.title === 'Turn this display on to change this setting');
  check('and still shows the value the head carries',
    offSelect?.value === '1920x1080@60000');

  const offScale = controls('Scale')[0]?.children ?? [];
  check('and its scale row is drawn disabled',
    offScale.length > 0 && offScale.every((b) => b.disabled === true));
  check('with the carried scale still marked current',
    offScale.some((b) => b._classes.has('active') && b.textContent === '1×'));

  const offRotation = controls('Rotation')[0]?.children ?? [];
  check('and its rotation row is drawn disabled',
    offRotation.length > 0 && offRotation.every((b) => b.disabled === true));

  const offRecommended = controls('Recommended scale')[0];
  check('and the recommended-scale button is drawn disabled',
    offRecommended?.disabled === true);

  before = sent.length;
  click(offScale.find((b) => b.textContent === '2×'));
  check('clicking a scale on a dark display sends no configure',
    !sent.slice(before).some((m) => m.type === 'output.configure'));
  check('and raises no Keep bar',
    all(dialog(), 'settings-confirm').length === 0);

  before = sent.length;
  click(offRotation.find((b) => b.textContent === '90°'));
  check('clicking a rotation on a dark display sends no configure',
    !sent.slice(before).some((m) => m.type === 'output.configure'));

  before = sent.length;
  click(offRecommended);
  check('the recommended scale on a dark display sends no configure',
    !sent.slice(before).some((m) => m.type === 'output.configure'));

  before = sent.length;
  offSelect.value = '1920x1080@143998';
  (offSelect.listeners.change ?? []).forEach((fn) => fn({ stopPropagation() {} }));
  check('changing the mode on a dark display sends no configure',
    !sent.slice(before).some((m) => m.type === 'output.configure'));
  check('and leaves Save enabled, because nothing is outstanding',
    dialog().querySelector('.settings-save')?.disabled === false);

  /* The way back on is the switch, which stays live: it is the one control
     on a dark display that may name the head. */
  const enabledSwitch = controls('Enabled')[0];
  check('and the Enabled switch itself stays live',
    enabledSwitch?.disabled !== true && enabledSwitch?.textContent === 'Off');
  before = sent.length;
  click(enabledSwitch);
  check('and turning it on sends the power configure for that head',
    sent.slice(before).some((m) => m.type === 'output.configure' &&
      m.name === 'DP-1' && m.enabled === true));

  /* That click is a real provisional change, so it arms the Keep question
     (`settingsPending`) like any other: answer it, or the outstanding bar
     and the blocked Save would follow the panel into the next block and
     read as that block's own refusals. Keep is the answer that settles it
     without needing the compositor to echo a layout. */
  click(all(dialog(), 'settings-confirm-button')
    .find((b) => b.textContent === 'Keep'));
  check('and answering it leaves Save offered again',
    dialog().querySelector('.settings-save')?.disabled === false);

  /* Escape closes it again, so the teardown and the sections after this one
     see the panel shut. */
  (documentListeners.keydown ?? []).forEach((fn) =>
    fn({ key: 'Escape', preventDefault() {} }));

  /* Put the desktop back the way the sections after this one expect it.
     This block replaced the window rules and the monitor's mode list, and a
     config message replaces the rules wholesale.

     The four custom properties are removed by hand rather than sent as a
     config message, because there is no message that removes one: a config
     that omits `gaps` leaves whatever the last one set — deliberately, so a
     reload cannot silently reset a value — and the stylesheet section further
     down checks what `shell.css` itself declares, which is only visible with
     nothing overriding it. */
  for (const property of ['--gap', '--gap-outer', '--window-radius',
    '--window-border']) {
    document.documentElement.style.removeProperty(property);
  }
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    gaps: { smart: false }, border: { smart: false } });
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
}

/* --- settings fields: a refused value is shown, not silently replaced ----
 *
 * The panel sends a value only once it has been committed, but it has to say
 * something about a value it will not send *before* that — a box that took
 * `-4` and only put the old number back when the caret left it looked as
 * though it had accepted one. These check the three halves of that promise:
 * the reason is drawn while it is being typed, Save is off while it stands,
 * and Escape is the way back to the value the compositor last applied.
 *
 * Checked through the drawn panel rather than through the validators, because
 * what this feature is for is what somebody looking at the dialog sees, and
 * the DOM here is stubbed just far enough to answer that.
 * --------------------------------------------------------------------- */

{
  const all = (root, cls) => {
    const found = [];
    const stack = [...root.children];
    while (stack.length) {
      const el = stack.shift();
      if (el._classes.has(cls)) found.push(el);
      stack.push(...el.children);
    }
    return found;
  };
  const dialog = () => globalThis.__shell.settingsEl.children[0];
  const row = (label) => all(dialog(), 'settings-row')
    .find((candidate) => candidate.children[0]?.textContent === label);
  const field = (label) => row(label)?.children[1]?.children[0];
  /* The refusal line, which exists only while there is something to refuse
     and is drawn directly under the row it belongs to. */
  const notice = (label) => {
    const line = row(label)?.nextSibling;
    return line?._classes.has('settings-invalid') ? line : undefined;
  };
  const save = () => dialog().querySelector('.settings-save');
  const type = (input, value) => { input.value = value; input.dispatch('input'); };
  const key = (input, name) => (input.listeners.keydown ?? []).forEach((fn) =>
    fn({ key: name, preventDefault() {}, stopPropagation() {} }));
  const click = (el) => (el.listeners.click ?? []).forEach((fn) =>
    fn({ preventDefault() {}, stopPropagation() {} }));

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    gaps: { inner: 8, outer: 2, smart: false },
    border: { radius: 6, width: 2, smart: false },
    wallpaper: 'file:///pic/w.png', wallpaper_mode: 'fill' });
  emit({ type: 'shell.command', command: 'settings', args: [] });
  check('the settings panel opens with nothing refused',
    save().disabled === false && dialog().querySelector('.settings-invalid') === null);

  /* Typed, not committed. This is the half that did not exist: the old commit
     put the previous number back and said nothing, so the value somebody
     typed simply vanished. */
  let before = sent.length;
  const inner = field('Between windows');
  /* Past the ceiling the compositor itself enforces (`0..=1 << 20` in
     `crates/viewport/src/apply/config.rs`), because below it the desktop is
     already running the value and the box has to send it back — see the
     compositor-echoed case at the end of this block. */
  type(inner, '1048577');
  check('an out-of-range gap says which bound it missed',
    notice('Between windows')?.textContent === 'Cannot be more than 1048576.');
  check('nothing is sent while it is out of range',
    !sent.slice(before).some((m) => m.type === 'config.gaps'));
  check('and Save will not write a setting the desktop is not running',
    save().disabled === true);
  check('the button says which kind of thing it wants',
    save().title === 'Fix the settings the panel has refused before saving');

  /* Typing over it is how it is fixed, and that has to take the line away
     without the panel being rebuilt under the caret. */
  type(inner, '24');
  check('a value back in range takes the message away',
    notice('Between windows') === undefined);
  check('and Save is offered again', save().disabled === false);

  /* A fraction of a pixel is refused rather than read as its whole part:
     12.5 used to become 12 and go out, which is the same quiet substitution
     by another route. */
  before = sent.length;
  type(inner, '12.5');
  check('a fractional number is refused rather than truncated',
    notice('Between windows')?.textContent ===
      'Enter a whole number of pixels.');
  (inner.listeners.change ?? []).forEach((fn) => fn({}));
  check('and it does not commit its whole part',
    !sent.slice(before).some((m) => m.type === 'config.gaps'));

  /* Two fields at once: the gate stays shut until the last of them is fixed,
     so one escape does not carry a second mistake into a settings file. */
  type(inner, '');
  type(field('Thickness'), '-1');
  check('an empty box is refused rather than read as zero',
    notice('Between windows')?.textContent ===
      'Enter a whole number of pixels.');
  check('and a second field is refused on its own terms',
    notice('Thickness')?.textContent === 'Cannot be negative.');
  check('Save stays off while any of them is refused',
    save().disabled === true);
  type(inner, '8');
  check('fixing one of two leaves Save off', save().disabled === true);
  type(field('Thickness'), '2');
  check('and fixing the second opens it', save().disabled === false);

  /* The guard is on the action as well as the drawing: a click that somehow
     reaches the handler must not write the refused fields. */
  type(inner, '-4');
  before = sent.length;
  click(save());
  check('Save cannot be pressed into writing a refused value',
    !sent.slice(before).some((m) => m.type === 'config.save'));
  key(inner, 'Escape');
  check('and Escape is still the way back to what is applied',
    inner.value === '8' && save().disabled === false &&
      notice('Between windows') === undefined);

  /* The wallpaper is the other free-text field. Its shapes are the
     compositor's own: a path, a URL, or a CSS value. A colour by name is the
     one everybody gets wrong and the compositor refuses it, so it is refused
     here rather than sent and turned down over the socket. */
  const picture = field('Picture');
  before = sent.length;
  type(picture, 'black');
  check('a colour by name is refused as it is typed',
    notice('Picture')?.textContent ===
      'A colour has to be written as #rrggbb or rgb(…), not by name.');
  check('and Save waits for a wallpaper that means something',
    save().disabled === true);
  check('the reason is drawn under the picture row, not beside the box',
    row('Picture').nextSibling === notice('Picture'));
  key(picture, 'Enter');
  check('Enter does not send a refused wallpaper',
    !sent.slice(before).some((m) => m.type === 'config.wallpaper'));

  /* Every shape the compositor accepts, each taken straight back out of the
     refusal — the empty string included, because it is how a picture is taken
     away. The last five are `looks_like_css` shapes a narrower check once
     refused — nested parens, a vendor prefix, an underscore, a digit-led
     name — which disabled Save panel-wide over a wallpaper the desktop was
     already running. */
  for (const value of ['#1a1b26', 'transparent', 'rgb(1,2,3)',
    'linear-gradient(#1a1b26, #24283b)', 'url(/pic/wall.png)',
    'file:///pic/w.png', '~/Pictures/w.png', '/pic/w.png',
    'holiday (1).png', '',
    'linear-gradient(rgb(26,27,38),rgb(36,40,59))',
    '-webkit-linear-gradient(red,blue)', '_custom(x)', 'linear_gradient(x)',
    '2d-gradient(x)']) {
    type(picture, value);
    check(`"${value}" is a wallpaper the compositor can be given`,
      notice('Picture') === undefined && save().disabled === false);
  }

  type(picture, '~/Pictures/next.png');
  before = sent.length;
  key(picture, 'Enter');
  check('a wallpaper that means something goes out on Enter',
    sent.slice(before).find((m) => m.type === 'config.wallpaper')?.path
      === '~/Pictures/next.png');

  type(picture, 'black');
  key(picture, 'Escape');
  check('Escape puts the applied wallpaper back and takes the line with it',
    picture.value === 'file:///pic/w.png' &&
      notice('Picture') === undefined && save().disabled === false);

  /* The latch that keeps `change` from repeating what `Enter` already sent is
     set by a commit that sent something. A commit over the value the
     compositor already has sends nothing, so it must not latch either: a box
     that did kept the next edit as well, and went on dropping edits in
     silence until Escape or a redraw replaced it. */
  const unchanged = field('Around the edge');
  before = sent.length;
  unchanged.value = '2';
  (unchanged.listeners.change ?? []).forEach((fn) => fn({}));
  check('committing the value the compositor already has sends nothing',
    !sent.slice(before).some((m) => m.type === 'config.gaps'));
  before = sent.length;
  unchanged.value = '5';
  (unchanged.listeners.change ?? []).forEach((fn) => fn({}));
  check('and the edit after it still goes out',
    sent.slice(before).some((m) => m.type === 'config.gaps' && m.outer === 5));

  /* The latch still does its own job: one edit, one commit. `change` and
     `blur` both fire on the way out of a box that already sent on Enter. */
  before = sent.length;
  const once = field('Between windows');
  once.value = '11';
  key(once, 'Enter');
  (once.listeners.change ?? []).forEach((fn) => fn({}));
  (once.listeners.blur ?? []).forEach((fn) => fn({}));
  check('Enter followed by the change and blur it causes sends once',
    sent.slice(before).filter((m) => m.type === 'config.gaps').length === 1);

  /* A redraw is built from what the compositor said, and every one of those
     values was accepted — so it cannot leave a dead Save behind, and it does
     not have to remember an argument about a box it has just replaced. */
  type(field('Between windows'), '1048577');
  check('a refused gap is showing before the redraw',
    save().disabled === true);
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    gaps: { inner: 8, outer: 2, smart: false },
    border: { radius: 6, width: 2, smart: false },
    wallpaper: 'file:///pic/w.png', wallpaper_mode: 'fill' });
  check('a redraw from the compositor drops the refusal with the box',
    dialog().querySelector('.settings-invalid') === null &&
      save().disabled === false);

  (documentListeners.keydown ?? []).forEach((fn) =>
    fn({ key: 'Escape', preventDefault() {} }));
  check('and the panel still closes on Escape from anywhere else',
    globalThis.__shell.settingsEl.hidden === true);

  /* A value the compositor accepted on the way in is never one the panel
     refuses on the way out. `config.gaps` is held to `0..=1 << 20` in the
     compositor (`apply/config.rs`) and `config.border` to the same range, so a
     gap of 4000 set from the config file or the CLI renders fine; a box that
     refused it would turn Save off for every setting on the panel the moment
     that box was committed, over a desktop that is working. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    gaps: { inner: 4000, outer: 2, smart: false },
    border: { radius: 6, width: 2, smart: false },
    wallpaper: 'file:///pic/w.png', wallpaper_mode: 'fill' });
  emit({ type: 'shell.command', command: 'settings', args: [] });
  const echoed = field('Between windows');
  check('a gap above 1000 that the compositor applied is drawn as it is',
    echoed.value === '4000' &&
      document.documentElement.style.getPropertyValue('--gap') === '4000px');
  check('and the box declares the same ceiling the compositor enforces',
    echoed.max === '1048576');
  before = sent.length;
  (echoed.listeners.change ?? []).forEach((fn) => fn({}));
  check('committing a gap the compositor already applied is no refusal',
    notice('Between windows') === undefined && save().disabled === false);
  /* The edge of the range, exactly: the last pixel the compositor takes goes
     out, the first one past it is refused here. A fresh box, because the one
     above has spent its one commit — a real second edit follows a config echo,
     which redraws the panel with a new box. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    gaps: { inner: 4000, outer: 2, smart: false },
    border: { radius: 6, width: 2, smart: false },
    wallpaper: 'file:///pic/w.png', wallpaper_mode: 'fill' });
  const edge = field('Between windows');
  before = sent.length;
  type(edge, '1048576');
  check('the last value the compositor accepts is accepted here',
    notice('Between windows') === undefined && save().disabled === false);
  (edge.listeners.change ?? []).forEach((fn) => fn({}));
  check('and it reaches the compositor',
    sent.slice(before).some((m) =>
      m.type === 'config.gaps' && m.inner === 1048576));
  (documentListeners.keydown ?? []).forEach((fn) =>
    fn({ key: 'Escape', preventDefault() {} }));

  /* Put the desktop back the way the sections after this one expect it, the
     same way the panel block above does: the gaps this block set are removed
     by hand because no config message can remove one. */
  for (const property of ['--gap', '--gap-outer', '--window-radius',
    '--window-border']) {
    document.documentElement.style.removeProperty(property);
  }
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    gaps: { smart: false }, border: { smart: false } });
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
}

  {
    /* W1E-12: an output.layout that leaves physical outputs and modes alone
       still fires for every layer-shell surface. With settings open, only a
       real display change may rebuild the dialog; the identical view.query
       Config reply must not undo that guard either. */
    const sh = globalThis.__shell;
    const baseInfo = { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true };
    emit({ type: 'output.layout', outputs: [baseInfo] });
    const wasOpen = !sh.settingsEl.hidden;
    if (!wasOpen) emit({ type: 'shell.command', command: 'settings', args: [] });
    const beforePanel = sh.settingsEl.children[0];
    const cfg = { type: 'config', layout: mode, rules: HARNESS_RULES };
    emit(cfg);
    const settledPanel = sh.settingsEl.children[0];
    emit({ type: 'output.layout', outputs: [{ ...baseInfo }] });
    check('an unchanged output.layout leaves an open settings panel in place',
      settledPanel !== undefined && sh.settingsEl.children[0] === settledPanel);
    emit(cfg);
    check('the identical Config reply to view.query leaves it in place too',
      sh.settingsEl.children[0] === settledPanel);
    emit({ type: 'output.layout', outputs: [{ ...baseInfo,
      modes: [{ width: 1920, height: 1080, refresh: 60000, current: true }] }] });
    check('a changed physical output/modes list redraws the settings panel',
      beforePanel !== undefined && sh.settingsEl.children[0] !== settledPanel);
    if (!wasOpen) emit({ type: 'shell.command', command: 'settings', args: [] });
    emit({ type: 'output.layout', outputs: [baseInfo] });
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  }

/* Screen-share chooser and surviving picker key-nav suites moved to tests/shell-pickers.test.js (dropped power/radio/ANR sections skipped). */

/* Window-rule matchers moved to tests/shell-rules.test.js. */

/* --- groups -------------------------------------------------------------
 *
 * `group:auto_group` decides whether a window opened from inside a tabbed or
 * stacked container joins it. Unset keeps the historical axis rule; true
 * joins; false splits beside. `group.lock` refuses even with auto_group on —
 * Hyprland's `deny_from_group` for the whole container. The scrolling strip
 * has no tabs, so there is nothing to join there. */
if (mode !== 'scrolling') {
  const views = globalThis.__shell.views;
  const outs = globalThis.__shell.outputs;
  const workspaceOf = globalThis.__shell.workspaceOfForTest;
  const busy = new Set([...views.keys()].map((id) => workspaceOf(id)));
  const shown = new Set([...outs.values()].map((o) => o.workspace));
  const free = [1, 2, 3, 4, 5, 6, 7, 8, 9]
    .filter((n) => !busy.has(n) && !shown.has(n));
  check('groups found a workspace of its own', free.length >= 1);
  const home = free[0];

  const open = (id, app) => emit({ type: 'view.added', id, title: app,
    app_id: app, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600 });
  const findGroup = (node) => {
    if (!node || node.type === 'leaf') return null;
    if (node.layout === 'tabbed' || node.layout === 'stacked') return node;
    for (const child of node.children) {
      const found = findGroup(child);
      if (found) return found;
    }
    return null;
  };

  emit({ type: 'shell.command', command: 'workspace.switch',
    args: [String(home)] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    group: { auto_group: true } });
  open(100, 'a');
  emit({ type: 'view.focused', id: 100 });
  emit({ type: 'shell.command', command: 'layout.tabbed', args: [] });
  open(101, 'b');
  check('auto_group on joins the focused group',
    findGroup(globalThis.__shell.workspaces.get(home))?.children.length === 2);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    group: { auto_group: false } });
  emit({ type: 'view.focused', id: 100 });
  open(102, 'c');
  check('auto_group off splits beside the group',
    findGroup(globalThis.__shell.workspaces.get(home))?.children.length === 2);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    group: { auto_group: true } });
  emit({ type: 'view.focused', id: 100 });
  emit({ type: 'shell.command', command: 'group.lock', args: [] });
  open(103, 'd');
  check('a locked group refuses even with auto_group on',
    findGroup(globalThis.__shell.workspaces.get(home))?.children.length === 2);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, group: {} });
}

/* --- group rule matcher -------------------------------------------------
 *
 * Hyprland's `group` matcher: grouped windows only — windows inside a
 * tabbed or stacked container. Re-evaluated on view.props, when the tree
 * knows where the window sits; at open time nothing is placed yet, so it
 * matches nothing there. */
if (mode !== 'scrolling') {
  const views = globalThis.__shell.views;
  const outs = globalThis.__shell.outputs;
  const workspaceOf = globalThis.__shell.workspaceOfForTest;
  const busy = new Set([...views.keys()].map((id) => workspaceOf(id)));
  const shown = new Set([...outs.values()].map((o) => o.workspace));
  const free = [1, 2, 3, 4, 5, 6, 7, 8, 9]
    .filter((n) => !busy.has(n) && !shown.has(n));
  const home = free[0];

  const open = (id, app) => emit({ type: 'view.added', id, title: app,
    app_id: app, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600 });
  emit({ type: 'shell.command', command: 'workspace.switch',
    args: [String(home)] });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    group: { auto_group: true } });
  open(104, 'tab-one');
  emit({ type: 'view.focused', id: 104 });
  emit({ type: 'shell.command', command: 'layout.tabbed', args: [] });
  open(105, 'tab-two');

  /* The config handler reapplies to every window itself, so the denial
     arrives with it — mark before it goes out. */
  let mark = sent.length;
  emit({ type: 'config', layout: mode, rules: [
    { match: { group: true }, capture: false },
  ] });
  check('a grouped window matches the group matcher',
    sent.slice(mark).some((m) => m.type === 'view.capture'
      && m.id === 105 && m.capture === false));

  mark = sent.length;
  emit({ type: 'config', layout: mode, rules: [
    { match: { group: false }, capture: false },
  ] });
  check('a grouped window does not match group:false',
    !sent.slice(mark).some((m) => m.type === 'view.capture'
      && m.id === 105 && m.capture === false));

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, group: {} });
  for (const id of [104, 105]) emit({ type: 'view.removed', id });
}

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
  if (mode !== 'canvas') {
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
  if (mode !== 'canvas') {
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

  /* The not-responding dialog: view.anr shows it, a click answers, and
   * view.anr_resolved (or the window going) takes it down. */
  {
    const before = sent.length;
    emit({ type: 'view.anr', id: 97, app_id: 'stuck', title: 'Stuck Window' });
    check('view.anr shows the not-responding dialog', anrEl.hidden === false);
    check('and names the window',
      anrEl.querySelector('.screencast-help').textContent.includes('Stuck Window'));
    check('and reports an overlay rectangle',
      sent.slice(before).some((m) => m.type === 'shell.overlay'));

    const rows = anrEl.querySelector('.screencast-list').children;
    const mark = sent.length;
    rows[1].click();
    check('Force Quit sends view.anr_resolve quit',
      sent.slice(mark).some((m) => m.type === 'view.anr_resolve'
        && m.id === 97 && m.action === 'quit'));
    check('and the dialog goes', anrEl.hidden === true);

    emit({ type: 'view.anr', id: 98, app_id: 'slow', title: 'Slow' });
    check('a second window shows the dialog again', anrEl.hidden === false);
    emit({ type: 'view.anr_resolved', id: 98 });
    check('view.anr_resolved hides it', anrEl.hidden === true);

    emit({ type: 'view.anr', id: 99, app_id: 'gone', title: 'Gone' });
    emit({ type: 'view.removed', id: 99 });
    check('a window going takes its dialog with it', anrEl.hidden === true);
  }

  /* Two windows going quiet at once: the second view.anr used to replace
   * the first dialog (and anrId) outright, so the first window was never
   * shown at all — its resolve was ignored as stale and it was silently
   * auto-waited when its grace ran out. The second must wait its turn:
   * answering the first brings the queued one up, still naming its own
   * window, and a resolve for a queued window (its grace, or its pong
   * beating the dialog to it) drops it without disturbing the open one. */
  {
    const helpNames = (name) =>
      anrEl.querySelector('.screencast-help')?.textContent.includes(name);
    const waitRow = () => anrEl.querySelector('.screencast-list').children[0];

    emit({ type: 'view.anr', id: 111, app_id: 'first', title: 'First Stuck' });
    emit({ type: 'view.anr', id: 112, app_id: 'second', title: 'Second Stuck' });
    check('a second ANR does not replace the open dialog',
      anrEl.hidden === false && helpNames('First Stuck')
      && !helpNames('Second Stuck'));

    const answeredFirst = sent.length;
    waitRow().click();
    check('Wait answers the first window, not the second',
      sent.slice(answeredFirst).some((m) => m.type === 'view.anr_resolve'
        && m.id === 111 && m.action === 'wait'));
    check('and the queued ANR comes up next, naming its own window',
      anrEl.hidden === false && helpNames('Second Stuck'));

    emit({ type: 'view.anr_resolved', id: 112 });
    check('resolving the queued dialog then hides it', anrEl.hidden === true);

    /* The compositor answering a queued window itself — grace expiry while
       it waited its turn, or a pong that lands first — must drop it from
       the queue, not advance past or hide the dialog that is up. */
    emit({ type: 'view.anr', id: 113, app_id: 'first', title: 'First Again' });
    emit({ type: 'view.anr', id: 114, app_id: 'second', title: 'Second Again' });
    emit({ type: 'view.anr_resolved', id: 114 });
    check('a queued ANR resolved underneath leaves the open one up',
      anrEl.hidden === false && helpNames('First Again'));
    waitRow().click();
    check('and answering the open one does not resurrect the dropped one',
      anrEl.hidden === true);

    /* Likewise a queued window that goes away: dropped from the queue, so
       answering the open dialog does not bring up a question about a
       window that no longer exists. */
    emit({ type: 'view.anr', id: 115, app_id: 'first', title: 'First Thrice' });
    emit({ type: 'view.anr', id: 116, app_id: 'second', title: 'Second Thrice' });
    emit({ type: 'view.removed', id: 116 });
    check('a queued window going leaves the open dialog up',
      anrEl.hidden === false && helpNames('First Thrice'));
    waitRow().click();
    check('and does not bring its dialog up afterwards', anrEl.hidden === true);
  }

  /* A dialog can now come down with no user action at all: the compositor
   * answers an unanswered one as "wait" once its grace is up
   * (crates/viewport/src/anr.rs, ANR_GRACE). It holds the keyboard while it is
   * up, so an eased dialog that forgot to hand it back would swallow every key
   * meant for the window underneath — the opposite of what easing it is for. */
  {
    emit({ type: 'view.added', id: 101, title: 'Behind', app_id: 'behind',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      width: 800, height: 600 });
    emit({ type: 'view.focused', id: 101 });
    emit({ type: 'view.anr', id: 100, app_id: 'stuck', title: 'Stuck' });
    check('the dialog holds the keyboard it took', anrEl.hidden === false);
    const easedFrom = sent.length;
    emit({ type: 'view.anr_resolved', id: 100 });
    check('a dialog the compositor eased takes itself down',
      anrEl.hidden === true);
    check('and hands the keyboard back to the window it took it from',
      sent.slice(easedFrom).some((m) => m.type === 'view.focus' && m.id === 101));
    emit({ type: 'view.removed', id: 101 });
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

/* J5: a session weight below the layout floor must not make a divider drag
 * write a negative flex-grow. */
{
  const { safeWeight, shift, min } = globalThis.__shell.resizeForTest;
  check('a restored weight below the floor comes back at the floor',
    safeWeight(0.01) >= min);
  const a = { weight: 0.01 };
  const b = { weight: 0.01 };
  shift(a, b, 0.5);
  check('a divider drag between tiny weights keeps both non-negative',
    a.weight > 0 && b.weight > 0
    && a.weight + b.weight > 0);
}

/* J6: a huge saved canvas place must not become an infinite viewport. */
{
  const sanitize = globalThis.__shell.canvasForTest.sanitize;
  const clean = sanitize({
    places: [{
      app: 'ghost', workspace: 1,
      x: 1e308, y: 1e308, width: 1e308, height: 1e308,
    }],
    viewports: {},
  });
  check('a huge saved canvas place is refused', clean.places.length === 0);

  const viewport = globalThis.__shell.canvasForTest.fit(
    [{ id: 1, rect: { x: 1e308, y: 1e308, width: 1e308, height: 1e308 } }],
    { width: 1920, height: 1080 });
  check('fit over a huge place stays finite',
    Number.isFinite(viewport.x) && Number.isFinite(viewport.y)
    && Number.isFinite(viewport.zoom));
}

if (mode === 'tiling') {
  /* J2: closing the only sibling of a tabbed group must not dissolve it. */
  const sh = globalThis.__shell;
  const ws = sh.workspaceOfForTest(1);
  sh.workspaces.set(ws, {
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children: [
      { type: 'leaf', id: 1, weight: 1 },
      {
        type: 'split', dir: 'vertical', layout: 'tabbed', active: 0, weight: 1,
        children: [
          { type: 'leaf', id: 2, weight: 1 },
          { type: 'leaf', id: 3, weight: 1 },
        ],
      },
    ],
  });
  emit({ type: 'view.focused', id: 1 });
  emit({ type: 'view.removed', id: 1 });
  const group = sh.workspaces.get(ws)?.children?.[0];
  check('a lone tabbed group stays a tabbed group',
    sh.workspaces.get(ws)?.children?.length === 1
    && group?.layout === 'tabbed'
    && group?.children?.length === 2);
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

/* J1: the overview must survive the last output going away. */
{
  const sh = globalThis.__shell;
  if (!sh.overviewActiveForTest) {
    emit({ type: 'shell.command', command: 'layout.overview', args: [] });
  }
  check('the overview is up before the last output goes',
    sh.overviewActiveForTest === true);
  let threw = null;
  try {
    emit({ type: 'output.layout', outputs: [] });
  } catch (error) {
    threw = error;
  }
  check('losing the last output in the overview does not throw', !threw);
  check('and the overview is cleared with it',
    sh.overviewActiveForTest === false);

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
  emit({ type: 'shell.command', command: 'notifications.dnd', args: ['off'] });
  emit({ type: 'screencast.active', active: false });
  /* A live popup from an earlier check would be rehomed rather than counted
     against this one; clear the strip through the real path first. */
  emit({ type: 'shell.command', command: 'notifications.dnd', args: ['on'] });
  emit({ type: 'shell.command', command: 'notifications.dnd', args: ['off'] });
  check('the popup strip is empty before the flood', strip.children.length === 0);

  const realTo = global.gsap.to;
  const realSetTimeout = global.setTimeout;
  let fallbacks = 0;
  global.gsap.to = () => {}; // the exit tween never finishes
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
    global.gsap.to = realTo;
    global.setTimeout = realSetTimeout;
  }
  check('a popup flood keeps the DOM at the cap', strip.children.length <= 8);
  check('and arms no exit fallback for an evicted popup', fallbacks === 0);

  for (let i = 12; i < 20; i++) {
    emit({ type: 'notification.close', id: 1000 + i });
  }
}

/* U7: one throwing extension cannot wedge the desktop.
 *
 * The single 'viewport' listener runs third-party widget code inline on the
 * config path, and the initial-config gate sits at the end of that path: a
 * throw in a widget's mount used to abort the config message before the gate
 * opened, so every later view message queued in pendingViewReplay for ever —
 * the desktop came up with no windows and stayed that way, because the next
 * config threw at the same place. These are the layers that stop that: the
 * extension calls are contained, the dispatch is contained, and the gate opens
 * in a finally however the config's own pass went. */
{
  const sh = globalThis.__shell;
  let quietUpdates = 0;
  sh.registerWidget('boom', {
    mount() { throw new Error('boom mount'); },
    update() { throw new Error('boom update'); },
    destroy() { throw new Error('boom destroy'); },
  });
  sh.registerWidget('quiet', {
    mount() {},
    update() { quietUpdates += 1; },
    destroy() { quietUpdates += 100; },
  });

  /* Back to the state a fresh page starts in: no config has been applied, so
     view messages wait for the one that is coming. */
  sh.initialConfigReadyForTest = false;
  emit({ type: 'view.added', id: 901, title: 'held', app_id: 'held',
    tag: null, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600 });
  check('a view arriving before the first config waits for it',
    !sh.views.has(901) && sh.pendingViewReplayForTest.length === 1);

  emit({ type: 'config', layout: mode, bar_widgets: [
    { type: 'custom', name: 'boom', options: {} },
    { type: 'custom', name: 'quiet', options: {} },
  ] });
  check('a throwing widget mount cannot keep the config gate shut',
    sh.initialConfigReadyForTest === true);
  check('and the held window is replayed onto the desktop',
    sh.views.has(901) && sh.pendingViewReplayForTest.length === 0);
  check('the widget after the throwing one still mounted',
    quietUpdates >= 1);

  /* The per-tick update: one throw must not take the rest of the list down
     with it, since the list is drawn on every status sample. */
  const before = quietUpdates;
  emit({ type: 'status.update', cpu: -1, memory: -1, load: 0,
    net_rx: 0, net_tx: 0, disk_free: 0, disk_total: 0,
    mounts: [], volume: 0.45, muted: false });
  check('a throwing update does not stop the widgets after it',
    quietUpdates > before);

  /* Re-syncing the bar tears the dropped widget down; a throwing destroy is
     contained the same way, and the sync must complete. */
  let threw = null;
  try {
    emit({ type: 'config', layout: mode, bar_widgets: [
      { type: 'custom', name: 'quiet', options: {} },
    ] });
  } catch (error) {
    threw = error;
  }
  check('a throwing destroy cannot break a re-synced bar', !threw);

  /* A malformed message is data, not a script: no `type` to dispatch on is a
     message to drop, not a TypeError to raise into the page. */
  threw = null;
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
     failing the rule re-apply, which is one of the places extension code runs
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

if (mode === 'tiling') {
  /* J7: Hyprland's group drag paths — a window dropped on a group joins it, a
   * group dropped on another merges the two, and a window moved to a workspace
   * holding one group joins it when the rule asks. */
  const sh = globalThis.__shell;
  const openWindow = (id) => emit({ type: 'view.added', id, title: `grp ${id}`,
    app_id: 'grp', tag: null, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 400, height: 300 });
  const leafParent = (node, id) => {
    if (!node || node.type === 'leaf') return null;
    for (const child of node.children) {
      if (child.type === 'leaf' && child.id === id) return node;
      const found = leafParent(child, id);
      if (found) return found;
    }
    return null;
  };

  /* A window dragged over a group becomes one of its tabs. The workspace is
     the one the windows land on, and the tree it had is put back at the end. */
  for (const id of [970, 971, 972]) openWindow(id);
  const ws = sh.workspaceOfForTest(970);
  const savedTree = sh.workspaces.get(ws);
  const groupTree = (extra) => ({
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children: [
      { type: 'split', dir: 'vertical', layout: 'tabbed', active: 0, weight: 1,
        children: [{ type: 'leaf', id: 970, weight: 1 },
          { type: 'leaf', id: 971, weight: 1 }] },
      extra ?? { type: 'leaf', id: 972, weight: 1 },
    ],
  });
  sh.workspaces.set(ws, groupTree());
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    group: { drag_into_group: true } });
  emit({ type: 'view.focused', id: 972 });
  emit({ type: 'shell.command', command: 'layout.move.delta',
    args: [972, 0, 0] });
  check('a dragged window floats under the hand',
    sh.floatingForTest(972) !== null);
  emit({ type: 'shell.command', command: 'layout.drag.end', args: [] });
  check('a window dropped on a group becomes one of its tabs',
    leafParent(sh.workspaces.get(ws), 972)?.layout === 'tabbed'
    && sh.floatingForTest(972) === null);

  /* With the rule off, the same drop leaves the window floating. */
  sh.workspaces.set(ws, groupTree());
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    group: { drag_into_group: false } });
  emit({ type: 'view.focused', id: 972 });
  emit({ type: 'shell.command', command: 'layout.move.delta',
    args: [972, 0, 0] });
  emit({ type: 'shell.command', command: 'layout.drag.end', args: [] });
  check('drag_into_group off leaves the window floating',
    sh.floatingForTest(972) !== null);
  emit({ type: 'view.removed', id: 970 });
  emit({ type: 'view.removed', id: 971 });
  emit({ type: 'view.removed', id: 972 });

  /* A group dragged by its tab strip onto another merges into it. */
  for (const id of [973, 974, 975, 976]) openWindow(id);
  sh.workspaces.set(ws, {
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children: [
      { type: 'split', dir: 'vertical', layout: 'tabbed', active: 0, weight: 1,
        children: [{ type: 'leaf', id: 973, weight: 1 },
          { type: 'leaf', id: 974, weight: 1 }] },
      { type: 'split', dir: 'vertical', layout: 'tabbed', active: 0, weight: 1,
        children: [{ type: 'leaf', id: 975, weight: 1 },
          { type: 'leaf', id: 976, weight: 1 }] },
    ],
  });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    group: { drag_into_group: false, merge_groups_on_drag: true } });
  emit({ type: 'view.focused', id: 973 });
  const twoGroups = sh.workspaces.get(ws);
  const sourceGroup = twoGroups?.children?.[0];
  const sourceTabs = sh.groupElementForTest(sourceGroup)?.children?.[0];
  check('a group is rendered with its own tab strip', sourceTabs != null);
  for (const fn of sourceTabs.listeners.mousedown ?? []) {
    fn({ clientX: 100, clientY: 100 });
  }
  window.dispatchEvent({ type: 'mousemove', clientX: 130, clientY: 130 });
  window.dispatchEvent({ type: 'mouseup' });
  const mergedRoot = sh.workspaces.get(ws);
  const merged = mergedRoot?.children?.length === 1 ? mergedRoot.children[0] : null;
  check('a group dropped on another merges into one',
    merged?.layout === 'tabbed'
      && merged.children.map((child) => child.id).join(',')
        === '975,976,973,974');

  /* With merging off, the same drag leaves the two groups apart. */
  sh.workspaces.set(ws, {
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children: [
      { type: 'split', dir: 'vertical', layout: 'tabbed', active: 0, weight: 1,
        children: [{ type: 'leaf', id: 973, weight: 1 },
          { type: 'leaf', id: 974, weight: 1 }] },
      { type: 'split', dir: 'vertical', layout: 'tabbed', active: 0, weight: 1,
        children: [{ type: 'leaf', id: 975, weight: 1 },
          { type: 'leaf', id: 976, weight: 1 }] },
    ],
  });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    group: { merge_groups_on_drag: false } });
  emit({ type: 'view.focused', id: 973 });
  const apart = sh.workspaces.get(ws);
  const apartTabs = sh.groupElementForTest(apart?.children?.[0])?.children?.[0];
  for (const fn of apartTabs.listeners.mousedown ?? []) {
    fn({ clientX: 100, clientY: 100 });
  }
  window.dispatchEvent({ type: 'mousemove', clientX: 130, clientY: 130 });
  window.dispatchEvent({ type: 'mouseup' });
  check('merge_groups_on_drag off leaves the groups apart',
    sh.workspaces.get(ws)?.children?.length === 2);
  for (const id of [973, 974, 975, 976]) emit({ type: 'view.removed', id });

  /* A window moved to a workspace whose only visible window is a group joins
   * that group, when the rule asks for it. */
  for (const id of [977, 978, 979]) openWindow(id);
  const awayWorkspace = 8;
  sh.workspaces.set(awayWorkspace, {
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children: [
      { type: 'split', dir: 'vertical', layout: 'tabbed', active: 0, weight: 1,
        children: [{ type: 'leaf', id: 977, weight: 1 },
          { type: 'leaf', id: 978, weight: 1 }] },
    ],
  });
  sh.workspaces.set(ws, {
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children: [{ type: 'leaf', id: 979, weight: 1 }],
  });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    group: { group_on_movetoworkspace: true } });
  emit({ type: 'view.focused', id: 979 });
  emit({ type: 'shell.command', command: 'workspace.move', args: [awayWorkspace] });
  check('a window moved onto a group workspace joins the group',
    leafParent(sh.workspaces.get(awayWorkspace), 979)?.layout === 'tabbed');
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    group: { group_on_movetoworkspace: false } });
  sh.workspaces.set(ws, {
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children: [{ type: 'leaf', id: 979, weight: 1 }],
  });
  sh.workspaces.set(awayWorkspace, {
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children: [
      { type: 'split', dir: 'vertical', layout: 'tabbed', active: 0, weight: 1,
        children: [{ type: 'leaf', id: 977, weight: 1 },
          { type: 'leaf', id: 978, weight: 1 }] },
    ],
  });
  emit({ type: 'view.focused', id: 979 });
  emit({ type: 'shell.command', command: 'workspace.move', args: [awayWorkspace] });
  check('group_on_movetoworkspace off leaves it its own window',
    leafParent(sh.workspaces.get(awayWorkspace), 979)?.layout !== 'tabbed');
  for (const id of [977, 978, 979]) emit({ type: 'view.removed', id });
  if (savedTree !== undefined) sh.workspaces.set(ws, savedTree);
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    group: { drag_into_group: true, merge_groups_on_drag: true,
      group_on_movetoworkspace: false } });
}

/* Title/tooltip checks moved to tests/shell-layout.test.js (dropped tab-strip cases skipped). */

/* --- pure layout-tree characterization (tiling, collapse, dynamic) ---- */
{
  const sh = globalThis.__shell;
  const groupNode = {
    type: 'split', dir: 'horizontal', layout: 'tabbed', active: 1, weight: 1,
    children: [
      { type: 'leaf', id: 9901, weight: 1 },
      { type: 'leaf', id: 9902, weight: 1 },
    ],
  };
  check('visibleLeaves returns only the active child of a tabbed group',
    sh.visibleLeavesForTest(groupNode).map((n) => n.id).join(',') === '9902');
  check('containsNode finds nested leaf and rejects absent leaf',
    sh.containsNodeForTest(groupNode, groupNode.children[1])
      && !sh.containsNodeForTest(groupNode, { type: 'leaf', id: 9903 }));

  const nestedTiling = {
    type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1,
    children: [{
      type: 'split', dir: 'vertical', layout: 'split', active: 0, weight: 0.3,
      children: [
        { type: 'leaf', id: 9910, weight: 0.4 },
        { type: 'split', dir: 'horizontal', layout: 'split', active: 0, weight: 1, children: [] },
      ],
    }],
  };
  sh.collapseForTest(nestedTiling, true, 1);
  if (mode === 'tiling') {
    check('collapse flattens single-child tiling split and resets lone child weight',
      nestedTiling.dir === 'vertical'
        && nestedTiling.children.length === 1
        && nestedTiling.children[0].id === 9910
        && nestedTiling.children[0].weight === 1);
  } else if (mode === 'scrolling') {
    check('collapse preserves lone column split on scrolling workspace root',
      nestedTiling.dir === 'horizontal'
        && nestedTiling.children.length === 1
        && nestedTiling.children[0].type === 'split'
        && nestedTiling.children[0].weight === 1);
  }

  const mRoot1 = sh.newSplitForTest('vertical');
  const m1 = sh.masterStackForTest([10], mRoot1);
  check('masterStack with 1 window puts 1 leaf under horizontal root',
    mRoot1.dir === 'horizontal' && m1.length === 1 && m1[0].id === 10);
  const mRoot3 = sh.newSplitForTest('vertical');
  const m3 = sh.masterStackForTest([10, 11, 12], mRoot3);
  check('masterStack with 3 windows pairs master with vertical stack',
    mRoot3.dir === 'horizontal'
      && m3.length === 2
      && m3[0].id === 10
      && m3[1].dir === 'vertical'
      && m3[1].children.map((c) => c.id).join(',') === '11,12');

  const g5 = sh.gridForTest.build([1, 2, 3, 4, 5], 1920, 1080);
  const gRowCounts = g5.children.map((r) => (r.type === 'leaf' ? 1 : r.children.length));
  const gIds = g5.children.flatMap((r) => (r.type === 'leaf' ? [r.id] : r.children.map((c) => c.id)));
  check('grid lays out 5 windows on 16:9 as rows of 3 and 2',
    g5.dir === 'vertical'
      && gRowCounts.join(',') === '3,2'
      && gIds.join(',') === '1,2,3,4,5');
  check('bspPick splits horizontally when width >= height and vertically otherwise',
    sh.bspPickForTest(1920, 1080) === 'horizontal'
      && sh.bspPickForTest(1080, 1920) === 'vertical');
}

/* --- tiling split/move/close edge cases -------------------------------- *
 *
 * The cases above exercise consume/expel in the scrolling strip and a close
 * beside a flat neighbour. What they do not reach is the manual tiling tree
 * itself: a repeated split in one axis, a move across a neighbour, a column
 * holding more than a pair, a close inside a nest, and fullscreen/minimized
 * over a nested tree. Each sub-case runs on its own workspace so no tree is
 * shared with a later section, and each restores the plain rules and the
 * first workspace it leaves behind. */
if (mode === 'tiling') {
  const sh = globalThis.__shell;
  const homeWs = sh.outputs.get(sh.activeOutput).workspace;
  const openTile = (id) => emit({ type: 'view.added', id,
    title: `edge ${id}`, app_id: 'edge', tag: null, output: 'DP-1',
    min_width: 0, min_height: 0, floating: false, minimized: false,
    width: 800, height: 600 });
  const go = (ws) => emit({ type: 'shell.command',
    command: 'workspace.switch', args: [String(ws)] });
  const leafIds = (node) => node == null ? []
    : node.type === 'leaf' ? [node.id]
    : (node.children ?? []).flatMap(leafIds);
  const orderOf = (ws, ...ids) => leafIds(sh.workspaces.get(ws))
    .filter((id) => ids.includes(id));
  const parentOf = (node, id) => {
    if (!node || node.type === 'leaf') return null;
    for (const child of node.children ?? []) {
      if (child.type === 'leaf' && child.id === id) return node;
      const found = parentOf(child, id);
      if (found) return found;
    }
    return null;
  };
  const shapeOf = (node) => node == null ? null
    : node.type === 'leaf' ? node.id
    : { dir: node.dir, layout: node.layout ?? 'split',
        children: (node.children ?? []).map(shapeOf) };

  /* Splitting twice in the same axis grows one flat container, not a nest:
     the second split sees a parent already running that way and simply
     inserts beside the focused window. */
  {
    const ws = 8101;
    go(ws);
    for (const id of [81011, 81012]) openTile(id);
    emit({ type: 'view.focused', id: 81012 });
    emit({ type: 'shell.command', command: 'layout.split',
      args: ['horizontal'] });
    openTile(81013);
    emit({ type: 'shell.command', command: 'layout.split',
      args: ['horizontal'] });
    openTile(81014);
    const root = sh.workspaces.get(ws);
    check('splitting twice horizontally keeps one flat row of four',
      root?.dir === 'horizontal'
      && root.children.length === 4
      && root.children.every((c) => c.type === 'leaf')
      && orderOf(ws, 81011, 81012, 81013, 81014).join(',') === '81011,81012,81013,81014');
    check('each split landed right of the focused window',
      root?.children?.[3]?.id === 81014);
    for (const id of [81011, 81012, 81013, 81014]) emit({ type: 'view.removed', id });
  }

  /* The other axis is the contrasting case: a vertical split of a window
     already in a horizontal row wraps it in its own vertical container
     rather than flattening the row. */
  {
    const ws = 8102;
    go(ws);
    for (const id of [81021, 81022]) openTile(id);
    emit({ type: 'view.focused', id: 81022 });
    emit({ type: 'shell.command', command: 'layout.split',
      args: ['vertical'] });
    openTile(81023);
    const root = sh.workspaces.get(ws);
    const wrap = root?.children?.[1];
    check('a vertical split nests under the focused column',
      root?.dir === 'horizontal' && root.children.length === 2
      && wrap?.type === 'split' && wrap.dir === 'vertical'
      && wrap.children.map((c) => c.id).join(',') === '81022,81023');
  }

  /* Moving a window to the opposite side of its neighbour. Along the
     parent's axis a move swaps, so two moves right carry the leftmost
     window to the far end; the same window then cannot move further, and
     the failed move leaves the tree untouched rather than handing it to
     the next monitor. */
  {
    const ws = 8102;
    go(ws);
    emit({ type: 'view.focused', id: 81021 });
    emit({ type: 'shell.command', command: 'window.move', args: ['right'] });
    check('moving right enters the neighbouring container',
      orderOf(ws, 81021, 81022, 81023).join(',') === '81021,81022,81023'
      && shapeOf(sh.workspaces.get(ws))?.dir === 'vertical');
    emit({ type: 'view.focused', id: 81021 });
    emit({ type: 'shell.command', command: 'window.move', args: ['right'] });
    check('a move at the far end of the nest leaves it on the opposite side',
      orderOf(ws, 81021, 81022, 81023).join(',') === '81021,81022,81023'
      && parentOf(sh.workspaces.get(ws), 81021) === sh.workspaces.get(ws));
    const beforeEdge = JSON.stringify(shapeOf(sh.workspaces.get(ws)));
    const outMark = sent.length;
    emit({ type: 'shell.command', command: 'window.move', args: ['right'] });
    check('a move past the far side changes nothing on this workspace',
      JSON.stringify(shapeOf(sh.workspaces.get(ws))) === beforeEdge);
    check('instead of carrying the window to another monitor',
      sh.workspaceOfForTest(81021) === ws
      && !sent.slice(outMark).some((m) => m.type === 'view.focus'
        && m.id !== 81021));
    emit({ type: 'view.focused', id: 81021 });
    emit({ type: 'shell.command', command: 'window.move', args: ['left'] });
    check('moving left promotes it back out of the nest',
      orderOf(ws, 81021, 81022, 81023).join(',') === '81021,81022,81023');
    for (const id of [81021, 81022, 81023]) emit({ type: 'view.removed', id });
  }

  /* Moving across the parent's axis promotes the window into the
     grandparent, beside the whole container it left — here out of its
     vertical nest and to the right of the nest, at the root's own level. */
  {
    const ws = 8103;
    go(ws);
    for (const id of [81031, 81032]) openTile(id);
    emit({ type: 'view.focused', id: 81032 });
    emit({ type: 'shell.command', command: 'layout.split',
      args: ['vertical'] });
    openTile(81033);
    emit({ type: 'view.focused', id: 81032 });
    emit({ type: 'shell.command', command: 'window.move', args: ['up'] });
    const root = sh.workspaces.get(ws);
    check('moving across the axis promotes the window out of its nest',
      shapeOf(root)?.dir === 'vertical'
      && root.children[0]?.id === 81032
      && parentOf(root, 81032) === root
      && orderOf(ws, 81031, 81033).join(',') === '81031,81033');
    check('and no window was lost in the promotion',
      orderOf(ws, 81031, 81032, 81033).join(',') === '81032,81031,81033');
    for (const id of [81031, 81032, 81033]) emit({ type: 'view.removed', id });
  }

  /* Consume and expel over a column with three windows. Consume pulls the
     first window of the next column in below the focused one; expelling
     pushes the focused window back out as its own column. Run twice each
     way so a 3+ column is the thing actually being taken apart and put
     back, and so the inverse pair ends where it started. */
  {
    const ws = 8104;
    go(ws);
    for (const id of [81041, 81042, 81043, 81044, 81045]) openTile(id);
    emit({ type: 'view.focused', id: 81041 });
    emit({ type: 'shell.command', command: 'layout.consume', args: [] });
    emit({ type: 'shell.command', command: 'layout.consume', args: [] });
    let root = sh.workspaces.get(ws);
    let column = root?.children?.[0];
    check('consume twice stacks the next two windows under the focused one',
      column?.type === 'split' && column.dir === 'vertical'
      && column.children.map((c) => c.id).join(',') === '81041,81042,81043');
    check('and the strip is two columns shorter for it',
      root?.children?.length === 3
      && orderOf(ws, 81041, 81042, 81043, 81044, 81045).join(',')
        === '81041,81042,81043,81044,81045');

    emit({ type: 'shell.command', command: 'layout.expel', args: [] });
    root = sh.workspaces.get(ws);
    column = root?.children?.[0];
    check('expelling the focused window gives it a column of its own',
      root?.children?.length === 4
      && root.children[1]?.id === 81041
      && column?.children?.map((c) => c.id).join(',') === '81042,81043');

    emit({ type: 'view.focused', id: 81042 });
    emit({ type: 'shell.command', command: 'layout.expel', args: [] });
    root = sh.workspaces.get(ws);
    check('expelling again leaves a plain column rather than a one-window stack',
      root?.children?.length === 5
      && root.children[1]?.id === 81042
      && ![...root.children].some((c) => c.type === 'split'
        && c.children.length === 1));
    check('and every window is still on the workspace',
      orderOf(ws, 81041, 81042, 81043, 81044, 81045).length === 5);
    for (const id of [81041, 81042, 81043, 81044, 81045]) {
      emit({ type: 'view.removed', id });
    }
  }

  /* Closing the focused window inside a nested split. The successor is the
     sibling it shared the inner container with — before it in that
     container, then after it — not the first window on the workspace, and
     the singly-occupied nest is inlined away once its last-but-one window
     goes. */
  {
    const ws = 8105;
    go(ws);
    for (const id of [81051, 81052, 81055]) openTile(id);
    emit({ type: 'view.focused', id: 81052 });
    emit({ type: 'shell.command', command: 'layout.split',
      args: ['vertical'] });
    openTile(81053);
    openTile(81054);
    emit({ type: 'view.focused', id: 81053 });

    let mark = sent.length;
    emit({ type: 'view.removed', id: 81053 });
    let focus = sent.slice(mark).find((m) => m.type === 'view.focus');
    check('closing the middle of a nest focuses its previous sibling',
      focus?.id === 81052);
    let root = sh.workspaces.get(ws);
    check('and the nest keeps its other two windows',
      orderOf(ws, 81051, 81052, 81054, 81055).join(',') === '81051,81052,81054,81055'
      && [81051, 81052, 81054].every((id) => sh.workspaceOfForTest(id) === ws));

    emit({ type: 'view.focused', id: 81052 });
    mark = sent.length;
    emit({ type: 'view.removed', id: 81052 });
    focus = sent.slice(mark).find((m) => m.type === 'view.focus');
    check('closing the first of the inlined row focuses its neighbour in the tree',
      focus?.id === 81051);
    root = sh.workspaces.get(ws);
    check('and closing it inlines the row one window further',
      shapeOf(root)?.dir === 'vertical'
      && orderOf(ws, 81051, 81054, 81055).join(',') === '81051,81054,81055');
    for (const id of [81051, 81054, 81055]) emit({ type: 'view.removed', id });
  }

  /* Fullscreen and minimized over the same nested tree. Fullscreen covers
     the output without the leaf leaving its container; minimizing hides the
     leaf but keeps its slot, so the nest still holds it and a sibling is
     what the eye falls on. */
  {
    const ws = 8106;
    go(ws);
    for (const id of [81061, 81062, 81063]) openTile(id);
    emit({ type: 'view.focused', id: 81062 });
    emit({ type: 'shell.command', command: 'layout.split',
      args: ['vertical'] });
    openTile(81064);
    emit({ type: 'view.focused', id: 81062 });

    const treeBefore = JSON.stringify(shapeOf(sh.workspaces.get(ws)));
    emit({ type: 'shell.command', command: 'window.fullscreen', args: [] });
    const nestedView = sh.views.get(81062);
    check('fullscreen marks the nested window and its output',
      sh.fullscreenOnForTest(ws) === 81062
      && nestedView?.el.classList.contains('fullscreen'));
    check('without the leaf leaving its container',
      JSON.stringify(shapeOf(sh.workspaces.get(ws))) === treeBefore
      && sh.workspaceOfForTest(81062) === ws);
    emit({ type: 'shell.command', command: 'window.fullscreen', args: [] });
    check('leaving fullscreen restores the tiled rendering',
      sh.fullscreenOnForTest(ws) === null
      && !nestedView.el.classList.contains('fullscreen'));

    emit({ type: 'shell.command', command: 'window.fullscreen', args: [] });
    emit({ type: 'shell.command', command: 'window.minimized.set',
      args: ['81062', '1'] });
    check('a fullscreen window minimized is hidden but still recorded',
      sh.fullscreenOnForTest(ws) === 81062
      && nestedView.el.hidden === true
      && nestedView.el.classList.contains('minimized'));
    check('and its slot survives the minimize',
      parentOf(sh.workspaces.get(ws), 81062) != null
      && orderOf(ws, 81061, 81062, 81063, 81064).includes(81062));
    emit({ type: 'shell.command', command: 'window.minimized.set',
      args: ['81062', '0'] });
    check('unminimizing brings the fullscreen rendering back',
      nestedView.el.hidden === false
      && nestedView.el.classList.contains('fullscreen')
      && !nestedView.el.classList.contains('minimized'));
    emit({ type: 'shell.command', command: 'window.fullscreen', args: [] });
    check('and leaving fullscreen afterwards tiles it again',
      !nestedView.el.classList.contains('fullscreen')
      && nestedView.el.hidden === false);

    emit({ type: 'shell.command', command: 'window.minimized.set',
      args: ['81064', '1'] });
    const sibling = sh.views.get(81064);
    check('a minimized leaf inside a nest is omitted, not unplaced',
      sibling.el.hidden === true
      && sh.workspaceOfForTest(81064) === ws
      && orderOf(ws, 81061, 81062, 81063, 81064).join(',')
        === '81061,81062,81064,81063');
    emit({ type: 'shell.command', command: 'window.minimized.set',
      args: ['81064', '0'] });
    check('and restoring it puts it back on screen in its slot',
      sibling.el.hidden === false
      && sh.workspaceOfForTest(81064) === ws
      && orderOf(ws, 81061, 81062, 81063, 81064).join(',')
        === '81061,81062,81064,81063');
    for (const id of [81061, 81062, 81063, 81064]) {
      emit({ type: 'view.removed', id });
    }
  }

  go(homeWs);
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}

/* --- user shell extensions + live hot-reload -------------------------- */
{
  const sh = globalThis.__shell;
  const api = window.viewportExtensions;
  const hasApi = typeof api === 'object' && typeof api.register === 'function';
  check('window.viewportExtensions API is installed and frozen',
    hasApi && Object.isFrozen(api));

  /* Helper to simulate browser loading of the latest injected script tag for
     an extension id, running `registerFn` while `document.currentScript` points
     at that script tag, then firing `onload`. */
  const finishScriptLoad = (id, registerFn) => {
    const script = [...headEl.children].reverse().find(
      (el) => el.tagName === 'script' && el.dataset.shellExtId === id,
    );
    if (!script) return false;
    document.currentScript = script;
    try {
      registerFn();
    } finally {
      document.currentScript = null;
    }
    script.onload?.();
    return true;
  };

  let pillMounts = 0;
  let pillUnmounts = 0;
  let pillCleanups = 0;
  let lastSeenState = null;
  let pillMountedText = '';
  let sideMounts = 0;
  let sideUnmounts = 0;
  let overlayMounts = 0;

  const pillV1 = {
    id: 'workspace-pill',
    name: 'Workspace Pill',
    slot: 'bar-center',
    script: 'file:///ext/workspace-pill/index.js?v=rev1',
    style: 'file:///ext/workspace-pill/style.css?v=rev1',
    revision: 'rev1',
    options: { prefix: 'WS' },
  };
  const sideExt = {
    id: 'side-badge',
    name: 'Side Badge',
    slot: 'bar-right',
    script: 'file:///ext/side-badge/index.js?v=s1',
    revision: 's1',
  };
  const overlayExt = {
    id: 'hud-card',
    name: 'HUD Card',
    slot: 'overlay',
    script: 'file:///ext/hud-card/index.js?v=o1',
    revision: 'o1',
  };

  emit({ type: 'extensions.list', extensions: [pillV1, sideExt, overlayExt] });

  const pillLinkV1 = headEl.children.find(
    (el) => el.tagName === 'link' && el.dataset.shellExtId === 'workspace-pill',
  );
  check('extensions.list injects cache-busted stylesheet link into document.head',
    pillLinkV1?.href === pillV1.style && pillLinkV1?.rel === 'stylesheet');

  const loadedPillV1 = finishScriptLoad('workspace-pill', () => {
    api.register('workspace-pill', {
      mount(container, ctx) {
        pillMounts++;
        const span = document.createElement('span');
        span.textContent = `v1:${ctx.options.prefix}`;
        container.append(span);
        pillMountedText = span.textContent;
        const unsub = ctx.subscribe((state) => {
          lastSeenState = state;
        });
        ctx.onCleanup(() => { pillCleanups++; });
        return () => unsub();
      },
      unmount() {
        pillUnmounts++;
      },
    });
  });
  const loadedSide = finishScriptLoad('side-badge', () => {
    api.register('side-badge', {
      mount(container) {
        sideMounts++;
        const el = document.createElement('span');
        el.textContent = 'side';
        container.append(el);
      },
      unmount() {
        sideUnmounts++;
      },
    });
  });
  const loadedOverlay = finishScriptLoad('hud-card', () => {
    api.register('hud-card', {
      mount(container, ctx) {
        overlayMounts++;
        container.__rect = { left: 100, top: 100, width: 200, height: 80 };
        ctx.setOverlayOptions({ passthrough: true, blur: true });
      },
    });
  });

  const out = sh.outputs.get('DP-1');
  const centerSlot = out?.el?.querySelector('.ext-slot-bar-center');
  const rightSlot = out?.el?.querySelector('.ext-slot-bar-right');
  check('extensions mount into their declared slots (bar-center, bar-right, overlay)',
    loadedPillV1 && loadedSide && loadedOverlay
      && pillMounts === 1 && sideMounts === 1 && overlayMounts === 1
      && centerSlot?.children.length === 1
      && rightSlot?.children.length === 1
      && pillMountedText === 'v1:WS'
      && !extensionsOverlayEl.hidden
      && extensionsOverlayEl.children.length === 1);

  check('extension state snapshot is frozen and reflects live desktop state',
    lastSeenState !== null
      && Object.isFrozen(lastSeenState)
      && Object.isFrozen(lastSeenState.windows)
      && Object.isFrozen(lastSeenState.workspaces)
      && Object.isFrozen(lastSeenState.status)
      && lastSeenState.activeOutput === 'DP-1');

  /* Reactive state updates reach subscribers on status, mpris, and power events. */
  emit({
    type: 'status.update', cpu: 42, memory: 60, load: 1.2,
    net_rx: 10, net_tx: 20, disk_free: 100, disk_total: 200,
    volume: 0.75, muted: false, mic_volume: 0.5, mic_muted: true, brightness: 0.9,
  });
  emit({
    type: 'mpris.update',
    player: {
      id: 'p1', title: 'Track A', artist: 'Artist B', album: '',
      status: 'playing', art: '', can_go_next: true, can_go_previous: true,
      can_pause: true, can_play: true,
    },
  });
  check('ctx.subscribe receives live status and mpris updates',
    lastSeenState.status.cpu === 42
      && lastSeenState.status.volume === 0.75
      && lastSeenState.mpris?.title === 'Track A');

  /* Overlay extension publishes a shell.overlay rect and hides while locked. */
  const lastOverlayMsg = [...sent].reverse().find((m) => m.type === 'shell.overlay');
  check('overlay extension registers a shell.overlay rectangle with its options',
    lastOverlayMsg?.rects?.some(
      (r) => r.x === 100 && r.y === 100 && r.width === 200 && r.passthrough === true && r.blur === true,
    ));

  sh.applySessionLock(77, true);
  check('overlay extensions hide while the session is locked',
    extensionsOverlayEl.hidden === true);
  sh.applySessionUnlock();
  check('overlay extensions restore when the session unlocks',
    extensionsOverlayEl.hidden === false);

  /* Surgical live hot-reload: edit workspace-pill to rev2 while keeping
     side-badge unchanged -> workspace-pill unmounts, swaps head assets, and
     remounts v2; side-badge is untouched! */
  const pillV2 = {
    ...pillV1,
    script: 'file:///ext/workspace-pill/index.js?v=rev2',
    style: 'file:///ext/workspace-pill/style.css?v=rev2',
    revision: 'rev2',
    options: { prefix: 'HOT' },
  };
  emit({
    type: 'extensions.changed',
    extensions: [pillV2, sideExt, overlayExt],
    changed: ['workspace-pill'],
    removed: [],
  });
  const loadedPillV2 = finishScriptLoad('workspace-pill', () => {
    api.register('workspace-pill', {
      mount(container, ctx) {
        pillMounts++;
        const span = document.createElement('span');
        span.textContent = `v2:${ctx.options.prefix}`;
        container.append(span);
        pillMountedText = span.textContent;
      },
      unmount() {
        pillUnmounts++;
      },
    });
  });

  const pillLinksNow = headEl.children.filter(
    (el) => el.tagName === 'link' && el.dataset.shellExtId === 'workspace-pill',
  );
  const pillScriptsNow = headEl.children.filter(
    (el) => el.tagName === 'script' && el.dataset.shellExtId === 'workspace-pill',
  );
  check('hot-reload unmounts v1, runs cleanup, swaps head assets, and mounts v2',
    loadedPillV2
      && pillUnmounts === 1
      && pillCleanups === 1
      && pillMounts === 2
      && pillMountedText === 'v2:HOT'
      && pillLinksNow.length === 1 && pillLinksNow[0].href === pillV2.style
      && pillScriptsNow.length === 1 && pillScriptsNow[0].src === pillV2.script
      && centerSlot.children.length === 1);
  check('hot-reload leaves untouched extensions mounted without flickering',
    sideMounts === 1 && sideUnmounts === 0);

  /* Error isolation: a broken extension throwing in mount/subscribe/unmount
     never crashes the shell or breaks healthy extensions. */
  const brokenExt = {
    id: 'broken-ext',
    name: 'Broken Ext',
    slot: 'desktop',
    script: 'file:///ext/broken-ext/index.js?v=b1',
    revision: 'b1',
  };
  const savedConsoleError = console.error;
  let extErrorsLogged = 0;
  console.error = () => { extErrorsLogged++; };
  let shellCrashed = false;
  try {
    emit({
      type: 'extensions.changed',
      extensions: [pillV2, sideExt, overlayExt, brokenExt],
      changed: ['broken-ext'],
      removed: [],
    });
    finishScriptLoad('broken-ext', () => {
      api.register('broken-ext', {
        mount(_container, ctx) {
          ctx.subscribe(() => { throw new Error('boom in subscriber'); });
          throw new Error('boom in mount');
        },
      });
    });
  } catch (_) {
    shellCrashed = true;
  }
  console.error = savedConsoleError;

  const brokenMeta = api.list().find((entry) => entry.id === 'broken-ext');
  const desktopSlot = out?.el?.querySelector('.ext-slot-desktop');
  check('a throwing extension is isolated, records error status, and leaves no partial DOM',
    !shellCrashed
      && extErrorsLogged >= 2
      && brokenMeta?.status === 'error'
      && brokenMeta?.error === 'boom in mount'
      && desktopSlot?.children.length === 0
      && centerSlot?.children.length === 1);

  /* window.viewportExtensions.reload() sends extensions.reload IPC request. */
  const beforeReloadSend = sent.length;
  api.reload('workspace-pill');
  check('viewportExtensions.reload sends extensions.reload request',
    sent.slice(beforeReloadSend).some(
      (m) => m.type === 'extensions.reload' && m.id === 'workspace-pill',
    ));

  /* Multi-monitor hotplug mounts and cleanly unmounts per-output extensions. */
  const mountsBeforeSecondOut = pillMounts;
  const unmountsBeforeUnplug = pillUnmounts;
  emit({
    type: 'output.layout',
    outputs: ['DP-1', 'DP-2'].map((name, idx) => ({
      name, x: idx * 1920, y: 0, width: 1920, height: 1080,
      usable_x: idx * 1920, usable_y: 30, usable_width: 1920,
      usable_height: 1050, scale: 1, transform: 'normal', modes: [], enabled: true,
    })),
  });
  check('adding a monitor mounts active per-output extensions onto it',
    pillMounts === mountsBeforeSecondOut + 1);
  emit({
    type: 'output.layout',
    outputs: [{
      name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920,
      usable_height: 1050, scale: 1, transform: 'normal', modes: [], enabled: true,
    }],
  });
  check('unplugging a monitor cleanly unmounts its extension instances',
    pillUnmounts === unmountsBeforeUnplug + 1);

  /* Removing all extensions cleans up DOM, overlays, and head assets. */
  emit({
    type: 'extensions.changed',
    extensions: [],
    changed: [],
    removed: ['workspace-pill', 'side-badge', 'hud-card', 'broken-ext'],
  });
  check('removing extensions cleans up slots, overlay, and head tags',
    api.list().length === 0
      && centerSlot.children.length === 0
      && rightSlot.children.length === 0
      && extensionsOverlayEl.hidden === true
      && headEl.children.filter((el) => el.dataset?.shellExtId).length === 0);

  /* --- CSP and extension-script URL gate -------------------------------
   * The index.html CSP meta tag is the browser-enforced half; this section
   * pins the page-level half and the markup it governs. A remote script URL
   * must never reach a <script> element (commands.js already gatekeeps the
   * layout/widget/wallpaper/notification families; extensions.js now applies
   * the same gate, after rejecting it must not append anything to <head>
   * either), and the page must ship no inline handler or unsafe-eval.
   * The existing file:// extension above was allowed through this same code,
   * so the gate is pinned from both sides. */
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
    const headBeforeRemote = headEl.children.length;
    emit({
      type: 'extensions.list',
      extensions: [
        pillV1,
        {
          id: 'remote-ext',
          name: 'Remote Ext',
          slot: 'bar-center',
          script: 'https://evil.example/remote.js',
          style: 'https://evil.example/remote.css',
          revision: 'r1',
        },
      ],
    });
    const remoteHead = headEl.children.filter(
      (el) => el.dataset?.shellExtId === 'remote-ext');
    const injectedRemoteScript = remoteHead.some((el) => el.tagName === 'script');
    const injectedRemoteStyle = remoteHead.some((el) => el.tagName === 'link');
    /* Rejected extensions must not be applied (no manifest, no defs) and
       must not reach <head>. A rejected script leaves no manifest behind
       (so `list()` does not name it), but the rejection is recorded as an
       error status a caller can observe. */
    const remoteListed = api.list().some((entry) => entry.id === 'remote-ext');
    const remoteError = sh.shellExtensionScriptRejectedForTest?.('remote-ext');
    check('a remote extension script/style URL is rejected before any head injection',
      !injectedRemoteScript && !injectedRemoteStyle && !remoteListed
        && typeof remoteError === 'string' && remoteError.length > 0
        && headEl.children.length >= headBeforeRemote);
    /* Clean up anything the rejection left behind (it must leave nothing,
       but a regression should not bleed into later sections). */
    emit({ type: 'extensions.list', extensions: [] });
  }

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
  /* Three half-width columns on a scrolling workspace place the divider gap
     between column 0 and column 1 dead-centre at scroll=0; settling a swipe at
     scroll=0 must land on a visible column rather than falling off the loop to
     the last column in the strip. */
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['7'] });
  for (const id of [901, 902, 903]) {
    emit({
      type: 'view.added', id, title: `s${id}`, app_id: 'strip-settle',
      output: 'DP-1', min_width: 0, min_height: 0, floating: false,
      width: 800, height: 600,
    });
  }
  emit({ type: 'view.focused', id: 901 });
  globalThis.__shell.scrollOffsetsForTest.set(7, 0);
  const beforeSwipe = sent.length;
  emit({ type: 'gesture.begin', kind: 'swipe', fingers: 3 });
  emit({ type: 'gesture.update', kind: 'swipe', fingers: 3, dx: 0, dy: 0 });
  emit({ type: 'gesture.end', kind: 'swipe', fingers: 3, cancelled: false });
  const settledFocus = sent.slice(beforeSwipe).find((m) => m.type === 'view.focus');
  check('settling a swipe on the central divider gap does not jump to the last column',
    settledFocus?.id === 901 || settledFocus?.id === 902);

  /* Changing layout.model on another workspace must not wipe workspace 7's
     saved scroll offset. */
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['9'] });
  /* activeWorkspace() follows focusedId: give workspace 9 a focused window of
     its own so layout.model below normalises workspace 9, not workspace 7. */
  emit({ type: 'view.added', id: 904, title: 's904', app_id: 'strip-settle',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'view.focused', id: 904 });
  globalThis.__shell.scrollOffsetsForTest.set(7, 320);
  emit({ type: 'shell.command', command: 'layout.model', args: ['tiling'] });
  check('normalising one workspace layout preserves other workspaces\' scroll offsets',
    globalThis.__shell.scrollOffsetsForTest.get(7) === 320);

  /* Per-workspace inner gap rules apply to off-active scrolling thumbnails in
     the overview rather than inheriting the active workspace's gap. */
  emit({
    type: 'config',
    layout: mode,
    rules: HARNESS_RULES,
    gaps: { inner: 4, outer: 0 },
    workspaces: [{ workspace: 7, gaps: { inner: 40 } }],
  });
  emit({ type: 'shell.command', command: 'layout.overview', args: [] });
  const outEl = globalThis.__shell.outputs.get('DP-1')?.windowsEl;
  const areaWidth = outEl?.getBoundingClientRect().width ?? 1920;
  const thumb7 = outEl?.children[0]?.children.find(
    (c) => c.children[0]?.textContent === '7',
  );
  const strip7 = thumb7?.querySelector('.strip') || thumb7?.children[1]?.children[0];
  const col7Width = parseInt(strip7?.children[0]?.style?.width ?? '0', 10);
  check('overview strip thumbnail uses its own workspace inner gap rule',
    col7Width === Math.round((areaWidth + 40) * 0.5 - 40));
  emit({ type: 'shell.command', command: 'layout.overview', args: [] });

  for (const id of [901, 902, 903]) emit({ type: 'view.removed', id });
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

    /* A usage report is a list of per-provider samples; a string is not one. */
    const usage = quiet(() => emit({ type: 'ai.usage', usage: 'not-a-list' }));
    check('a known type with a wrong-typed member is dropped, not thrown',
      usage.errors.length === 0);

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
     * geometry & overlays, degenerate overview area, degenerate floating/rule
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

    /* 1c. renderOverview with 0x0 windowsEl never emits non-positive scale or NaN. */
    const dp1 = sh.outputs.get('DP-1');
    const origWindowsRect = dp1.windowsEl.getBoundingClientRect;
    at = sent.length;
    dp1.windowsEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
    emit({ type: 'shell.command', command: 'layout.overview', args: [] });
    const badOverviewLayouts = sent.slice(at).filter((m) => m.type === 'view.layout'
      && (!Number.isFinite(m.x) || !Number.isFinite(m.y) || !(m.width > 0) || !(m.height > 0)
        || (m.scale !== undefined && !(m.scale > 0))));
    check('overview over 0x0 area emits no degenerate scale or view.layout',
      badOverviewLayouts.length === 0);
    dp1.windowsEl.getBoundingClientRect = origWindowsRect;
    emit({ type: 'shell.command', command: 'layout.overview', args: [] });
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

    /* 2a. syncExtensionOverlays unhides #extensions-overlay BEFORE measuring
     * overlay rects so freshly mounted overlay extensions emit non-empty
     * shell.overlay rects on the first sync. */
    emit({ type: 'session.unlock' });
    const realOrigRect = extensionsOverlayEl.getBoundingClientRect;
    extensionsOverlayEl.hidden = true;
    emit({
      type: 'extensions.list',
      extensions: [{
        id: 'u2-overlay',
        slot: 'overlay',
        script: 'file:///ext/u2-overlay/index.js?v=1',
        revision: '1',
      }],
    });
    const extScript = [...headEl.children].reverse().find(
      (el) => el.tagName === 'script' && el.dataset?.shellExtId === 'u2-overlay',
    );
    document.currentScript = extScript;
    try {
      sh.viewportExtensions.register('u2-overlay', {
        mount(container) {
          container.getBoundingClientRect = () => (
            extensionsOverlayEl.hidden
              ? { left: 0, top: 0, width: 0, height: 0 }
              : { left: 50, top: 60, width: 180, height: 90 }
          );
        },
      });
    } finally {
      document.currentScript = null;
    }
    const atOverlay = sent.length;
    extScript?.onload?.();
    const overlayMsgs = sent.slice(atOverlay).filter((m) => m.type === 'shell.overlay');
    const lastOverlay = overlayMsgs[overlayMsgs.length - 1];
    check('syncExtensionOverlays unhides overlayRoot before setOverlay measures bounds',
      !extensionsOverlayEl.hidden && Boolean(lastOverlay)
      && lastOverlay.rects.some((r) => r.x === 50 && r.y === 60 && r.width === 180 && r.height === 90));
    emit({ type: 'extensions.list', extensions: [] });
    extensionsOverlayEl.getBoundingClientRect = realOrigRect;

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
    const place1963 = sh.canvasForTest.places.get(1963);
    const v1963 = sh.views.get(1963);
    const configuredRect = mode === 'canvas' ? place1963 : fl1963;
    check('view.configured raises floating/canvas width and minWidth without changing height',
      configuredRect?.width === 520 && configuredRect?.height === 200 && v1963?.minWidth === 520);
    emit({ type: 'view.removed', id: 1963 });

    /* 2e. Mixed per-workspace layout modes resolve against target workspace
     * even when active output shows another workspace. */
    emit({
      type: 'config',
      layout: 'tiling',
      workspaces: [{ workspace: 1, layout: 'tiling' }, { workspace: 42, layout: 'canvas' }],
      rules: [...HARNESS_RULES, { app_id: 'ws42', workspace: 42 }],
    });
    emit({ type: 'shell.command', command: 'workspace.switch', args: ['42'] });
    emit({
      type: 'view.added', id: 1964, title: 'ws42', app_id: 'ws42',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, minimized: false, width: 500, height: 350,
    });
    emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
    emit({ type: 'view.configured', id: 1964, width: 640, height: 350 });
    check('canvasConfigured updates workspace-42 view while output displays tiling workspace 1',
      sh.canvasForTest.places.get(1964)?.width === 640);
    emit({ type: 'view.removed', id: 1964 });
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES, workspaces: [] });

    /* 2f. Non-finite resize/drag/scroll deltas leave weights, rects, and
     * scrollOffsets finite and clean. */
    const nA = { weight: 1 };
    const nB = { weight: 1 };
    const weightRes = sh.resizeForTest.shift(nA, nB, Number.NaN);
    emit({
      type: 'view.added', id: 1965, title: 'nan-delta', app_id: 'nan-delta',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: true, minimized: false, width: 400, height: 300,
    });
    const beforeFl = { ...sh.floatingForTest(1965) };
    emit({ type: 'shell.command', command: 'layout.move.delta', args: ['1965', 'NaN', '10'] });
    emit({ type: 'shell.command', command: 'layout.resize.delta', args: ['1965', 'Infinity', '10', 'right'] });
    emit({ type: 'shell.command', command: 'gesture.scroll', args: ['NaN'] });
    const afterFl = sh.floatingForTest(1965);
    const allFiniteScrolls = [...sh.scrollOffsetsForTest.values()].every((v) => Number.isFinite(v));
    check('non-finite weight, move, resize, and scroll deltas are rejected cleanly',
      weightRes === false && nA.weight === 1 && nB.weight === 1
      && afterFl.x === beforeFl.x && afterFl.width === beforeFl.width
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

    /* 2h. view.configured updates both canvasPlaces and view.floating when a
     * floating view lives on a canvas workspace, and preserves higher minWidth. */
    emit({
      type: 'config',
      layout: 'tiling',
      workspaces: [{ workspace: 1, layout: 'tiling' }, { workspace: 43, layout: 'canvas' }],
      rules: [...HARNESS_RULES, { app_id: 'ws43float', workspace: 43, floating: true, min_width: 650 }],
    });
    emit({ type: 'shell.command', command: 'workspace.switch', args: ['43'] });
    emit({
      type: 'view.added', id: 1967, title: 'ws43float', app_id: 'ws43float',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: true, minimized: false, width: 400, height: 300,
    });
    const fl1967Before = sh.floatingForTest(1967);
    const canvas1967Before = sh.canvasForTest.places.get(1967);
    const smallW = Math.min(fl1967Before.width, canvas1967Before.width) + 20;
    const largerW = Math.max(fl1967Before.width, canvas1967Before.width) + 120;
    emit({ type: 'view.configured', id: 1967, width: smallW, height: 300 });
    check('canvasConfigured preserves higher rule minWidth when width < minWidth',
      sh.views.get(1967)?.minWidth >= 650);
    emit({ type: 'view.configured', id: 1967, width: largerW, height: 300 });
    check('view.configured updates both canvasPlaces and view.floating without short-circuiting',
      sh.canvasForTest.places.get(1967)?.width === largerW
      && sh.floatingForTest(1967)?.width === largerW);
    emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
    emit({ type: 'view.removed', id: 1967 });
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES, workspaces: [] });
  }

  {
    /* Unit 3 hardening: subpixel edge-snapping, -0 normalization, NaN/Infinity/i32
     * coordinate guards across layouts/overlays/canvas/tray/calendar, and floating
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

    /* 3c. Matrix & solar kernels reject NaN/negative bounds and normalize -0 / fractional screens. */
    const mRes = sh.matrixForTest.calculate(
      [1, 2, 3],
      { x: -0, y: 0.4, width: 1000.4, height: 600.4 },
      { gap: Number.NaN, minSlotHeight: -5 },
    );
    check('matrix calculate guards NaN/negative options, normalizes -0, and aligns column edge',
      mRes.length === 3 && !Object.is(mRes[0].x, -0)
      && mRes[1].x + mRes[1].width === 1000
      && Number.isInteger(mRes[2].height) && mRes[2].height >= 1);

    const sInvalid = sh.solarForTest.placements({
      ids: [1, 2], sun: 1, area: { x: 0, y: 0, width: Number.NaN, height: 500 },
    });
    const sFrac = sh.solarForTest.placements({
      ids: [1, 2], sun: 1, area: { x: -0, y: 0.4, width: 1000.4, height: 600.4 },
    });
    check('solar placements reject NaN areas and produce finite positive integer rects',
      sInvalid.here.length === 0 && sFrac.here.length === 2
      && sFrac.here.every((p) => Number.isInteger(p.x) && Number.isInteger(p.y)
        && p.width >= 1 && p.height >= 1 && !Object.is(p.x, -0)));

    /* 3d. Floating keep_aspect_ratio preserves both minWidth and minHeight and integer dims,
     * and zero outputs cleanly close open tray menus / reject non-finite tray coords. */
    emit({
      type: 'config',
      layout: 'tiling',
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

    /* 3f. Floating window in overview must not emit lifted frame or floating=true. */
    emit({
      type: 'view.added', id: 1971, title: 'ov-float', app_id: 'ov-float',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: true, minimized: false, width: 400, height: 300,
    });
    const atOv = sent.length;
    emit({ type: 'shell.command', command: 'layout.overview', args: [] });
    const ovLayout = [...sent.slice(atOv)].reverse()
      .find((m) => m.type === 'view.layout' && m.id === 1971);
    check('overview suppresses lifted frame and floating=true for scaled floating views',
      Boolean(ovLayout) && ovLayout.frame === undefined && ovLayout.floating !== true);
    emit({ type: 'shell.command', command: 'layout.overview', args: [] });
    emit({ type: 'view.removed', id: 1971 });

    /* 3g. Unplugging second monitor closes trayMenuEl opened on it; 0 outputs closes calendar cleanly. */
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

    emit({ type: 'shell.command', command: 'calendar', args: [] });
    const calOpened = sh.calendarEl.hidden === false;
    emit({ type: 'output.layout', outputs: [] });
    check('zero outputs closes open calendar via closeCalendar cleanly',
      calOpened && sh.calendarEl.hidden === true && sh.calendarEl.children.length === 0);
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
   * handler (launcher, clipboard, and the document-level handler for the
   * settings panel) rather than one picker's copy of the arithmetic. The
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
       once — the clipboard picker opened over the notification centre,
       the way a tray menu would sit over either — and one press takes
       the last one opened down and leaves the one underneath standing. */
    emit({ type: 'clipboard.history', entries: [{ id: 418, text: 'chord copy' }] });
    emit({ type: 'shell.command', command: 'notifications', args: [] });
    emit({ type: 'shell.command', command: 'clipboard', args: [] });
    const centreOpen = sh.notificationCentreEl.hidden === false;
    const clipOpen = sh.clipboardEl.hidden === false;
    check('t_418dcc4e: two surfaces can be open at once for the Escape check',
      centreOpen && clipOpen);

    /* The clipboard's own handler is under the notification centre's in
       the propagation order the stub models (both dialogs are bound, and
       the stub fires every listener), so the stack is what decides: a
       press delivered to the centre must not dismiss it while the
       clipboard is on top of it. */
    const centreDialog = sh.notificationCentreEl.children[0];
    pressOn(centreDialog, { key: 'Escape' });
    check('t_418dcc4e: Escape delivered under the topmost surface dismisses nothing beneath it',
      sh.notificationCentreEl.hidden === false && sh.clipboardEl.hidden === false);

    /* Through the document handler — the press that lands on no dialog —
       exactly the topmost surface goes. */
    docKeydown({ key: 'Escape' });
    check('t_418dcc4e: Escape closes only the topmost open surface',
      sh.clipboardEl.hidden === true && sh.notificationCentreEl.hidden === false);

    /* A held Escape is the same press repeating: it must not then take
       the surface underneath down with it. */
    docKeydown({ key: 'Escape', repeat: true });
    check('t_418dcc4e: an auto-repeat Escape does not close the next surface down',
      sh.notificationCentreEl.hidden === false);
    docKeydown({ key: 'Escape' });
    check('t_418dcc4e: the next real Escape closes the surface now on top',
      sh.notificationCentreEl.hidden === true);

    /* And the settings panel, which binds no key-nav of its own: with no
       key-nav surface up, the document handler is its Escape, and a
       repeat of that press closes nothing twice. */
    emit({ type: 'shell.command', command: 'settings', args: [] });
    const settingsWasOpen = sh.settingsEl.hidden === false;
    docKeydown({ key: 'Escape', repeat: true });
    check('t_418dcc4e: an auto-repeat Escape leaves the settings panel standing',
      settingsWasOpen && sh.settingsEl.hidden === false);
    docKeydown({ key: 'Escape' });
    check('t_418dcc4e: Escape closes the settings panel when nothing is over it',
      settingsWasOpen && sh.settingsEl.hidden === true);
    docKeydown({ key: 'Escape' });
    check('t_418dcc4e: Escape with nothing open closes nothing',
      sh.settingsEl.hidden === true && sh.launcherEl.hidden === true);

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
    for (const close of ['launcher', 'clipboard', 'notifications', 'settings']) {
      emit({ type: 'shell.command', command: close, args: [] });
    }
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  }

  /* --- vpdebug gate & formatting (t_62b1c469) ---------------------------
   * The debug overlay must be impossible to enable by accident: tracing is
   * on only for exactly `?vpdebug=1`, a traced line never contains a bare
   * undefined/NaN/Infinity (the words a placement bug would hide behind),
   * and clearing the gate mid-run silences both vpdbg() and the heartbeat.
   * The URL parse is exercised in fresh vm contexts because the gate is
   * decided once at load from location.search; the live toggles and the
   * heartbeat run against the shell already loaded above. */

  {
    const sh = globalThis.__shell;
    const realInfo = console.info;
    const dbgLines = [];
    console.info = (...args) => dbgLines.push(args.join(' '));
    const savedVPDBG = globalThis.VPDBG;
    const realLocation = globalThis.location;
    /* A quoted "NaN" is a formatted value; a bare one is the leak. The tag
     * is data a caller chose, not a value the formatter produced, so it is
     * stripped before the check (fmt-undefined carries the word itself). */
    const bareBadToken = (line) =>
      /(^|[^"A-Za-z])(undefined|NaN|Infinity)([^"A-Za-z]|$)/.test(
        line.replace(/^\[vpdbg\] \S+ /, ''));

    /* The gate parse, per URL, in an isolated context. */
    const vm = require('vm');
    const vpdebugSrc = fs.readFileSync(`${shellDir}/vpdebug.js`, 'utf8');
    const loadGate = (search) => {
      const ctx = { console: { info: () => {} },
        performance: { now: () => 0 },
        setTimeout: () => 0, setInterval: () => 0,
        URLSearchParams };
      ctx.globalThis = ctx;
      ctx.window = ctx;
      if (search !== undefined) ctx.location = { search };
      vm.createContext(ctx);
      vm.runInContext(vpdebugSrc, ctx);
      return ctx;
    };
    const gateOff = ['', '?vpdebug=0', '?vpdebug', '?vpdebug=true',
      '?vpdebug=2', '?x=1'].every((s) => loadGate(s).VPDBG !== true);
    const gateOn = loadGate('?vpdebug=1').VPDBG === true
      && loadGate('?a=2&vpdebug=1').VPDBG === true
      && loadGate(undefined).VPDBG !== true;
    check('vpdebug gate is on only for exactly ?vpdebug=1 and off for ?vpdebug=0, bare, other values, and no URL',
      gateOff && gateOn);

    /* The live gate as this harness loaded it: no location, so silent --
     * and a truthy string gate value is not "on" either. */
    globalThis.vpdbg('offtag', { a: 1 });
    const silentAsLoaded = globalThis.VPDBG !== true && dbgLines.length === 0;
    globalThis.VPDBG = 'off';
    globalThis.vpdbg('offtag', { a: 1 });
    check('vpdbg is a no-op in a normal run and for a non-true gate value',
      silentAsLoaded && dbgLines.length === 0);

    /* Formatting: finite numbers exact, null kept, missing and non-finite
     * values present but never as a bare undefined/NaN/Infinity token. */
    globalThis.VPDBG = true;
    globalThis.vpdbg('fmt-undefined', undefined);
    globalThis.vpdbg('fmt-nan', Number.NaN);
    globalThis.vpdbg('fmt-mix', { a: undefined, b: Number.NaN, c: Infinity,
      d: () => 1, f: null, g: 2.5 });
    const fmtLines = dbgLines.slice();
    dbgLines.length = 0;
    const mixLine = fmtLines[2] ?? '';
    check('vpdbg formats numbers and missing/non-finite values with no bare undefined/NaN/Infinity token',
      fmtLines.length === 3
      && fmtLines.every((l) => !bareBadToken(l))
      && mixLine.includes('"g":2.5') && mixLine.includes('"f":null')
      && mixLine.includes('"a":') && mixLine.includes('"b":')
      && mixLine.includes('"c":') && mixLine.includes('"d":'));

    const rectEl = { isConnected: true,
      getBoundingClientRect: () => ({ left: 1.4, top: 2.6, width: 3.5, height: 4.4 }) };
    const nanRectEl = { isConnected: true,
      getBoundingClientRect: () => ({ left: Number.NaN, top: 0, width: 10, height: 10 }) };
    check('vpdbgRect rounds a measured rect and is null for detached, missing, or NaN-measured elements',
      JSON.stringify(globalThis.vpdbgRect(rectEl)) === '[1,3,4,4]'
      && globalThis.vpdbgRect(nanRectEl) === null
      && globalThis.vpdbgRect({ isConnected: false,
        getBoundingClientRect: rectEl.getBoundingClientRect }) === null
      && globalThis.vpdbgRect(null) === null);

    /* The heartbeat against a view whose last-sent box and entrance
     * measured to NaN, as a mid-teardown window can: still one clean line,
     * with the finite numbers kept. Views are swapped out and back so no
     * other check in this file notices. */
    const savedViews = [...sh.views.entries()];
    sh.views.clear();
    sh.views.set(424242, {
      el: { hidden: false }, viewport: rectEl, floating: null,
      box: { x: Number.NaN, y: 10, width: 100, height: 50 },
      clip: undefined,
      entrance: { x: Number.NaN, y: 5, scale: Number.NaN },
      entranceTween: false,
    });
    globalThis.vpdbgBeat?.();
    const beatLines = dbgLines.slice();
    dbgLines.length = 0;
    sh.views.delete(424242);
    for (const [id, v] of savedViews) sh.views.set(id, v);
    check('heartbeat snapshot formats a NaN-measured view as one clean beat line with numbers kept',
      typeof globalThis.vpdbgBeat === 'function'
      && beatLines.length === 1
      && beatLines[0].startsWith('[vpdbg] beat ')
      && beatLines[0].includes('"t":')
      && beatLines[0].includes('"id":424242')
      && beatLines[0].includes('"width":100')
      && !bareBadToken(beatLines[0]));

    /* Toggling the gate off mid-run stops further output -- vpdbg and the
     * heartbeat alike -- and back on resumes it. */
    const beforeOff = dbgLines.length;
    globalThis.VPDBG = false;
    globalThis.vpdbg('offtag', { a: 1 });
    globalThis.vpdbgBeat?.();
    const offCount = dbgLines.length;
    globalThis.VPDBG = true;
    globalThis.vpdbg('ontag', { a: 1 });
    check('toggling the gate off mid-run stops vpdbg and heartbeat output and back on resumes it',
      offCount === beforeOff && dbgLines.length === offCount + 1);

    globalThis.VPDBG = savedVPDBG;
    if (realLocation === undefined) delete globalThis.location;
    else globalThis.location = realLocation;
    console.info = realInfo;
  }

/* Taskbar overflow and workspace pill lifecycle moved to tests/shell-layout.test.js. */

  /* Resize boundaries (t_fe7a491c): the MIN_WEIGHT clamp from both sides,
   * the tree-generation guard on a divider drag, weight conservation across
   * nested containers, keyboard resize stepping and clamping, and degenerate
   * (zero/NaN/negative) weights never reaching a rect as NaN or negative.
   * Pure shift cases run on bare nodes through resizeForTest; the drag and
   * keyboard cases drive the real divider and the layout.resize command on a
   * hand-shaped tiling tree, like the divider test above. Tiling only: the
   * other modes have no shared-weight resize to pin. */
  if (mode === 'tiling') {
    const sh = globalThis.__shell;
    const { shift, min } = sh.resizeForTest;
    const approx = (x, y) => Math.abs(x - y) < 1e-9;
    /* Both weights finite, at or above the floor, and summing to the total
       they started with — the three things a flex-grow rect is made of. */
    const sanePair = (a, b, total) => Number.isFinite(a) && Number.isFinite(b)
      && a >= min - 1e-9 && b >= min - 1e-9 && approx(a + b, total);

    {
      let a = { weight: 1 };
      let b = { weight: 1 };
      check('resize: a huge grow clamps the giver at MIN_WEIGHT',
        shift(a, b, 10) === true && approx(a.weight, 2 - min)
        && approx(b.weight, min) && approx(a.weight + b.weight, 2));
      check('resize: growing again at the clamp is a no-op that reports false',
        shift(a, b, 10) === false && approx(a.weight, 2 - min)
        && approx(b.weight, min));

      a = { weight: 1 }; b = { weight: 1 };
      check('resize: a huge shrink clamps the taker at MIN_WEIGHT',
        shift(a, b, -10) === true && approx(a.weight, min)
        && approx(b.weight, 2 - min));
      check('resize: shrinking again at the clamp is a no-op that reports false',
        shift(a, b, -10) === false && approx(a.weight, min)
        && approx(b.weight, 2 - min));

      /* A zero fraction asks for no movement: it must not even "repair" a
       * below-floor weight into a layout change nobody requested. */
      a = { weight: 0.01 }; b = { weight: 1.99 };
      check('resize: a zero fraction changes nothing and reports false',
        shift(a, b, 0) === false && a.weight === 0.01 && b.weight === 1.99);

      /* Tiny totals: the floor is half the total there, so the ordinary
       * clamp range would invert; both sides stay non-negative and the
       * sum is kept. */
      a = { weight: 0.01 }; b = { weight: 0.01 };
      check('resize: a tiny total cannot be shifted past either side',
        shift(a, b, 100) === false && a.weight > 0 && b.weight > 0
        && approx(a.weight + b.weight, 0.02));
    }

    {
      /* Zero, NaN, infinite and negative weights are not layout state: the
       * session restore already refuses them (safeSessionWeight), so a shift
       * that met one treats it as the default weight instead of spreading
       * NaN or a negative flex-grow to its sibling. */
      let a = { weight: 0 };
      let b = { weight: 0 };
      check('resize: two zero weights heal to the default total, not NaN',
        shift(a, b, 0.5) === true && sanePair(a.weight, b.weight, 2));

      a = { weight: 0 }; b = { weight: 1 };
      check('resize: a zero weight beside a real one stays finite and positive',
        shift(a, b, -0.5) === true && sanePair(a.weight, b.weight, 2));

      a = { weight: Number.NaN }; b = { weight: 1 };
      check('resize: a NaN weight heals instead of poisoning its sibling',
        shift(a, b, 0.1) === true && sanePair(a.weight, b.weight, 2)
        && approx(a.weight, 1.2));

      a = { weight: Infinity }; b = { weight: 1 };
      check('resize: an infinite weight heals instead of stranding its sibling',
        shift(a, b, 0.1) === true && sanePair(a.weight, b.weight, 2));

      a = { weight: -1 }; b = { weight: 1 };
      check('resize: a negative weight heals instead of writing a negative rect',
        shift(a, b, 0.1) === true && sanePair(a.weight, b.weight, 2)
        && a.weight > 0 && b.weight > 0);

      a = {}; b = {};
      check('resize: missing weights still mean the default weight',
        shift(a, b, 0.1) === true && approx(a.weight, 1.2)
        && approx(b.weight, 0.8));
    }

    {
      /* Conservation is per container: shifting inside a nested split keeps
       * that split's total and leaves outer siblings alone, and shifting the
       * nested split itself against a sibling keeps both totals. */
      const innerA = { weight: 1 };
      const innerB = { weight: 3 };
      const inner = { weight: 2, children: [innerA, innerB] };
      const sib = { weight: 2 };
      const last = { weight: 1 };

      shift(innerA, innerB, 10);
      check('resize: clamping inside a nested container conserves its total',
        approx(innerA.weight, 4 - min) && approx(innerB.weight, min)
        && approx(innerA.weight + innerB.weight, 4));
      check('resize: and leaves every outer sibling untouched',
        inner.weight === 2 && sib.weight === 2 && last.weight === 1);

      shift(inner, sib, -10);
      check('resize: shifting a nested container against its sibling conserves both totals',
        approx(inner.weight, min) && approx(sib.weight, 4 - min)
        && approx(innerB.weight, min) && approx(innerA.weight + innerB.weight, 4)
        && last.weight === 1);
    }

    {
      const open = (id) => emit({ type: 'view.added', id, title: `r${id}`,
        app_id: 'resize-boundary', output: 'DP-1', min_width: 0, min_height: 0,
        floating: false, width: 800, height: 600 });
      emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
      emit({ type: 'shell.command', command: 'layout.mode', args: ['manual'] });
      open(7741); open(7742); open(7743);
      const wsId = sh.workspaceOfForTest(7741);
      let root = sh.workspaces.get(wsId);
      const leaf = (id, weight) => ({ type: 'leaf', id, weight });
      root.dir = 'horizontal'; root.layout = 'split';
      root.children = [leaf(7741, 1), leaf(7742, 1), leaf(7743, 1)];
      emit({ type: 'view.focused', id: 7741 });

      const area = () => sh.outputs.get(sh.activeOutput).windowsEl;
      const fireWindow = (type, event) => {
        for (const fn of windowListeners[type] ?? []) fn(event);
      };
      const dragDivider = (fromX, toX) => {
        const divider = area().querySelector('.divider');
        if (!divider) return false;
        for (const fn of divider.listeners.mousedown ?? []) {
          fn({ preventDefault() {}, stopPropagation() {},
            currentTarget: divider, clientX: fromX, clientY: 100 });
        }
        fireWindow('mousemove', { clientX: toX, clientY: 100 });
        return true;
      };
      const endDrag = () => fireWindow('mouseup', {});

      check('resize: a divider is drawn for the hand-shaped tree',
        area().querySelector('.divider') !== null);
      /* A live drag first: without it the guard assertions below would pass
       * on a divider that never worked at all. */
      dragDivider(100, 160);
      check('resize: a live divider drag moves weight between its two windows',
        root.children[0].weight > 1 && root.children[1].weight < 1
        && approx(root.children[0].weight + root.children[1].weight, 2)
        && root.children[2].weight === 1);

      /* Closing a window mid-drag changes the tree's shape, which bumps the
       * generation the drag captured: the next move must stop the drag
       * instead of shifting weight between nodes that have moved. */
      emit({ type: 'view.removed', id: 7743 });
      root = sh.workspaces.get(wsId);
      const [afterCloseA, afterCloseB] = root.children.map((c) => c.weight);
      fireWindow('mousemove', { clientX: 600, clientY: 100 });
      check('resize: a stale drag stops when the tree changes shape mid-drag',
        root.children.length === 2
        && root.children[0].weight === afterCloseA
        && root.children[1].weight === afterCloseB);
      fireWindow('mousemove', { clientX: 900, clientY: 100 });
      check('resize: and stays stopped on later moves',
        root.children[0].weight === afterCloseA
        && root.children[1].weight === afterCloseB);
      endDrag();

      /* The guard is per-drag, not per-divider: a fresh drag on the rebuilt
       * tree works again. */
      dragDivider(100, 300);
      check('resize: a new drag after the shape change works again',
        root.children[0].weight !== afterCloseA
        && approx(root.children[0].weight + root.children[1].weight, 2));
      endDrag();

      /* Keyboard resize: one press is one step of the pair's total, repeated
       * presses clamp at MIN_WEIGHT on whichever side gives, and a step past
       * the clamp reports nothing to relayout. */
      root.children = [leaf(7741, 1), leaf(7742, 1)];
      root.dir = 'horizontal'; root.layout = 'split';
      const pair = () => root.children.map((c) => c.weight);
      const resizeKey = (dir) => emit({ type: 'shell.command',
        command: 'layout.resize', args: [dir] });
      const press = (dir, times) => { for (let i = 0; i < times; i++) resizeKey(dir); };

      emit({ type: 'view.focused', id: 7741 });
      resizeKey('right');
      check('resize: one keyboard step grows the focused window by a step',
        approx(pair()[0], 1.1) && approx(pair()[1], 0.9));
      resizeKey('left');
      check('resize: the opposite step gives the weight back',
        approx(pair()[0], 1) && approx(pair()[1], 1));

      press('right', 30);
      check('resize: repeated steps clamp at MIN_WEIGHT for the sibling',
        approx(pair()[0], 2 - min) && approx(pair()[1], min));
      const clampedPair = pair();
      resizeKey('right');
      check('resize: a step past the clamp changes nothing',
        pair()[0] === clampedPair[0] && pair()[1] === clampedPair[1]);

      press('left', 40);
      check('resize: repeated steps the other way clamp at MIN_WEIGHT',
        approx(pair()[0], min) && approx(pair()[1], 2 - min));

      /* The last child has no neighbour after it, so it trades with the one
       * before: right grows it, left shrinks it, clamped the same way. */
      root.children = [leaf(7741, 1), leaf(7742, 1)];
      emit({ type: 'view.focused', id: 7742 });
      resizeKey('right');
      check('resize: the last window grows against the one before it',
        approx(pair()[0], 0.9) && approx(pair()[1], 1.1));
      press('left', 30);
      check('resize: and clamps at MIN_WEIGHT from the last seat',
        approx(pair()[0], 2 - min) && approx(pair()[1], min));

      /* Vertical runs on the vertical ancestor the same way. */
      root.children = [leaf(7741, 1), leaf(7742, 1)];
      root.dir = 'vertical';
      emit({ type: 'view.focused', id: 7741 });
      resizeKey('down');
      check('resize: down grows against a vertical split',
        approx(pair()[0], 1.1) && approx(pair()[1], 0.9));
      resizeKey('up');
      check('resize: up gives it back',
        approx(pair()[0], 1) && approx(pair()[1], 1));
      root.dir = 'horizontal';

      /* A lone window has no pair to trade with: resize is a no-op, not a
       * throw or a weight written nowhere. */
      root.children = [leaf(7741, 1)];
      resizeKey('right');
      check('resize: a lone window has no neighbour and does not move',
        pair()[0] === 1);
      root.children = [leaf(7741, 1), leaf(7742, 1)];

      emit({ type: 'view.removed', id: 7741 });
      emit({ type: 'view.removed', id: 7742 });
      emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
    }
  }
/* Wallpaper per-output sync, source selection and codec fallback checks moved to tests/shell-lock-wallpaper.test.js. */

  check('teardown clean', process.exitCode !== 1);
  /* Exit rather than fall off the end. The shell installs a one-second interval
   * to redraw its bar, which keeps the event loop alive for ever — so without
   * this the tests pass and then hang, and a runner reports the timeout instead
   * of the result. The session path above already does the same. */
  process.exit(process.exitCode ?? 0);
})();

/* === t_6ba3ab16: state clamping, idempotent events, output prune/recreate, no-bridge fallback === */
if (mode === 'tiling') {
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

  /* 7. Radio snapshots are sanitised like every other list: a non-array
     *    `access_points`/`devices` refuses the message (the picker keeps the
     *    last good snapshot instead of throwing mid-render), each row's fields
     *    are clamped/typed so a bad strength paints a real bar rather than
     *    'undefined', and a row with no name/address to act on is dropped. */
  {
    const sanitize = sh.sanitizeInboundForTest;
    const baseNet = { type: 'network.update', available: true, wireless: true,
      enabled: true, access_points: [] };
    check('network.update with a non-array access_points is refused',
      sanitize({ ...baseNet, access_points: 42 }) === null
      && sanitize({ ...baseNet, access_points: 'junk' }) === null);
    check('network.update rows are kept only with a string ssid, strength clamped 0-100',
      (() => {
        const clean = sanitize({ ...baseNet, access_points: [
          { ssid: 'good', strength: 88, security: 'wpa2', known: true, active: true },
          null, 'str', { strength: 50 }, { ssid: 'over', strength: 500 },
          { ssid: 'under', strength: -50 }, { ssid: 'bad', strength: 'hi' },
          { ssid: 'nan', strength: NaN },
        ] });
        return clean && clean.access_points.length === 5
          && clean.access_points.map((p) => p.ssid).join(',') === 'good,over,under,bad,nan'
          && clean.access_points[0].strength === 88
          && clean.access_points[1].strength === 100
          && clean.access_points[2].strength === 0
          && clean.access_points[3].strength === 0
          && clean.access_points[4].strength === 0;
      })());
    check('network row text fields are typed, not painted verbatim',
      (() => {
        const clean = sanitize({ ...baseNet, access_points: [
          { ssid: 'x', strength: 10, security: 42, known: 'yes', active: 1 },
        ] });
        const row = clean?.access_points?.[0];
        return row && row.security === '' && row.known === false
          && row.active === false;
      })());
    /* The live path: a refused snapshot leaves the last good one in place, and
       a clamped one renders rows whose bars/labels are real text. */
    emit({ ...baseNet, access_points: [
      { ssid: 'kitchen', strength: 88, security: 'wpa2', known: true, active: true },
    ] });
    const quietNet = (fn) => {
      const errors = []; const warnings = [];
      const realError = console.error; const realWarn = console.warn;
      console.error = (...a) => errors.push(a.join(' '));
      console.warn = (...a) => warnings.push(a.join(' '));
      try { fn(); } finally { console.error = realError; console.warn = realWarn; }
      return { errors, warnings };
    };
    const refused = quietNet(() => emit({ ...baseNet, access_points: 42 }));
    check('a refused network.update keeps the last snapshot and never throws in the handler',
      sh.networkStateForTest?.access_points?.[0]?.ssid === 'kitchen'
      && refused.errors.length === 0
      && refused.warnings.some((l) => l.includes('network.update')));
    emit({ ...baseNet, access_points: [{ ssid: 'wobbly', strength: 'hi' }] });
    emit({ type: 'shell.command', command: 'network', args: [] });
    const netDialog = globalThis.__shell.networkEl.children[0];
    const wobblyLabel = netDialog?.children[1]?.children[0]?.children[0]?.children[1]?.textContent;
    check('a network row with a bad strength still draws its name and a bar',
      wobblyLabel === 'wobbly');
    emit({ type: 'shell.command', command: 'network', args: [] });

    const baseBt = { type: 'bluetooth.update', available: true, powered: true,
      devices: [] };
    check('bluetooth.update with a non-array devices is refused',
      sanitize({ ...baseBt, devices: 42 }) === null
      && sanitize({ ...baseBt, devices: 'junk' }) === null);
    check('bluetooth rows are kept only with a string address, rssi clamped to i16',
      (() => {
        const clean = sanitize({ ...baseBt, devices: [
          { address: 'AA:BB:CC:DD:EE:01', name: 'mouse', icon: 'input-mouse',
            paired: true, trusted: true, connected: true, rssi: -74 },
          null, 'str', { name: 'no-address' },
          { address: 'AA:BB:CC:DD:EE:02', rssi: 99999 },
          { address: 'AA:BB:CC:DD:EE:03', rssi: NaN },
          { address: 'AA:BB:CC:DD:EE:04', rssi: 'loud' },
        ] });
        return clean && clean.devices.length === 4
          && clean.devices.map((d) => d.address).join(',').includes('EE:01')
          && clean.devices[0].rssi === -74
          && clean.devices[1].rssi === 32767
          && !('rssi' in clean.devices[2]) && !('rssi' in clean.devices[3]);
      })());
    check('bluetooth row text/flag fields are typed, not painted verbatim',
      (() => {
        const clean = sanitize({ ...baseBt, devices: [
          { address: 'AA:BB:CC:DD:EE:09', name: 42, icon: {}, paired: 'yes',
            trusted: 1, connected: 1 },
        ] });
        const row = clean?.devices?.[0];
        return row && row.name === '' && row.icon === ''
          && row.paired === false && row.trusted === false && row.connected === false;
      })());
    emit({ ...baseBt, devices: [
      { address: 'AA:BB:CC:DD:EE:01', name: 'mouse', paired: true, connected: true },
    ] });
    const refusedBt = quietNet(() => emit({ ...baseBt, devices: 42 }));
    check('a refused bluetooth.update keeps the last snapshot and never throws in the handler',
      sh.bluetoothStateForTest?.devices?.[0]?.address === 'AA:BB:CC:DD:EE:01'
      && refusedBt.errors.length === 0
      && refusedBt.warnings.some((l) => l.includes('bluetooth.update')));
    emit({ ...baseBt, devices: [
      { address: 'AA:BB:CC:DD:EE:07', name: '', rssi: 99999 },
      { address: 'AA:BB:CC:DD:EE:08', name: 'quiet', rssi: NaN },
    ] });
    emit({ type: 'shell.command', command: 'bluetooth', args: [] });
    const btDialog = globalThis.__shell.bluetoothEl.children[0];
    const btRows = btDialog?.children[1]?.children ?? [];
    check('bluetooth rows draw address fallback and a clamped/absent rssi, never NaN dBm',
      btRows.length === 2
      && btRows[0].children[1].textContent === 'AA:BB:CC:DD:EE:07'
      && btRows[0].children[2].textContent === '32767 dBm'
      && btRows[1].children[2].textContent === '');
    emit({ type: 'shell.command', command: 'bluetooth', args: [] });
  }

/* Notification ingestion and notification centre sanitization checks moved to tests/shell-pickers.test.js. */
}

