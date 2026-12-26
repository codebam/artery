/* SPDX-License-Identifier: MIT
 *
 * Lock screen, custom wallpaper and OLED panel-drive suites split out of
 * tests/shell.test.js.
 *
 * Runs standalone against the real shell scripts (loaded in index.html order)
 * on the shared fake-DOM harness from tests/support/shell-harness.js:
 *
 *   node tests/shell-lock-wallpaper.test.js
 *   node tests/shell-lock-wallpaper.test.js data/shell
 *
 * Dropped features (on-screen keyboard toggle on the lock box, settings panel
 * extension options) are not carried over. Exits non-zero on failure.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { createShellHarness } = require('./support/shell-harness.js');

const harness = createShellHarness();
const {
  El, sent, lockEl, wallpaperMediaEl, emit, check,
} = harness;

const EXPORTS = ';globalThis.__shell = { outputs,'
  + ' get lockEl() { return lockEl; },'
  + ' get activeOutput() { return activeOutput; },'
  + ' set activeOutputForTest(v) { activeOutput = v; },'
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
  + ' wallpaperVideoForTest: typeof wallpaperVideoUrl !== "undefined" ? wallpaperVideoUrl : undefined };';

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

/* The lock screen.
 *
 * The one surface here whose failure mode is not "the desktop looks wrong".
 * Three things are worth stating exactly, and the rest of this block is
 * arranging for them to be observable:
 *
 * The page never decides anything. It draws when the compositor says the
 * session is locked, it stops when the compositor says it is not, and a
 * password goes out as a question rather than an answer.
 *
 * It says when it has drawn. `session.lock.drawn` carries the generation it
 * was told, and the compositor draws none of this page on a locked screen
 * until it has arrived — see `lock_screen_is_drawing` on the Rust side. The
 * harness runs `requestAnimationFrame` synchronously, so the double frame the
 * real page waits out lands inside `emit` here.
 *
 * And it answers for the lock it is on and no other. A message naming a lock
 * that has ended is a message from before a shell restart, and acting on one
 * is how a stale error lands on a screen somebody is typing at.
 */
{
  const lockEl = globalThis.__shell.lockEl;
  const pane = () => lockEl.children[0];
  const field = () => pane()?.querySelector('lock-input');
  const messageEl = () => pane()?.querySelector('lock-message');

  let before = sent.length;
  emit({ type: 'session.lock', generation: 7, can_authenticate: true });
  check('a lock puts the lock screen up', lockEl.hidden === false);
  check('and it says so, naming the lock it was told about',
    sent.slice(before).some((m) => m.type === 'session.lock.drawn' &&
      m.generation === 7));
  check('with a clock and a password box on the screen being looked at',
    !!pane()?.querySelector('lock-time') && !!field());
  check('and the keyboard lands in the password box',
    field()._focused === true);
  check('and the password box is the document active element',
    document.activeElement === field());

  /* None of the above is visible to somebody who cannot see the screen, so
     the state is also spoken. The region has to be a polite status, not an
     alert: nothing here is an emergency, and a lock screen that interrupts is
     worse than one that waits. */
  const announcer = () => pane()?.querySelector('lock-announce');
  check('the lock state is announced as well as drawn',
    announcer()?.getAttribute('role') === 'status'
      && announcer()?.getAttribute('aria-live') === 'polite'
      && announcer()?.getAttribute('aria-atomic') === 'true');
  check('and what it says is that the session is locked, with the time',
    /^Session locked at \d\d:\d\d/.test(announcer()?.textContent ?? '')
      && (announcer()?.textContent ?? '').includes('Enter your password to unlock'));
  check('the clock is presentational, its time having been said once',
    pane()?.querySelector('lock-time')?.getAttribute('aria-hidden') === 'true'
      && pane()?.querySelector('lock-date')?.getAttribute('aria-hidden') === 'true');
  check('the password box has the keyboard on show',
    field()?._focused === true);
  check('and is named for a reader rather than by its placeholder',
    field()?.getAttribute('aria-label') === 'Password');
  /* The element, not just its text: a region rebuilt with the pane would be
     new to the reader at the moment its text arrives, which is how a live
     region ends up announcing nothing at all. */
  const announceEl = announcer();

  /* Typing. The password goes out with the generation; nothing about whether
     it was right is decided here. */
  before = sent.length;
  field().value = 'hunter2';
  (field().listeners.keydown ?? []).forEach((fn) =>
    fn({ key: 'Enter', preventDefault() {}, stopPropagation() {} }));
  const attempt = sent.slice(before).find((m) => m.type === 'session.unlock');
  check('Enter asks the compositor, rather than deciding anything',
    !!attempt && attempt.generation === 7 && attempt.password === 'hunter2');
  check('an attempt in flight is announced as checking, not left silent',
    (announcer()?.textContent ?? '').includes('Checking password'));

  /* A refusal. The words are the compositor's — PAM's, really — because
     "wrong password" and "your account has expired" are different problems. */
  emit({ type: 'session.lock.error', generation: 7, message: 'Sorry, try again.' });
  check('a refusal is shown in the words it came with',
    messageEl()?.textContent === 'Sorry, try again.');
  check('and the same words are announced',
    announcer()?.textContent === 'Sorry, try again.');
  check('the region that announces them is the one that was already there',
    announcer() === announceEl);
  check('and the box is emptied rather than left half-typed over',
    field().value === '');
  check('and the screen is still up', lockEl.hidden === false);
  check('and the redraw leaves the caret in the password box',
    document.activeElement === field());

  /* A refusal for a lock that is over. This is what a message from before a
     shell restart looks like, and acting on it would put somebody else's
     error on the screen in front of the person typing. */
  emit({ type: 'session.lock.error', generation: 6, message: 'stale' });
  check('a refusal naming a lock that is over is ignored',
    messageEl()?.textContent === 'Sorry, try again.');

  /* Every monitor gets a pane. A screen showing nothing while another shows a
     lock screen reads as a screen that has died — and, on the compositor's
     side, an output the page does not cover is drawn black rather than left
     showing the desktop, so a pane is the only thing that says what happened
     on it. */
  /* Say which screen is being looked at before the layout moves, so the box
     has a decided home for the checks below. */
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-1'] });
  /* Something is already in the box, so a redraw can be caught losing it. */
  field().value = 'half-typed';
  (field().listeners.input ?? []).forEach((fn) => fn({ target: field() }));

  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 2560, height: 1440,
      usable_x: 0, usable_y: 30, usable_width: 2560, usable_height: 1410,
      scale: 1, transform: 'normal', modes: [], enabled: true },
    { name: 'DP-2', x: 2560, y: 0, width: 2560, height: 1440,
      usable_x: 2560, usable_y: 30, usable_width: 2560, usable_height: 1410,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
  /* No second `session.lock`: the layout moved, and the lock screen has to
     follow it on its own. Rust only re-sends the lock from a session query,
     and a monitor coming or going announces `output.layout` alone. */
  check('every monitor gets a pane', lockEl.children.length === 2);
  check('and each one is docked to its own corner of the layout',
    lockEl.children[1].style.left === '2560px');
  const boxes = lockEl.children.filter((el) => !!el.querySelector('lock-input'));
  check('but only one password box, on the screen being looked at',
    boxes.length === 1);
  check('and what was already typed survives the redraw',
    field()?.value === 'half-typed');
  check('and the redrawn box still has the caret', document.activeElement === field());
  /* The drawn handshake is what makes the compositor trust this page with a
     locked screen, and it is per lock: a layout redraw is not a second lock
     and must not be answered for twice. */
  check('a redraw does not repeat the drawn handshake',
    sent.filter((m) => m.type === 'session.lock.drawn' && m.generation === 7)
      .length === 1);
  check('and the announcement region moved with the box, text and all',
    announcer() === announceEl
      && announcer()?.textContent === 'Sorry, try again.');

  /* Put the box on the second monitor, so that the pane it is in can be the
     one that goes away. Focus moves first; the next layout announcement is
     what redraws the panes onto the screen being looked at. */
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-2'] });
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 2560, height: 1440,
      usable_x: 0, usable_y: 30, usable_width: 2560, usable_height: 1410,
      scale: 1, transform: 'normal', modes: [], enabled: true },
    { name: 'DP-2', x: 2560, y: 0, width: 2560, height: 1440,
      usable_x: 2560, usable_y: 30, usable_width: 2560, usable_height: 1410,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
  check('the box follows the screen being looked at',
    !!lockEl.children[1]?.querySelector('lock-input')
      && !lockEl.children[0]?.querySelector('lock-input'));

  /* The pane the box is in goes away while the session is locked. A locked
     screen whose only password box is off every visible output is a session
     with no way in but another VT — the compositor only re-sends the lock in
     answer to a session query, and an unplug announces nothing else. */
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 100, y: 50, width: 2560, height: 1440,
      usable_x: 100, usable_y: 80, usable_width: 2560, usable_height: 1410,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
  check('a monitor going away while locked re-draws the lock screen',
    lockEl.children.length === 1);
  check('and the password box lands on a monitor that is still there',
    !!field());
  check('in that monitor\'s own corner of the layout',
    pane()?.style.left === '100px' && pane()?.style.top === '50px'
      && pane()?.style.width === '2560px' && pane()?.style.height === '1440px');
  check('still holding what was typed',
    field()?.value === 'half-typed');
  check('and still focused after the unplug redraw',
    document.activeElement === field());
  check('and still showing the last refusal',
    messageEl()?.textContent === 'Sorry, try again.');

  /* A machine whose PAM could not be loaded still locks. It says so rather
     than silently swallowing every password, because the alternative is
     somebody typing the right one twenty times. */
  emit({ type: 'session.lock', generation: 8, can_authenticate: false });
  check('a session that cannot check a password locks anyway',
    lockEl.hidden === false);
  check('and says so instead of swallowing every attempt',
    (pane()?.querySelector('lock-message')?.textContent ?? '')
      .includes('cannot check a password'));
  check('and that is what a reader is told too, not a promise of a box',
    (announcer()?.textContent ?? '').includes('cannot check a password'));

  emit({ type: 'session.unlock' });
  check('the compositor ends it, and the screen goes', lockEl.hidden === true);
  check('leaving nothing of it behind', lockEl.children.length === 0);

  /* Back to one output for everything after this, which every later section
     assumes. */
  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
}

/* Lock-screen focus: the box is the document's active element, Tab starts
 * from it, re-renders keep it, and the paint handshake recovers it if the
 * engine drops focus while the locked frame goes up. */
{
  const sh = globalThis.__shell;
  const lockEl = sh.lockEl;
  const pane = () => lockEl.children[0];
  const field = () => pane()?.querySelector('lock-input');
  const form = () => field()?.parentElement;
  const key = (el, k, shiftKey = false) => (el.listeners.keydown ?? [])
    .forEach((fn) => fn({ key: k, shiftKey,
      preventDefault() {}, stopPropagation() {} }));
  const click = (el) => (el.listeners.click ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));

  emit({ type: 'session.lock', generation: 19, can_authenticate: true });
  check('a lock makes the password box the document active element',
    document.activeElement === field() && field()?._focused === true);

  /* Tab starts from the field that has the caret: the first press goes to
     the next stop (Unlock), and Shift-Tab comes back to the box. Before the
     box is actually focused the trap saw no active stop and Tab landed back
     on the input instead. */
  key(form(), 'Tab');
  check('Tab from the focused password box moves to the next form control',
    document.activeElement === pane()?.querySelector('lock-unlock'));
  key(form(), 'Tab', true);
  check('and Shift-Tab comes back to the password box',
    document.activeElement === field());

  field().value = 'wrong';
  emit({ type: 'session.lock.error', generation: 19,
    message: 'Sorry, try again.' });
  check('a refusal redraw keeps the caret in the rebuilt password box',
    document.activeElement === field());

  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1600, height: 900,
      usable_x: 0, usable_y: 30, usable_width: 1600, usable_height: 870,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
  check('a layout refresh redraw keeps the caret in the password box',
    document.activeElement === field());
  emit({ type: 'session.unlock' });

  const realRaf = global.requestAnimationFrame;
  const frames = [];
  global.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
  try {
    emit({ type: 'session.lock', generation: 20, can_authenticate: true });
    check('the box is focused as soon as the lock screen is attached',
      document.activeElement === field());
    field().blur();
    check('the engine dropping focus before the handshake clears activeElement',
      document.activeElement === null);
    for (let guard = 0; frames.length > 0 && guard < 40; guard++) {
      const batch = frames.splice(0, frames.length);
      for (const fn of batch) fn(harness.clock += 16);
    }
    check('the paint handshake restores focus to the password box',
      document.activeElement === field()
        && sent.some((m) => m.type === 'session.lock.drawn'
          && m.generation === 20));
  } finally {
    global.requestAnimationFrame = realRaf;
    emit({ type: 'session.unlock' });
  }

  emit({ type: 'output.layout', outputs: [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ] });
}

/* Lock-screen placement on two monitors.
 *
 * The password box belongs on the monitor the user is on, and "on" must be a
 * property of the layout and the user's last choice, never of the order the
 * compositor happened to announce the heads in. These checks clear the
 * output list first so `activeOutput` is unset, then hand the same DP-1/DP-3
 * desk back in both arrival orders and require the same answer each time. */
{
  const sh = globalThis.__shell;
  const lockEl = sh.lockEl;
  const layout = (entries) => emit({ type: 'output.layout', outputs: entries.map(
    ([name, x, active]) => ({
      name, x, y: 0, width: 2560, height: 1440,
      usable_x: x, usable_y: 30, usable_width: 2560, usable_height: 1410,
      scale: 1, transform: 'normal', modes: [], enabled: true,
      ...(active === undefined ? {} : { active }),
    })) });
  const paneWithBox = () =>
    lockEl.children.find((pane) => !!pane.querySelector('lock-input'));
  const boxLeft = () => paneWithBox()?.style.left;
  const oneBox = () =>
    lockEl.children.filter((pane) => !!pane.querySelector('lock-input')).length === 1;

  emit({ type: 'session.unlock' });
  /* The harness keeps DP-1 alive throughout — later sections hold its
     record — so an unset active output is made explicitly rather than by
     unplugging the one monitor every later block uses. */
  sh.activeOutputForTest = null;
  check('the active output can be unset before any monitor is chosen',
    sh.activeOutput === null);

  /* DP-3 has never been seen by this page; it arrives first in the list,
     with DP-1 second, which is the order the old first-arrival fallback
     turned into "DP-3 is active". */
  layout([['DP-3', 2560], ['DP-1', 0]]);
  check('reversed arrival order still selects the leftmost output deterministically',
    sh.activeOutput === 'DP-1');
  emit({ type: 'session.lock', generation: 31, can_authenticate: true });
  check('both monitors get a lock pane', lockEl.children.length === 2);
  check('and one password box, on the primary monitor rather than the first announced',
    oneBox() && boxLeft() === '0px');
  emit({ type: 'session.unlock' });

  /* Drop DP-3 and let it arrive again from the other side of the layout
     while the active output is unset; the answer is still the primary. */
  layout([['DP-1', 0]]);
  sh.activeOutputForTest = null;
  layout([['DP-1', 0], ['DP-3', 2560]]);
  check('and the same monitor when the new output arrives second',
    sh.activeOutput === 'DP-1');
  emit({ type: 'session.lock', generation: 32, can_authenticate: true });
  check('and the box is on it in that order too',
    oneBox() && boxLeft() === '0px');
  emit({ type: 'session.unlock' });

  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-3'] });
  emit({ type: 'session.lock', generation: 33, can_authenticate: true });
  check('an explicit active output keeps the box on the monitor being looked at',
    oneBox() && boxLeft() === '2560px');
  /* Unplug and replug an inactive monitor while locked: the chosen monitor
     must not change under the person typing. */
  layout([['DP-1', 0], ['DP-2', 5120], ['DP-3', 2560]]);
  layout([['DP-1', 0], ['DP-3', 2560]]);
  check('with an inactive monitor gone the box stays on DP-3',
    oneBox() && boxLeft() === '2560px');
  layout([['DP-1', 0], ['DP-2', 5120], ['DP-3', 2560]]);
  check('and replugging it does not jump the box off the locked monitor',
    oneBox() && boxLeft() === '2560px' && sh.activeOutput === 'DP-3');
  emit({ type: 'session.unlock' });
  layout([['DP-1', 0], ['DP-3', 2560]]);

  /* A floating window is not a tiling-tree leaf; focusing it is still the
     user moving to the monitor hosting its workspace. */
  emit({ type: 'config', layout: mode,
    rules: [...HARNESS_RULES, { app_id: 'float-probe', floating: true }] });
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-3'] });
  emit({ type: 'view.added', id: 940, title: 'float-probe',
    app_id: 'float-probe', output: 'DP-3', min_width: 0, min_height: 0,
    floating: true, width: 400, height: 300 });
  emit({ type: 'shell.command', command: 'output.focus', args: ['DP-1'] });
  emit({ type: 'view.focused', id: 940 });
  check('focusing a floating window moves the active output to its monitor',
    sh.activeOutput === 'DP-3');
  emit({ type: 'view.removed', id: 940 });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });

  /* A page that restarted inside a session has no activeOutput of its own;
     the compositor's `active` flag is the last answer the shell gave it and
     beats the layout's insertion order. DP-3 is existing here, so the old
     fallback would choose DP-1 from the map. */
  sh.activeOutputForTest = null;
  layout([['DP-1', 0, false], ['DP-3', 2560, true]]);
  check('a layout that advertises an active output adopts it',
    sh.activeOutput === 'DP-3');
  emit({ type: 'session.lock', generation: 34, can_authenticate: true });
  check('and the box opens there', oneBox() && boxLeft() === '2560px');
  emit({ type: 'session.unlock' });

  layout([['DP-1', 0]]);
  check('with only the primary monitor left it is active again',
    sh.outputs.size === 1 && sh.activeOutput === 'DP-1');
}

/* --- custom wallpaper extensions ---------------------------------------
 *
 * A user script named in `wallpaper_extensions` registers a wallpaper through
 * `registerWallpaper`, and `wallpaper_extension` selects which one draws the
 * desktop background — per output, on that output's own `.desktop`, so each
 * monitor can run its own scene. The extension renders in the page, so it works
 * under every compositor renderer, Vulkan included, with no GLSL and no GPU
 * shader path. What is checkable from here is the lifecycle the contract
 * states: apply once when selected, clear before it is taken away or replaced,
 * options passed through untouched, the per-output override, and registration
 * refusing the several ways a user script can be wrong so a bad script cannot
 * take the desktop down with it. If the shell has not landed the API every
 * check below fails without throwing, so the rest of the suite still runs.
 * --------------------------------------------------------------------- */

{
  const sh = globalThis.__shell;
  const reg = sh.registerWallpaper;
  const registry = sh.wallpaperRegistry;
  const applyOut = sh.applyOutputWallpaperExtension;
  const active = sh.activeWallpaperExtensions;
  const hasApi = typeof reg === 'function' && registry instanceof Map
    && typeof applyOut === 'function' && active instanceof Map;
  const out = sh.outputs.get('DP-1');
  const desk = out?.el;
  const throws = (fn) => { try { fn(); return false; } catch (_) { return true; } };

  /* Kept in this block's closure so every lifecycle call lands in the same
     counters, and the probe draws with a class the stub classList supports —
     the real gradient demo injects a stylesheet, which is a browser's job to
     check, not this harness's. */
  const seen = { applies: 0, clears: 0, options: null, roots: [] };
  const descriptor = {
    apply(ctx) { seen.applies++; seen.options = ctx.options; seen.roots.push(ctx.root); ctx.root.classList.add('wallpaper-probe'); },
    clear(ctx) { seen.clears++; ctx.root.classList.remove('wallpaper-probe'); },
  };

  let registered = false;
  if (hasApi) {
    try { reg('probe', descriptor); } catch (_) { /* reported below */ }
    registered = registry.has('probe')
      && registry.get('probe')?.apply === descriptor.apply;
  }
  check('a valid wallpaper descriptor registers and is kept', registered);
  check('an invalid wallpaper name is rejected',
    hasApi && throws(() => reg('bad name', descriptor)));
  check('a descriptor with no apply is rejected',
    hasApi && throws(() => reg('noapply', { clear() {} })));
  check('a duplicate wallpaper name is rejected',
    hasApi && throws(() => reg('probe', descriptor)));

  /* Applied to one output: the class lands on that output's own desktop (not
     the document element), the root handed over is the desktop, and the
     options arrive untouched. */
  if (hasApi) applyOut(out, 'probe', { tag: 'a' });
  check('selecting a wallpaper applies it once', hasApi && seen.applies === 1);
  check('it marks the output desktop, not the document element',
    hasApi && desk.classList.contains('wallpaper-probe')
      && !document.documentElement.classList.contains('wallpaper-probe'));
  check('the root handed to apply is the output desktop',
    hasApi && seen.roots[0] === desk);
  check('the options are passed through untouched',
    hasApi && seen.options?.tag === 'a');
  check('the output is tracked as active', hasApi && active.get('DP-1') === 'probe');

  /* Deselecting clears it and takes the class back off. */
  if (hasApi) applyOut(out, null);
  check('deselecting a wallpaper clears it', hasApi && seen.clears === 1);
  check('and removes its mark',
    hasApi && !desk.classList.contains('wallpaper-probe'));
  check('and forgets the output', hasApi && !active.has('DP-1'));

  /* Replacing one wallpaper with another clears the first before the second
     goes up, so two are never both in force on one output. */
  const second = {
    apply(ctx) { seen.options = ctx.options; ctx.root.classList.add('wallpaper-second'); },
    clear(ctx) { ctx.root.classList.remove('wallpaper-second'); },
  };
  if (hasApi) { reg('second', second); applyOut(out, 'probe', {}); applyOut(out, 'second', {}); }
  check('replacing a wallpaper clears the previous one',
    hasApi && seen.clears === 2 && !desk.classList.contains('wallpaper-probe'));
  check('and applies the replacement',
    hasApi && desk.classList.contains('wallpaper-second'));
  if (hasApi) applyOut(out, null);
  check('the replacement is cleared on deselect',
    hasApi && !desk.classList.contains('wallpaper-second'));

  /* A name nothing registered draws nothing rather than throwing: the shell's
     own gradient shows, the same fallback a missing layout strikes. */
  const realError = console.error;
  let logged = false;
  let threw = false;
  console.error = () => { logged = true; };
  try { if (hasApi) applyOut(out, 'nope', {}); } catch (_) { threw = true; }
  console.error = realError;
  check('an unregistered wallpaper does not throw', hasApi && !threw);
  check('and logs the failure', hasApi && logged);

  /* A throwing apply is contained: it logs and leaves nothing active, so the
     next selection still works. */
  if (hasApi) reg('boom', { apply() { throw new Error('boom'); } });
  logged = false; threw = false;
  console.error = () => { logged = true; };
  try { if (hasApi) applyOut(out, 'boom', {}); } catch (_) { threw = true; }
  console.error = realError;
  check('a throwing wallpaper apply does not throw out', hasApi && !threw);
  check('and logs the failure', hasApi && logged);

  /* The config event wires it up: the page-level selection applies to every
     output, and an active extension suppresses the picture on that output. */
  const appliesBefore = seen.applies;
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper: 'file:///tmp/pic.png',
    wallpaper_extension: 'probe', wallpaper_options: { tag: 'b' } });
  check('a config selecting a wallpaper applies it to the output',
    hasApi && seen.applies > appliesBefore
      && desk.classList.contains('wallpaper-probe'));
  check('and carries the config options', hasApi && seen.options?.tag === 'b');
  check('an active extension suppresses the picture on that output',
    hasApi && !desk.classList.contains('wallpaper'));

  /* A per-output override picks a different scene for one monitor while the
     page-level default stands for the rest. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper_extension: 'probe',
    output_wallpapers: [{ name: 'DP-1', extension: 'second', options: { tag: 'c' } }] });
  check('a per-output override selects its own extension',
    hasApi && desk.classList.contains('wallpaper-second')
      && !desk.classList.contains('wallpaper-probe'));
  check('and carries the per-output options', hasApi && seen.options?.tag === 'c');

  /* An empty per-output extension is no extension on that output: the picture
     shows there even though the page-level default is set. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper: 'file:///tmp/pic.png',
    wallpaper_extension: 'probe',
    output_wallpapers: [{ name: 'DP-1', extension: '' }] });
  check('an empty per-output extension shows the picture on that output',
    hasApi && !desk.classList.contains('wallpaper-second')
      && !desk.classList.contains('wallpaper-probe')
      && desk.classList.contains('wallpaper'));

  /* An empty page-level selection clears it. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper_extension: '' });
  check('an empty config selection clears it',
    hasApi && !desk.classList.contains('wallpaper-probe'));

  /* A video wallpaper must not leak onto an output running an extension, even
     though config applies the video after refreshing extensions; clearing the
     extension restores the video on that output, and re-enabling the extension
     over an already-playing video unloads and hides it again. */
  const prevWallpaperEl = out ? out.wallpaperEl : null;
  const outputVideoEl = new El('video');
  outputVideoEl._playing = false;
  outputVideoEl._loads = 0;
  outputVideoEl.play = function () { this._playing = true; return { catch() {} }; };
  outputVideoEl.pause = function () { this._playing = false; };
  outputVideoEl.load = function () { this._loads++; };
  if (hasApi && !out.wallpaperEl) out.wallpaperEl = outputVideoEl;

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper: 'file:///tmp/loop.mp4',
    wallpaper_extension: 'probe' });
  check('an active extension keeps a video wallpaper hidden and unloaded',
    hasApi && out.wallpaperEl.hidden === true
      && out.wallpaperEl.getAttribute('src') === null
      && wallpaperMediaEl.hidden === true
      && wallpaperMediaEl.getAttribute('src') === null);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper: 'file:///tmp/loop.mp4',
    wallpaper_extension: '' });
  check('clearing the extension restores the video wallpaper on that output',
    hasApi && out.wallpaperEl.hidden === false
      && out.wallpaperEl.getAttribute('src') === 'file:///tmp/loop.mp4');

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper: 'file:///tmp/loop.mp4',
    wallpaper_extension: 'probe' });
  check('enabling an extension over a playing video unloads and hides it',
    hasApi && out.wallpaperEl.hidden === true
      && out.wallpaperEl.getAttribute('src') === null);

  /* Back to the default desktop for everything after this. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  if (hasApi) out.wallpaperEl = prevWallpaperEl;
}

/* --- an unchanged selection does not restart the wallpaper --------------
 *
 * Every `output.layout` sends `view.query`, whose reply carries `config` — and
 * Rust broadcasts the layout from every layer-shell change, so an unrelated
 * panel arriving or leaving produces a config that changed nothing. The
 * wallpaper extension was cleared and applied again on each of those, which
 * restarts whatever the scene is doing (a drift, a video, a shader) for no
 * reason anybody asked for. The selection is keyed by extension and resolved
 * options, so a new one still goes through the clear-then-apply bargain.
 * --------------------------------------------------------------------- */

{
  const sh = globalThis.__shell;
  const reg = sh.registerWallpaper;
  const out = sh.outputs.get('DP-1');
  const hasApi = typeof reg === 'function' && !!out;
  const seen = { applies: 0, clears: 0 };
  if (hasApi) {
    reg('steadyprobe', {
      apply() { seen.applies++; },
      clear() { seen.clears++; },
    });
  }
  const select = (extension, options) => emit({ type: 'config', layout: mode,
    rules: HARNESS_RULES, wallpaper_extension: extension,
    wallpaper_options: options });

  select('steadyprobe', { tag: 'a' });
  check('a selection applies its wallpaper once', hasApi && seen.applies === 1);

  select('steadyprobe', { tag: 'a' });
  check('the same selection arriving again is not applied a second time',
    hasApi && seen.applies === 1 && seen.clears === 0);

  select('steadyprobe', { tag: 'b' });
  check('changed options clear the old one and apply the new',
    hasApi && seen.applies === 2 && seen.clears === 1);

  select('probe', {});
  check('a different extension clears it and applies its replacement',
    hasApi && seen.applies === 2 && seen.clears === 2);

  /* Back to the default desktop for everything after this. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}

/* --- OLED panel-drive measurement and the guard -------------------------
 *
 * measureImageData and oledBudgetViolations are pure: synthetic pixels in,
 * metrics and budget reasons out. The guard's decision (handleWallpaperSample)
 * is checked on its own with a measurement handed to it, so warn and refuse are
 * verified without a real rasteriser. Guarded like the rest: if the shell has
 * not landed the API the checks fail without throwing.
 * --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const measure = sh.measureImageData;
  const violations = sh.oledBudgetViolations;
  const setGuard = sh.applyWallpaperOledGuard;
  const decide = sh.handleWallpaperSample;
  const hasApi = typeof measure === 'function' && typeof violations === 'function'
    && typeof setGuard === 'function' && typeof decide === 'function';

  const pixels = (n, r, g, b) => {
    const d = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i++) { d[i * 4] = r; d[i * 4 + 1] = g; d[i * 4 + 2] = b; d[i * 4 + 3] = 255; }
    return d;
  };

  const black = hasApi ? measure(pixels(100, 0, 0, 0), 10, 10) : null;
  check('a black frame has zero drive',
    hasApi && black.apl === 0 && black.drive50 === 0 && black.max === 0);
  check('a black frame is within budget', hasApi && violations(black).length === 0);

  const white = hasApi ? measure(pixels(100, 255, 255, 255), 10, 10) : null;
  check('a white frame is full drive',
    hasApi && white.apl === 1 && white.drive50 === 1 && white.max === 1);
  check('a white frame blows every budget', hasApi && violations(white).length === 4);

  const mid = hasApi ? measure(pixels(100, 128, 128, 128), 10, 10) : null;
  check('drive is linear light, not sRGB (0.5 sRGB ~ 0.21 linear)',
    hasApi && mid.apl > 0.2 && mid.apl < 0.25);

  /* The guard decision: a bright frame warns in warn mode and is taken down in
     refuse mode; a within-budget frame is left alone. */
  const out = sh.outputs.get('DP-1');
  const reg = sh.registerWallpaper;
  const applyOut = sh.applyOutputWallpaperExtension;
  const active = sh.activeWallpaperExtensions;
  const bright = { apl: 0.5, drive50: 0.5, max: 1, over25: 0.9 };
  const calm = { apl: 0.01, drive50: 0, max: 0.5, over25: 0.05 };
  const realError = console.error;
  let logged = [];
  console.error = (msg) => { logged.push(String(msg)); };

  let guardApplies = 0;
  if (hasApi) {
    reg('guardprobe', {
      apply(ctx) { guardApplies++; ctx.root.classList.add('guardprobe'); },
      clear(ctx) { ctx.root.classList.remove('guardprobe'); },
    });
    applyOut(out, 'guardprobe', {});
  }

  logged = [];
  if (hasApi) { setGuard('warn'); decide(out, 'guardprobe', bright); }
  check('warn mode logs a frame over budget',
    hasApi && logged.some((m) => m.includes('OLED drive budget')));
  check('warn mode keeps the extension up', hasApi && active.get('DP-1') === 'guardprobe');

  logged = [];
  if (hasApi) { setGuard('refuse'); decide(out, 'guardprobe', bright); }
  check('refuse mode logs the refusal',
    hasApi && logged.some((m) => m.includes('taking it down')));
  check('refuse mode takes the extension down', hasApi && !active.has('DP-1'));

  /* A within-budget frame is left alone even in refuse mode. */
  if (hasApi) { applyOut(out, null); applyOut(out, 'guardprobe', {}); setGuard('refuse'); }
  logged = [];
  if (hasApi) decide(out, 'guardprobe', calm);
  check('a within-budget frame is not flagged', hasApi && logged.length === 0);
  check('and stays up', hasApi && active.get('DP-1') === 'guardprobe');

  /* Once refuse mode takes a config-selected extension down, re-emitting the
     same config must not remount it; changing options or switching the guard
     away from refuse does. */
  if (hasApi) {
    setGuard('warn');
    applyOut(out, null);
    guardApplies = 0;
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      wallpaper_oled_guard: 'refuse',
      wallpaper_extension: 'guardprobe',
      wallpaper_options: { tag: 'x' } });
  }
  const appliesBeforeRefuse = guardApplies;
  logged = [];
  if (hasApi) decide(out, 'guardprobe', bright);
  check('refuse mode takes the config-selected extension down',
    hasApi && appliesBeforeRefuse === 1 && !active.has('DP-1'));

  if (hasApi) {
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      wallpaper_oled_guard: 'refuse',
      wallpaper_extension: 'guardprobe',
      wallpaper_options: { tag: 'x' } });
  }
  check('re-emitting the same config does not remount a refused extension',
    hasApi && guardApplies === appliesBeforeRefuse && !active.has('DP-1'));

  if (hasApi) {
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      wallpaper_oled_guard: 'refuse',
      wallpaper_extension: 'guardprobe',
      wallpaper_options: { tag: 'y' } });
  }
  check('changing options mounts the extension again even after refusal',
    hasApi && guardApplies === appliesBeforeRefuse + 1
      && active.get('DP-1') === 'guardprobe');

  if (hasApi) {
    decide(out, 'guardprobe', bright);
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      wallpaper_oled_guard: 'warn',
      wallpaper_extension: 'guardprobe',
      wallpaper_options: { tag: 'y' } });
  }
  check('switching the guard away from refuse mounts the refused extension again',
    hasApi && guardApplies === appliesBeforeRefuse + 2
      && active.get('DP-1') === 'guardprobe');

  console.error = realError;
  if (hasApi) {
    setGuard('warn');
    applyOut(out, null);
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  }
}

/* --- wallpaper sampling strips furniture before inlining styles --------
 *
 * sampleWallpaper rasterises a clone of the desktop with the windows and bar
 * stripped out. Inlining computed styles is the expensive part — a property
 * read per node — so it must run over what survives the strip, not over
 * windows and bar modules that are removed straight afterwards. The clone is
 * matched to the live tree by document order, so the strip and the live crawl
 * have to agree on which subtrees are gone. ------------------------------ */
{
  const sample = globalThis.sampleWallpaper;
  const hasSample = typeof sample === 'function';
  const root = new El('main');
  root.clientWidth = 64;
  root.clientHeight = 32;
  const windows = new El('div');
  windows.className = 'windows';
  const win = new El('div');
  win.className = 'window';
  windows.append(win);
  const bg = new El('div');
  bg.className = 'wallpaper';
  const bgChild = new El('div');
  bgChild.className = 'gradient';
  bg.append(bgChild);
  const bar = new El('div');
  bar.className = 'bar';
  const barChild = new El('span');
  barChild.className = 'module';
  bar.append(barChild);
  root.append(windows, bg, bar);

  const styled = [];
  const computed = {
    [Symbol.iterator]: function* () { yield 'color'; },
    getPropertyValue: (p) => (p === 'color' ? 'rgb(1, 2, 3)' : ''),
  };
  const realGetComputedStyle = global.getComputedStyle;
  const realRasterizeClone = globalThis.rasterizeClone;
  let captured = null;
  global.getComputedStyle = (el) => { styled.push(el); return computed; };
  globalThis.rasterizeClone = (clone) => {
    captured = clone;
    return Promise.resolve({ apl: 0, drive50: 0, over25: 0, max: 0 });
  };
  if (hasSample) sample(root).catch(() => {});

  check('sampling queries computed styles only for the wallpaper subtree',
    hasSample && styled.length === 3
    && styled.includes(root) && styled.includes(bg) && styled.includes(bgChild));
  check('stripped furniture is not style-inlined',
    hasSample && !styled.includes(windows) && !styled.includes(win)
    && !styled.includes(bar) && !styled.includes(barChild));
  check('the rasterised clone has the furniture removed',
    hasSample && captured !== null
    && captured.querySelector('.windows') === null
    && captured.querySelector('.bar') === null);
  check('what survives the strip still gets its computed styles',
    hasSample && captured?.querySelector('.gradient')
      ?.style.getPropertyValue('color') === 'rgb(1, 2, 3)');

  if (realGetComputedStyle === undefined) delete global.getComputedStyle;
  else global.getComputedStyle = realGetComputedStyle;
  globalThis.rasterizeClone = realRasterizeClone;
}

/* --- the panel-drive bar widget ----------------------------------------
 *
 * Opt-in via bar_items ("panel"): it samples each output's wallpaper on a slow
 * timer and draws the mean drive. The draw is checked on its own; the timer is
 * checked with setInterval/clearInterval stubbed to capture start/stop, the way
 * the animated-border block does, and the sampler stubbed so no real
 * rasteriser is needed.
 * --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const sync = sh.syncPanelWidget;
  const targets = sh.panelWidgetOutputs;
  const draw = sh.drawPanelReading;
  const hasApi = typeof sync === 'function' && typeof targets === 'function'
    && typeof draw === 'function';
  const out = sh.outputs.get('DP-1');

  /* The draw: a measurement lands on the module as a mean-drive percentage,
     with the full metrics in the tooltip. */
  const panelEl = document.createElement('span');
  if (hasApi) {
    out.modules.panel = panelEl;
    draw(out, { apl: 0.028, max: 0.5, drive50: 0, over25: 0.05 });
  }
  check('the panel module shows the mean drive',
    hasApi && panelEl.textContent.includes('2.8%'));
  check('the panel module tooltip carries the full metrics',
    hasApi && /peak 50%/.test(panelEl.title) && /over half drive 0.00%/.test(panelEl.title));
  check('the output is a widget target while it carries the module',
    hasApi && targets().some((o) => o.name === 'DP-1'));

  /* The timer: started when a bar carries the module, stopped when none does.
     The sampler is stubbed so the initial render does not need a rasteriser. */
  const realSample = globalThis.sampleWallpaper;
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  globalThis.sampleWallpaper = () => Promise.resolve({ apl: 0.01, max: 0.4, drive50: 0, over25: 0 });
  let started = 0, stopped = 0;
  global.setInterval = () => { started++; return 7; };
  global.clearInterval = () => { stopped++; };
  if (hasApi) sync();
  check('a bar with the module starts the sampling timer', hasApi && started === 1);
  if (hasApi) sync();
  check('and does not start a second one', hasApi && started === 1);
  if (hasApi) { delete out.modules.panel; sync(); }
  check('removing the module stops the timer', hasApi && stopped === 1);
  check('and the output is no longer a target',
    hasApi && !targets().some((o) => o.name === 'DP-1'));
  global.setInterval = realSetInterval;
  global.clearInterval = realClearInterval;
  globalThis.sampleWallpaper = realSample;
}

/* --- the panel-drive sparkline ------------------------------------------
 *
 * The widget keeps a bounded ring of the last samples per output and draws
 * them as a sparkline next to the percentage. The ring's bound, its reset
 * on unmount and the points it draws are checked with the draw driven
 * directly, the way the block above drives it: no rasteriser, and a
 * synchronous sequence so the count is exact rather than at the mercy of a
 * timer. --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const draw = sh.drawPanelReading;
  const samplesOf = sh.panelSparklineSamples;
  const pointsOf = sh.panelSparklinePoints;
  const resetSpark = sh.resetPanelSparkline;
  const maxSpark = sh.PANEL_SPARKLINE_MAX;
  const hasSpark = typeof draw === 'function' && typeof samplesOf === 'function'
    && typeof pointsOf === 'function' && typeof resetSpark === 'function'
    && Number.isInteger(maxSpark) && maxSpark > 0;
  const out = sh.outputs.get('DP-1');
  const el = document.createElement('span');
  const reading = (apl) => ({ apl, max: 0.5, drive50: 0, over25: 0.05 });
  const sparkOf = () => el.children.find((c) => c._classes.has('panel-sparkline'));
  const lineOf = () => sparkOf()?.children[0];

  /* A clean ring to count in: the block above drew into this output already. */
  if (hasSpark) { resetSpark(); out.modules.panel = el; }

  /* The bound: five samples past what the ring holds keeps exactly the
     newest maxSpark of them, oldest first. */
  if (hasSpark) {
    for (let i = 1; i <= maxSpark + 5; i++) draw(out, reading(i / 100));
  }
  const kept = hasSpark ? samplesOf(out) : [];
  check('the sparkline ring is bounded at the newest samples',
    hasSpark && kept.length === maxSpark
    && kept[0].toFixed(2) === '0.06'
    && kept.at(-1).toFixed(2) === ((maxSpark + 5) / 100).toFixed(2));

  /* The line beside the percentage: an inline SVG whose polyline carries one
     point per kept sample, a rising drive climbing toward the right. */
  check('a sparkline is drawn next to the percentage',
    hasSpark && el.textContent.includes('31.0%')
    && sparkOf()?.tagName === 'svg'
    && lineOf()?.tagName === 'polyline');
  check('the sparkline SVG and polyline are created in the SVG namespace',
    hasSpark && sparkOf()?.namespaceURI === 'http://www.w3.org/2000/svg'
    && lineOf()?.namespaceURI === 'http://www.w3.org/2000/svg');
  const pts = hasSpark ? (lineOf()?.getAttribute('points') ?? '') : '';
  const pairs = pts === '' ? []
    : pts.split(' ').map((p) => p.split(',').map(Number));
  check('and its points are the kept samples, oldest left to newest right',
    hasSpark && pairs.length === maxSpark
    && pairs[0][0] === 1 && pairs.at(-1)[0] === 31
    && pairs.at(-1)[1] < pairs[0][1]);
  check('the tooltip still carries the full metrics beside the sparkline',
    hasSpark && /mean 31\.0%/.test(el.title) && /peak 50%/.test(el.title));

  /* The points themselves, without a module to draw them into. */
  check('a line needs two ends',
    hasSpark && pointsOf([]) === '' && pointsOf([0.5]) === '');
  check('and the ends are the frame: empty at the bottom, full at the top',
    hasSpark && pointsOf([0, 1]) === '1,9 31,1');
  check('out-of-range samples are clamped to the frame',
    hasSpark && pointsOf([-1, 2]) === '1,9 31,1');
  check('and a non-finite sample is not drawn',
    hasSpark && pointsOf([NaN, 0, 1]) === '1,9 31,1');

  /* Reset: a reading after one starts a fresh ring, and one sample is not a
     line — the sparkline hides rather than drawing a dot that reads as
     data. */
  if (hasSpark) { resetSpark(out); draw(out, reading(0.17)); }
  check('a reading after a reset starts a fresh ring of one',
    hasSpark && samplesOf(out).length === 1 && samplesOf(out)[0] === 0.17);
  check('and one sample draws no line',
    hasSpark && lineOf()?.getAttribute('points') === ''
    && sparkOf()?.hidden === true);

  /* Unmount: while the bar carries the module samples accumulate; taking it
     down — the timer stopping, via syncPanelWidget — forgets the ring, so a
     remount does not resume a line from before the module went away. The
     timer is armed first, the way a mounted module leaves it, so syncing
     with the module gone takes the stop branch. */
  const realSetInterval2 = global.setInterval;
  const realClearInterval2 = global.clearInterval;
  const realSample2 = globalThis.sampleWallpaper;
  globalThis.sampleWallpaper = () => Promise.resolve({ apl: 0.01, max: 0.4, drive50: 0, over25: 0 });
  global.setInterval = () => 7;
  global.clearInterval = () => {};
  if (hasSpark) { out.modules.panel = el; sh.syncPanelWidget(); }
  global.setInterval = realSetInterval2;
  global.clearInterval = realClearInterval2;
  globalThis.sampleWallpaper = realSample2;
  if (hasSpark) { draw(out, reading(0.2)); draw(out, reading(0.3)); }
  check('samples accumulate while the module is mounted',
    hasSpark && samplesOf(out).length === 3);
  if (hasSpark) { delete out.modules.panel; sh.syncPanelWidget(); }
  check('unmounting the module forgets its ring',
    hasSpark && samplesOf(out).length === 0);
}

/* --- W3E-06: panel widget cleanup when its last output goes -------------
 *
 * The timer and per-output sparkline ring are stopped/cleared by
 * syncPanelWidget, which used to run only from renderBars(). Removing the
 * sole output carrying the module skips renderBar entirely (outputs is empty),
 * so the five-second interval and the removed output's ring survived for the
 * life of the session. syncOutputs now re-evaluates the widget after its
 * removal loop, and renderBar does so on every surviving bar render.
 * --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const out = sh.outputs.get('DP-1');
  const hasApi = Boolean(out) && typeof sh.syncPanelWidget === 'function';
  const savedInfo = out ? JSON.parse(JSON.stringify(out.info)) : null;
  const realSample = globalThis.sampleWallpaper;
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  let intervalsStarted = 0;
  let intervalsCleared = 0;
  let timerSeq = 500;
  globalThis.sampleWallpaper = () => Promise.resolve({ apl: 0.01, max: 0.4, drive50: 0, over25: 0 });
  global.setInterval = () => { intervalsStarted++; return ++timerSeq; };
  global.clearInterval = () => { intervalsCleared++; };

  if (hasApi) {
    out.modules.panel = document.createElement('span');
    sh.syncPanelWidget();
  }
  check('the panel widget timer arms while the bar carries the module',
    hasApi && sh.panelWidgetTimerForTest !== null && intervalsStarted === 1);
  if (hasApi) {
    sh.drawPanelReading(out, { apl: 0.02, max: 0.4, drive50: 0, over25: 0.05 });
    sh.drawPanelReading(out, { apl: 0.03, max: 0.4, drive50: 0, over25: 0.05 });
  }
  check('the sparkline ring accumulates while the module is mounted',
    hasApi && sh.panelSparklineSamples(out).length === 2);

  if (hasApi) emit({ type: 'output.layout', outputs: [] });
  check('removing the last output stops the panel widget timer',
    hasApi && sh.panelWidgetTimerForTest === null && intervalsCleared >= 1);
  check('and forgets the removed output sparkline ring',
    hasApi && sh.panelSparklineSamples(out).length === 0);

  if (hasApi) {
    emit({ type: 'output.layout', outputs: [savedInfo] });
    const restored = sh.outputs.get('DP-1');
    restored.modules.panel = document.createElement('span');
    const startsBefore = intervalsStarted;
    sh.syncPanelWidget();
    check('adding the module back arms the timer once',
      sh.panelWidgetTimerForTest !== null && intervalsStarted === startsBefore + 1);
    sh.syncPanelWidget();
    check('and a second sync does not start another timer',
      intervalsStarted === startsBefore + 1);
    delete restored.modules.panel;
    sh.syncPanelWidget();
    check('removing the module again stops it', sh.panelWidgetTimerForTest === null);
  }

  global.setInterval = realSetInterval;
  global.clearInterval = realClearInterval;
  globalThis.sampleWallpaper = realSample;
}

/* --- wallpaper: per-output sync, source selection, codec fallback,
 *     and empty re-application (t_f4b4ab54) -------------------------------
 *
 * Appended at the very end of the file, before the final teardown, so sibling
 * branches appending their own blocks merge without conflict. Covers the four
 * behaviours named in the card:
 *   1. per-output class sync when outputs are added/removed;
 *   2. a video URL selected by extension versus an image;
 *   3. a codec the engine cannot play falling back to the desktop colour;
 *   4. config re-application leaving the current wallpaper untouched when
 *      the new value is empty.
 * The harness's `buildDesktop()` carries no `.wallpaper-media` element, so a
 * per-output film element is injected by hand where one is needed; the
 * page-level element is `wallpaperMediaEl`, already wired at the top.
 * --------------------------------------------------------------------- */
{
  const sh = globalThis.__shell;
  const root = document.documentElement;
  const mkVideo = () => {
    const v = new El('video');
    v.className = 'wallpaper-media';
    v.hidden = true;
    v._playing = false;
    v._loads = 0;
    v.play = function () { this._playing = true; return { catch() {} }; };
    v.pause = function () { this._playing = false; };
    v.load = function () { this._loads++; };
    return v;
  };
  const twoOutputs = [
    { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080,
      usable_x: 0, usable_y: 30, usable_width: 1920, usable_height: 1050,
      scale: 1, transform: 'normal', modes: [], enabled: true },
    { name: 'DP-2', x: 1920, y: 0, width: 1280, height: 720,
      usable_x: 1920, usable_y: 30, usable_width: 1280, usable_height: 690,
      scale: 1, transform: 'normal', modes: [], enabled: true },
  ];
  const oneOutput = [twoOutputs[0]];

  /* 1. Per-output class sync on add/remove. A picture config lands `wallpaper`
   *    on the root and on every output's own desktop; a second monitor
   *    arriving afterwards inherits the same state, and the fitting class
   *    follows it. Removal of one output must not disturb the survivor. */
  emit({ type: 'output.layout', outputs: oneOutput });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper: 'file:///pic/wall%20paper.png', wallpaper_mode: 'fit' });
  const dp1 = sh.outputs.get('DP-1');
  check('wallpaper: picture class is on the surviving output desktop',
    root.classList.contains('wallpaper')
    && dp1.el.classList.contains('wallpaper')
    && dp1.el.classList.contains('wallpaper-fit'));

  emit({ type: 'output.layout', outputs: twoOutputs });
  const dp2 = sh.outputs.get('DP-2');
  check('wallpaper: a newly added output inherits the picture and its fitting',
    !!dp2 && dp2.el.classList.contains('wallpaper')
    && dp2.el.classList.contains('wallpaper-fit')
    && !dp2.el.classList.contains('wallpaper-video'));

  /* A video config moves the picture class to `wallpaper-video` on every
   * output that is not running an extension, and a fitting change
   * re-syncs to all of them. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper: 'file:///pic/loop.mp4', wallpaper_mode: 'stretch' });
  check('wallpaper: a video config syncs wallpaper-video to every output',
    root.classList.contains('wallpaper-video')
    && dp1.el.classList.contains('wallpaper-video')
    && dp2.el.classList.contains('wallpaper-video')
    && dp1.el.classList.contains('wallpaper-stretch')
    && dp2.el.classList.contains('wallpaper-stretch'));

  emit({ type: 'output.layout', outputs: oneOutput });
  check('wallpaper: removing one output leaves the survivor synced',
    !sh.outputs.has('DP-2')
    && dp1.el.classList.contains('wallpaper-video')
    && dp1.el.classList.contains('wallpaper-stretch'));

  /* Re-adding the removed output re-syncs it from the current root state. */
  emit({ type: 'output.layout', outputs: twoOutputs });
  const dp2again = sh.outputs.get('DP-2');
  check('wallpaper: a re-added output re-syncs to the current video state',
    !!dp2again && dp2again.el.classList.contains('wallpaper-video')
    && dp2again.el.classList.contains('wallpaper-stretch'));

  /* An output carrying a wallpaper extension has the picture/film classes
   * suppressed on its own desktop while its neighbour keeps them. `probe`
   * was registered by the extension block above; if that API is absent this
   * whole group is skipped rather than failing for the wrong reason. */
  if (sh.registerWallpaper && sh.wallpaperRegistry) {
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      wallpaper: 'file:///pic/loop.mp4', wallpaper_mode: 'fit',
      wallpaper_extension: 'probe',
      output_wallpapers: [{ name: 'DP-2', extension: '' }] });
    const withExt = sh.outputs.get('DP-1');
    const withoutExt = sh.outputs.get('DP-2');
    check('wallpaper: an extension suppresses the film classes on its own output only',
      !withExt.el.classList.contains('wallpaper-video')
      && !withExt.el.classList.contains('wallpaper')
      && withoutExt.el.classList.contains('wallpaper-video')
      && root.classList.contains('wallpaper-video'));
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  } else {
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      wallpaper: 'file:///pic/loop.mp4', wallpaper_mode: 'fit' });
  }

  /* 2. Source selection by extension, through the real config path: a video
   *    extension plays on the media element and never as a `url()`; an image
   *    extension is a picture and unloads any film. Classification is the
   *    pure function's job and is already pinned above; here it is driven
   *    end to end so the two halves cannot drift apart. */
  const pageMedia = wallpaperMediaEl;
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper: 'file:///pic/clip.webm', wallpaper_mode: 'fit' });
  check('wallpaper: a .webm URL is played as a film, not drawn as a picture',
    pageMedia.getAttribute('src') === 'file:///pic/clip.webm'
    && !pageMedia.hidden && pageMedia._playing
    && root.classList.contains('wallpaper-video')
    && !root.style.getPropertyValue('--wallpaper'));

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper: 'file:///pic/wall.png', wallpaper_mode: 'fit' });
  check('wallpaper: a .png URL is drawn as a picture and unloads the film',
    pageMedia.getAttribute('src') === null && pageMedia.hidden
    && !pageMedia._playing
    && root.style.getPropertyValue('--wallpaper') === 'url("file:///pic/wall.png")'
    && !root.classList.contains('wallpaper-video'));

  /* 3. A codec the engine cannot decode: the element fires `error`, the film
   *    is unloaded, the element stays visible on the desktop colour, and the
   *    `wallpaper-video` class comes off root and outputs so no desktop is
   *    left transparent over a film that is not there. A re-broadcast of the
   *    same source must not retry it. */
  {
    const out = sh.outputs.get('DP-1');
    const el = mkVideo();
    const prevEl = out.wallpaperEl;
    out.wallpaperEl = el;
    out.wallpaperMediaEl = el;
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      wallpaper: 'file:///pic.unplayable.mp4', wallpaper_mode: 'fit' });
    const playingBeforeError = el._playing && el.getAttribute('src') === 'file:///pic.unplayable.mp4';
    el.dispatch('error', {});
    check('wallpaper: an undecodable codec falls back to the desktop colour',
      playingBeforeError
      && el.getAttribute('src') === null
      && !el.hidden && !el._playing
      && !root.classList.contains('wallpaper-video')
      && !out.el.classList.contains('wallpaper-video'));

    const loadsBeforeRetry = el._loads;
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      wallpaper: 'file:///pic.unplayable.mp4', wallpaper_mode: 'fit' });
    check('wallpaper: a re-broadcast does not retry an undecodable source',
      el.getAttribute('src') === null && el._loads === loadsBeforeRetry
      && !el.hidden && !el._playing);

    /* A later, different film still plays: the failure is remembered for the
     * failed source only, not for the element. */
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      wallpaper: 'file:///pic/loop.mp4', wallpaper_mode: 'fit' });
    check('wallpaper: a different film plays after a codec failure',
      el.getAttribute('src') === 'file:///pic/loop.mp4'
      && !el.hidden && el._playing
      && root.classList.contains('wallpaper-video'));

    /* A late error for a film already taken down must not disturb the one
     * that replaced it: an error carries no source of its own, so it is
     * judged against the source remembered for the element, and the
     * replaced film's URL is no longer that source. Sequence: the loop film
     * is taken down (picture config), its late error arrives, then a new
     * film is set and must be playing. */
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      wallpaper: 'file:///pic/wall.png', wallpaper_mode: 'fit' });
    el.dispatch('error', {});
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
      wallpaper: 'file:///pic/other.webm', wallpaper_mode: 'fit' });
    check('wallpaper: a late error for a replaced film leaves the new film playing',
      el.getAttribute('src') === 'file:///pic/other.webm'
      && !el.hidden && el._playing);

    out.wallpaperEl = prevEl;
    out.wallpaperMediaEl = prevEl;
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  }

  /* 4. Empty re-application: an explicitly empty `wallpaper` leaves the
   *    current wallpaper — picture, colour and film alike — exactly as it
   *    was, fittings included. Removal is spelled by omitting the key. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper: 'file:///pic/wall.png', wallpaper_mode: 'tile' });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, wallpaper: '' });
  check('wallpaper: an empty re-application leaves a picture untouched',
    root.style.getPropertyValue('--wallpaper') === 'url("file:///pic/wall.png")'
    && root.classList.contains('wallpaper')
    && root.classList.contains('wallpaper-tile')
    && sh.outputs.get('DP-1').el.classList.contains('wallpaper-tile'));

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, wallpaper: '' });
  check('wallpaper: a whitespace-only re-application also leaves it untouched',
    root.style.getPropertyValue('--wallpaper') === 'url("file:///pic/wall.png")'
    && root.classList.contains('wallpaper-tile'));

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    wallpaper: 'file:///pic/loop.mp4', wallpaper_mode: 'fit' });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, wallpaper: '' });
  check('wallpaper: an empty re-application leaves a playing film untouched',
    pageMedia.getAttribute('src') === 'file:///pic/loop.mp4'
    && !pageMedia.hidden && pageMedia._playing
    && root.classList.contains('wallpaper-video')
    && root.classList.contains('wallpaper-fit'));

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, wallpaper: '#1a1b26' });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES, wallpaper: '' });
  check('wallpaper: an empty re-application leaves a colour untouched',
    root.style.getPropertyValue('--wallpaper-color') === '#1a1b26'
    && root.classList.contains('wallpaper'));

  /* Removal still works the way it always did: omit the key. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  check('wallpaper: omitting the key still removes the wallpaper',
    !root.classList.contains('wallpaper')
    && !root.style.getPropertyValue('--wallpaper-color')
    && pageMedia.getAttribute('src') === null && pageMedia.hidden);

  /* Back to a single output in the plain state the rest of the file expects
   * if anything runs after this block. */
  emit({ type: 'output.layout', outputs: oneOutput });
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}

check('teardown clean', process.exitCode !== 1);
/* The shell's bar interval keeps Node's event loop alive; exit explicitly. */
process.exit(process.exitCode ?? 0);
