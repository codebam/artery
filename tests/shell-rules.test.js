/* SPDX-License-Identifier: MIT
 *
 * Window-rule, named-special, workspace-rule and rule-regex safety suites
 * split out of tests/shell.test.js.
 *
 * Runs standalone against the real shell scripts (loaded in index.html order)
 * on the shared fake-DOM harness from tests/support/shell-harness.js:
 *
 *   node tests/shell-rules.test.js
 *   node tests/shell-rules.test.js data/shell
 *
 * Dropped tiling tab-group cases (groups, group matcher) stay behind in
 * shell.test.js and are not run here. Exits non-zero on failure.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { createShellHarness } = require('./support/shell-harness.js');

const harness = createShellHarness();
const { sent, emit, check } = harness;

const EXPORTS = ';globalThis.__shell = {'
  + ' views, outputs, workspaceCatalog,'
  + ' workspaceOfForTest: typeof workspaceOf !== "undefined" ? workspaceOf : undefined,'
  + ' floatingForTest: (id) => views.get(id)?.floating ?? null,'
  + ' ruleRegexForTest: typeof compiledRuleRegex !== "undefined" ? compiledRuleRegex : undefined,'
  + ' ruleRegexCacheForTest: typeof ruleRegexCache !== "undefined" ? ruleRegexCache : undefined,'
  + ' MAX_RULE_REGEX_CACHEForTest: typeof MAX_RULE_REGEX_CACHE !== "undefined" ? MAX_RULE_REGEX_CACHE : undefined,'
  + ' get activeOutput() { return activeOutput; } };';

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

/* --- window-rule matchers ----------------------------------------------
 *
 * Hyprland's vocabulary beyond app_id and title: `class` is the same string
 * under its X11 name, `initial_class` / `initial_title` are the values at map
 * time (which is when a rule is resolved), and `xwayland` and `modal` are the
 * two facts the compositor knows and the page does not. The effects here are
 * just a workspace move and a float, which is enough to tell a match from a
 * miss. */
{
  const open = (id, app, extra = {}) => emit({ type: 'view.added', id,
    title: app, app_id: app, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600, ...extra });
  const workspaceOf = globalThis.__shell.workspaceOfForTest;

  /* These are about what the matchers do, not about which workspace the desk
     was left on by the blocks above — and an unmatched window goes wherever
     that is. Start the block on the workspace the harness began on. */
  const desk = globalThis.__shell.outputs.get('DP-1');
  if (desk && desk.workspace !== 1) {
    emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
  }

  emit({ type: 'config', layout: mode, rules: [
    { match: { class: 'xclass' }, workspace: 7 },
    { match: { xwayland: true }, workspace: 8 },
    { match: { initial_title: 'Dialog Title' }, floating: true,
      width: 200, height: 100 },
    { match: { modal: true }, workspace: 9 },
  ] });

  open(70, 'xclass');
  check('a class matcher is an app_id matcher', workspaceOf(70) === 7);

  open(71, 'wayland-app');
  check('a Wayland window is not xwayland', workspaceOf(71) !== 8);
  open(72, 'xapp', { xwayland: true });
  check('an X11 window matches xwayland', workspaceOf(72) === 8);

  open(73, 'Dialog Title');
  check('initial_title matches the title at map time',
    globalThis.__shell.floatingForTest(73) !== null);

  open(74, 'dialog', { floating: true, parent: 70 });
  check('a floating window with a parent is modal', workspaceOf(74) === 9);
  open(75, 'tiled', { parent: 70 });
  check('a tiled window with a parent is not modal', workspaceOf(75) !== 9);

  /* The shell-side effects: focus, animation and min/max size. */
  emit({ type: 'config', layout: mode, rules: [
    { app_id: 'no-focus', focus: false },
    { app_id: 'still', animation: false },
    { app_id: 'sized', min_width: 400, min_height: 300,
      max_width: 900, max_height: 700 },
  ] });
  const focusMark = sent.length;
  open(76, 'no-focus');
  check('a focus:false rule opens the window without focusing it',
    !sent.slice(focusMark).some((m) => m.type === 'view.focus' && m.id === 76));
  open(77, 'still');
  check('an animation:false rule is remembered on the view',
    globalThis.__shell.views.get(77).noAnimation === true);
  open(78, 'sized');
  const sized = globalThis.__shell.views.get(78);
  check('minsize raises the window floor',
    sized.minWidth === 400 && sized.minHeight === 300);
  check('maxsize is kept as the window ceiling',
    sized.maxWidth === 900 && sized.maxHeight === 700);
  check('and the element carries both',
    sized.el.style.minWidth === '400px' && sized.el.style.maxWidth === '900px');

  /* Hyprland's `tearing` and `idle_inhibit` effects: the shell tells the
     compositor, which is the only side that can act on either. `blur` is
     the same kind of effect — only the compositor can draw it — so it rides
     the same message. */
  emit({ type: 'config', layout: mode, rules: [
    { app_id: 'tear-me', tearing: true, idle_inhibit: true },
    { app_id: 'blur-me', blur: true },
    { app_id: 'confine-me', confine_pointer: true },
  ] });
  const policyMark = sent.length;
  open(79, 'tear-me');
  check('a tearing rule sends view.tearing',
    sent.slice(policyMark).some((m) => m.type === 'view.tearing'
      && m.id === 79 && m.tearing === true));
  check('an idle_inhibit rule sends view.idle_inhibit',
    sent.slice(policyMark).some((m) => m.type === 'view.idle_inhibit'
      && m.id === 79 && m.inhibit === true));
  const blurMark = sent.length;
  open(80, 'blur-me');
  check('a blur rule sends view.blur',
    sent.slice(blurMark).some((m) => m.type === 'view.blur'
      && m.id === 80 && m.blur === true));
  /* And a window no rule claims sends blur off: the compositor keeps the
     last value, so the shell re-states the policy either way. */
  const unblurredMark = sent.length;
  open(81, 'plain');
  check('a window with no rule sends view.blur false',
    sent.slice(unblurredMark).some((m) => m.type === 'view.blur'
      && m.id === 81 && m.blur === false));
  const confineMark = sent.length;
  open(82, 'confine-me');
  check('a confine_pointer rule sends view.confine_pointer',
    sent.slice(confineMark).some((m) => m.type === 'view.confine_pointer'
      && m.id === 82 && m.confine === true));
  check('and a window no rule claims sends confine_pointer false',
    sent.slice(unblurredMark).some((m) => m.type === 'view.confine_pointer'
      && m.id === 81 && m.confine === false));

  /* A `blur: false` rule is a decision of its own, not the absence of one:
     a branch that only acted when a rule asked for blur would report the
     same `false` here for the wrong reason, and would be the branch that
     also forgets to turn the effect back off later. */
  emit({ type: 'config', layout: mode, rules: [
    { app_id: 'no-blur', blur: false },
  ] });
  const refusedMark = sent.length;
  open(86, 'no-blur');
  check('a blur:false rule sends view.blur false',
    sent.slice(refusedMark).some((m) => m.type === 'view.blur'
      && m.id === 86 && m.blur === false));
  check('and never asks for the blur',
    !sent.slice(refusedMark).some((m) => m.type === 'view.blur'
      && m.id === 86 && m.blur === true));
  /* And a window already on screen has to follow a rule that starts or stops
     matching it. `view.blur` is current policy the compositor keeps, and
     reapplyWindowRule is the only place the shell sends it for an open
     window: resolving blur once at map time would leave the effect on, or
     off, for the rest of that window's life however the rule changed. */
  emit({ type: 'config', layout: mode, rules: [
    { match: { title: 'blurred-later' }, blur: true },
  ] });
  const matchedLaterMark = sent.length;
  emit({ type: 'view.props', id: 81, app_id: 'plain', title: 'blurred-later' });
  check('a rule that starts matching an open window sends view.blur true',
    sent.slice(matchedLaterMark).some((m) => m.type === 'view.blur'
      && m.id === 81 && m.blur === true));
  const unmatchedMark = sent.length;
  emit({ type: 'view.props', id: 81, app_id: 'plain', title: 'plain' });
  check('and a rule that stops matching sends view.blur false',
    sent.slice(unmatchedMark).some((m) => m.type === 'view.blur'
      && m.id === 81 && m.blur === false));
  for (const id of [79, 80, 81, 82, 86]) emit({ type: 'view.removed', id });

  /* Hyprland's `content` matcher, from `wp_content_type_v1`. It can change
     while the window is open, through `view.props`. */
  emit({ type: 'config', layout: mode, rules: [
    { match: { content: 'game' }, workspace: 6 },
  ] });
  open(83, 'game', { content: 'game' });
  check('a content matcher sees the declared type', workspaceOf(83) === 6);
  open(84, 'not-a-game', { content: 'none' });
  check('and does not match a different one', workspaceOf(84) !== 6);
  open(85, 'starts-plain');
  check('a window with no content type is not matched', workspaceOf(85) !== 6);
  emit({ type: 'view.props', id: 85, title: 'starts-plain',
    app_id: 'starts-plain', content: 'game' });
  check('a later view.props re-resolves the rule', workspaceOf(85) === 6);
  /* The ids are reused by the stylesheet section below, so they have to go. */
  for (const id of [83, 84, 85]) emit({ type: 'view.removed', id });

  /* The rules above are not the harness's; put them back for anything after. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}

{
  for (const id of [70, 71, 72, 73, 74, 75, 76, 77, 78]) emit({ type: 'view.removed', id });
  const desk = globalThis.__shell.outputs.get('DP-1');
  if (desk && desk.workspace !== 1) {
    emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
  }
}

/* --- named specials -----------------------------------------------------
 *
 * Hyprland's `special:NAME`. A window ruled onto one starts hidden; it is
 * toggled onto the active output by name, and `special.move` sends the focused
 * window there. The bare `scratchpad` is `special:scratchpad` under the name
 * its chord uses. */
{
  const open = (id, app) => emit({ type: 'view.added', id, title: app,
    app_id: app, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600 });

  emit({ type: 'config', layout: mode, rules: [
    { match: { app_id: 'notes' }, workspace: 'special:notes',
      width: 500, height: 400 },
  ] });
  open(120, 'notes');
  const notes = globalThis.__shell.views.get(120);
  check('special:NAME opens a named special hidden',
    notes.special === 'notes' && notes.specialHidden && notes.el.hidden);
  emit({ type: 'shell.command', command: 'special.toggle', args: ['notes'] });
  check('special.toggle shows the named special',
    !notes.specialHidden && !notes.el.hidden);
  emit({ type: 'shell.command', command: 'special.toggle', args: ['notes'] });
  check('special.toggle hides it again', notes.specialHidden && notes.el.hidden);

  open(121, 'movable');
  emit({ type: 'view.focused', id: 121 });
  emit({ type: 'shell.command', command: 'special.move', args: ['notes'] });
  check('special.move sends the focused window to the named special',
    globalThis.__shell.views.get(121).special === 'notes'
      && globalThis.__shell.views.get(121).specialHidden);

  emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
}

{
  for (const id of [120, 121]) emit({ type: 'view.removed', id });
  const desk = globalThis.__shell.outputs.get('DP-1');
  if (desk && desk.workspace !== 1) {
    emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
  }
  if (globalThis.__shell.views.has(1)) emit({ type: 'view.focused', id: 1 });
}

/* --- workspace-rule extras ----------------------------------------------
 *
 * Hyprland's `persistent`, `default_name` and `on-created-empty`. A ruled
 * workspace is made when something switches to it, which is when its default
 * name is taken and its command runs — not at config load. */
{
  const catalog = globalThis.__shell.workspaceCatalog;

  const before = sent.length;
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    workspaces: [{ workspace: 401, default_name: 'dash',
      on_created_empty: 'echo made' }] });
  check('a ruled workspace is not made at load', !catalog.has(401));
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['401'] });
  check('switching to it takes its default_name', catalog.get(401) === 'dash');
  check('and runs on-created-empty',
    sent.slice(before).some((m) => m.type === 'shell.exec'
      && m.command === 'echo made'));

  /* Persistent: an empty workspace a bar asks to remove stays. */
  emit({ type: 'config', layout: mode, rules: HARNESS_RULES,
    workspaces: [{ workspace: 402, persistent: true }] });
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['402'] });
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
  emit({ type: 'workspace.request', id: 402, action: 'remove' });
  check('a persistent workspace is not removed', catalog.has(402));

  emit({ type: 'shell.command', command: 'workspace.switch', args: ['403'] });
  emit({ type: 'shell.command', command: 'workspace.switch', args: ['1'] });
  emit({ type: 'workspace.request', id: 403, action: 'remove' });
  check('an ordinary empty workspace is removed', !catalog.has(403));
}

/* U8: a window-rule regex cannot be turned into a hang by a window's own
 * title. The pattern is config, the title is anything a client says, and the
 * match runs on every title change — so a catastrophic-backtracking pattern
 * and a crafted title were a way to freeze the whole shell page. */
{
  const sh = globalThis.__shell;

  /* The `g` flag made `.test` stateful through `lastIndex`: with the compiled
     regex now cached and reused, that would have matched every other window
     and missed the ones in between. */
  emit({ type: 'config', layout: mode, rules: [
    { match: { title: { regex: 'pip', flags: 'gi' } }, pinned: true,
      width: 320, height: 180 },
  ] });
  emit({ type: 'view.added', id: 911, title: 'PiP one', app_id: 'video',
    tag: null, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600 });
  emit({ type: 'view.added', id: 912, title: 'PiP two', app_id: 'video',
    tag: null, output: 'DP-1', min_width: 0, min_height: 0,
    floating: false, width: 800, height: 600 });
  check('a g-flagged rule matches the second window as reliably as the first',
    sh.views.get(911)?.special === 'pinned'
    && sh.views.get(912)?.special === 'pinned');
  emit({ type: 'view.removed', id: 911 });
  emit({ type: 'view.removed', id: 912 });

  /* A nested quantifier is refused outright rather than run: `(a+)+$` over a
     few thousand `a`s and a non-match is exponential in the title's length,
     which is a page that stops drawing for as long as the backtracking lasts.
     The crafted title below is the shape of the attack; without the lint this
     check would never finish rather than fail. */
  emit({ type: 'config', layout: mode, rules: [
    { match: { title: { regex: '(a+)+$' } }, pinned: true,
      width: 320, height: 180 },
  ] });
  emit({ type: 'view.added', id: 913, title: `${'a'.repeat(3000)}!`,
    app_id: 'crafted', tag: null, output: 'DP-1',
    min_width: 0, min_height: 0, floating: false, width: 800, height: 600 });
  check('a catastrophic rule pattern is refused, not run',
    sh.views.get(913)?.special !== 'pinned');
  emit({ type: 'view.removed', id: 913 });

  /* And the haystack is capped: the match runs against the first few KB of
     the title, never against a string whose length a client decides. */
  emit({ type: 'config', layout: mode, rules: [
    { match: { title: { regex: 'needle' } }, pinned: true,
      width: 320, height: 180 },
  ] });
  emit({ type: 'view.added', id: 914, title: `needle${'x'.repeat(8000)}`,
    app_id: 'capped', tag: null, output: 'DP-1',
    min_width: 0, min_height: 0, floating: false, width: 800, height: 600 });
  emit({ type: 'view.added', id: 915, title: `${'x'.repeat(8000)}needle`,
    app_id: 'capped', tag: null, output: 'DP-1',
    min_width: 0, min_height: 0, floating: false, width: 800, height: 600 });
  check('a rule matches within the capped title',
    sh.views.get(914)?.special === 'pinned');
  check('and a title whose tail is past the cap is not matched against',
    sh.views.get(915)?.special !== 'pinned');
  emit({ type: 'view.removed', id: 914 });
  emit({ type: 'view.removed', id: 915 });

  /* The compiled-regex cache is bounded and keys on the pattern, not on the
     condition object. The WeakMap it replaced was keyed by condition object,
     so every config message — which rebuilds the rule objects — compiled a
     fresh copy of every pattern, and distinct patterns accumulated in the
     cache for as long as something still referenced them. Many distinct
     patterns must not grow it past the bound, identical patterns on distinct
     condition objects must share one entry (and the one compiled regex), and
     a hit must refresh recency (LRU, not FIFO), or a pattern in steady use
     would be evicted by one-off patterns and recompiled on the next title
     change. The bound is the cache's own constant, read back from the shell
     rather than restated here, so a retune of the cap moves with it. */
  {
    const bound = sh.MAX_RULE_REGEX_CACHEForTest;
    const cache = sh.ruleRegexCacheForTest;
    const compile = sh.ruleRegexForTest;
    const flood = (label) => compile({ regex: `bound-${label}-[0-9]+` });

    /* Distinct condition objects, identical pattern: one entry, one regex. */
    cache.clear();
    const first = compile({ regex: '^shared$', flags: 'i' });
    const second = compile({ regex: '^shared$', flags: 'ig' });
    check('identical patterns on distinct conditions share one cache entry',
      cache.size === 1 && first !== null && first === second);
    check('and the shared regex is stripped of the stateful g flag',
      first.flags.includes('i') && !first.flags.includes('g'));

    /* Many distinct patterns: the cache stops at the bound, still working. */
    cache.clear();
    for (let i = 0; i < bound * 2; i++) flood(i);
    check('many distinct patterns do not grow the cache past the bound',
      cache.size === bound);
    check('and the most recent pattern is still cached and matchable',
      compile({ regex: `bound-${bound * 2 - 1}-[0-9]+` }) !== null
      && compile({ regex: `bound-${bound * 2 - 1}-[0-9]+` })
        .test(`bound-${bound * 2 - 1}-42`));

    /* Recency, not insertion order: a hit makes its entry the newest, so a
       flood of one-offs evicts the cold entries around it, not the pattern
       that is match after match. */
    cache.clear();
    const hot = compile({ regex: '^hot$' });
    for (let i = 0; i < bound - 1; i++) flood(`cold${i}`);
    check('the cache fills to the bound while the hot pattern is in use',
      cache.size === bound);
    compile({ regex: '^hot$' });
    flood('newest');
    check('a recently used pattern survives a flood of one-offs',
      compile({ regex: '^hot$' }) === hot);
    check('while the coldest one-off was evicted instead',
      !cache.has(JSON.stringify(['', 'bound-cold0-[0-9]+'])));

    /* Refused patterns are cached as null within the same bound, so the bad
       pattern is refused once rather than recompiled and re-logged on every
       title change — and cannot push the cache past the cap either. */
    cache.clear();
    compile({ regex: '(a+)+$' });
    compile({ regex: '(a+)+$' });
    check('a refused pattern is cached as null, once',
      cache.size === 1 && compile({ regex: '(a+)+$' }) === null);
    for (let i = 0; i < bound * 2; i++) flood(`post${i}`);
    check('refused patterns do not grow the cache past the bound either',
      cache.size === bound);

    cache.clear();
  }

  /* End to end, through the window path the cache exists for: a config with
     far more distinct regex rules than the bound parses, matches only its
     rules, and leaves the cache at the cap. Driven through real windows so
     the flood goes through ruleFor rather than the cache helper alone. */
  {
    const bound = sh.MAX_RULE_REGEX_CACHEForTest;
    const rules = [];
    for (let i = 0; i < bound * 2; i++) {
      rules.push({ match: { title: { regex: `floodwin-${i}$` } },
        pinned: true, width: 320, height: 180 });
    }
    emit({ type: 'config', layout: mode, rules });
    emit({ type: 'view.added', id: 916, title: 'a floodwin-1', app_id: 'flood',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, width: 800, height: 600 });
    emit({ type: 'view.added', id: 917, title: 'nothing here', app_id: 'flood',
      tag: null, output: 'DP-1', min_width: 0, min_height: 0,
      floating: false, width: 800, height: 600 });
    check('a rule past the cache bound still matches through the window path',
      sh.views.get(916)?.special === 'pinned');
    check('and an unmatched window under the same flood is left alone',
      sh.views.get(917)?.special !== 'pinned');
    check('and the cache is at — not above — its bound after the flood',
      sh.ruleRegexCacheForTest.size === bound);
    emit({ type: 'view.removed', id: 916 });
    emit({ type: 'view.removed', id: 917 });
    emit({ type: 'config', layout: mode, rules: HARNESS_RULES });
  }
}

check('teardown clean', process.exitCode !== 1);
/* The shell's bar interval keeps Node's event loop alive; exit explicitly. */
process.exit(process.exitCode ?? 0);
