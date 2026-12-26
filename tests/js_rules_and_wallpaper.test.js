/* SPDX-License-Identifier: MIT
 *
 * Window rules and wallpaper helpers, without a browser.
 *
 * Loads the real data/shell/rules.js and data/shell/wallpaper.js (with
 * panel.js for the OLED budget check they share) against minimal DOM stubs.
 * Covers the ReDoS guards and bounded regex cache, special-workspace names
 * and rule matchers, video-URL parsing, the OLED guard's warn/refuse/stale
 * decisions, and wallpaper config signature de-duplication.
 *
 *   node tests/js_rules_and_wallpaper.test.js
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
 * Minimal DOM/state stubs for wallpaper.js and rules.js
 * ------------------------------------------------------------------------ */

function makeClassList() {
  const set = new Set();
  return {
    add(...names) { for (const name of names) set.add(name); },
    remove(...names) { for (const name of names) set.delete(name); },
    toggle(name, force) {
      const want = force === undefined ? !set.has(name) : !!force;
      if (want) set.add(name);
      else set.delete(name);
      return want;
    },
    contains(name) { return set.has(name); },
    _set: set,
  };
}

function makeStyle() {
  const props = {};
  return {
    setProperty(name, value) { props[name] = String(value); },
    getPropertyValue(name) { return props[name] ?? ''; },
    removeProperty(name) { delete props[name]; },
    _props: props,
  };
}

function makeDocument() {
  const classList = makeClassList();
  const style = makeStyle();
  return {
    classList,
    style,
    documentElement: { classList, style },
    getElementById: () => null,
  };
}

globalThis.windowRules = [];
globalThis.disabledRuleNames = new Set();
globalThis.validWorkspaceId = (value) =>
  Number.isInteger(value) && value >= 1 && value <= 0xffffffff;
globalThis.WALLPAPER_MODES = ['fit', 'stretch', 'center', 'tile'];
globalThis.outputs = new Map();
globalThis.wallpaperRegistry = new Map();
globalThis.wallpaperVideoSrc = null;
globalThis.document = makeDocument();

/* ------------------------------------------------------------------------ *
 * Load the real scripts and expose their top-level state
 * ------------------------------------------------------------------------ */

const shellDir = path.join(__dirname, '..', 'data', 'shell');
const sourceFiles = ['rules.js', 'panel.js', 'wallpaper.js']
  .map((file) => fs.readFileSync(path.join(shellDir, file), 'utf8'))
  .join('\n;\n');

const EXPORTS = `
;globalThis.__rw = {
  ruleRegexIsSafe, compiledRuleRegex, ruleValueMatches, specialName, ruleFor,
  ruleRegexCache, MAX_RULE_REGEX_CACHE,
  MAX_RULE_REGEX_SOURCE: typeof MAX_RULE_REGEX_SOURCE !== 'undefined'
    ? MAX_RULE_REGEX_SOURCE : undefined,
  wallpaperVideoUrl, handleWallpaperSample, guardWallpaperExtension,
  applyWallpaperConfig, applyWallpaperOledGuard, applyOutputWallpaperExtension,
  activeWallpaperExtensions,
  get wallpaperOledGuard() { return wallpaperOledGuard; },
  get wallpaperRootSignature() { return wallpaperRootSignature; },
  set wallpaperRootSignature(v) { wallpaperRootSignature = v; },
  get wallpaperVideoSrc() { return wallpaperVideoSrc; }
};
`;

vm.runInThisContext(`${sourceFiles}\n${EXPORTS}\n`, {
  filename: 'data/shell/rules-panel-wallpaper.js',
});
const RW = globalThis.__rw;

function captureErrors(fn) {
  const real = console.error;
  const logs = [];
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  try {
    return { result: fn(), logs };
  } finally {
    console.error = real;
  }
}

function resetWallpaperDom() {
  const doc = makeDocument();
  globalThis.document = doc;
  globalThis.outputs = new Map();
  globalThis.wallpaperVideoSrc = null;
  RW.wallpaperRootSignature = null;
  RW.activeWallpaperExtensions.clear();
  RW.applyWallpaperOledGuard('warn');
  return doc;
}

/* ------------------------------------------------------------------------ *
 * ruleRegexIsSafe: nested quantifiers refused, ordinary patterns allowed
 * ------------------------------------------------------------------------ */

{
  const safePatterns = [
    '',
    'literal',
    '^firefox$',
    '^foo.*bar$',
    '[a-z0-9]+',
    'a+b*',
    '(foo|bar)+',
    '(a+)?',
    'a(b+)c',
    '([+])+',
    '((a)b)+',
    '\\(a+\\)\\+',
    '(a+)\\?',
  ];
  for (const pattern of safePatterns) {
    check(`ruleRegexIsSafe accepts ${JSON.stringify(pattern)}`,
      RW.ruleRegexIsSafe(pattern) === true);
  }

  const unsafePatterns = [
    '(a+)+',
    '(a+)*',
    '(a*)+',
    '(a?)+',
    '(a+){2,}',
    '(a+){2}',
    '(a{1,2})+',
    '(?:a+)+',
    '(a+b?)+',
    '(foo.*)+',
    '(\\d+)+',
    '([a+]+)+',
    '(a+){',
  ];
  for (const pattern of unsafePatterns) {
    check(`ruleRegexIsSafe refuses ${JSON.stringify(pattern)}`,
      RW.ruleRegexIsSafe(pattern) === false);
  }
}

/* ------------------------------------------------------------------------ *
 * compiledRuleRegex: guards, flag stripping, bounded LRU cache
 * ------------------------------------------------------------------------ */

function compile(condition) {
  return RW.compiledRuleRegex(condition);
}

{
  check('compiledRuleRegex rejects non-condition inputs',
    compile(null) === null && compile(42) === null
    && compile('regex') === null && compile(undefined) === null);

  RW.ruleRegexCache.clear();
  const basic = compile({ regex: '^firefox$', flags: 'i' });
  check('a valid rule regex compiles and matches case-insensitively',
    basic !== null && basic.flags === 'i' && basic.test('Firefox'));
  check('flags default to empty when omitted',
    compile({ regex: 'plain' }).flags === '');

  RW.ruleRegexCache.clear();
  const gi = compile({ regex: 'pip', flags: 'gi' });
  check('the stateful g flag is stripped from compiled rule regexes',
    gi !== null && gi.flags === 'i' && !gi.flags.includes('g'));
  check('a g-flagged pattern matches every time through the shared cache',
    gi.test('PiP') && gi.test('PiP') && gi.test('PiP'));
  const sticky = compile({ regex: 'thing', flags: 'y' });
  check('the stateful y flag is stripped too',
    sticky !== null && sticky.flags === '');

  RW.ruleRegexCache.clear();
  const sharedA = compile({ regex: '^shared$', flags: 'i' });
  const sharedB = compile({ regex: '^shared$', flags: 'ig' });
  check('identical patterns on distinct conditions share one entry and regex',
    sharedA !== null && sharedA === sharedB && RW.ruleRegexCache.size === 1);
  check('the cache key is the stripped flags and pattern source',
    RW.ruleRegexCache.has(JSON.stringify(['i', '^shared$'])));

  const bound = RW.MAX_RULE_REGEX_CACHE;
  check('MAX_RULE_REGEX_CACHE is 128', bound === 128);

  RW.ruleRegexCache.clear();
  for (let i = 0; i < bound * 2; i++) {
    compile({ regex: `flood-${i}-[0-9]+` });
  }
  check('many distinct patterns do not grow the cache past the bound',
    RW.ruleRegexCache.size === bound);
  const lastSource = `flood-${bound * 2 - 1}-[0-9]+`;
  const lastRegex = compile({ regex: lastSource });
  check('the most recent pattern is still cached and matchable',
    lastRegex !== null && lastRegex.test(`flood-${bound * 2 - 1}-42`));

  /* LRU, not FIFO: a hit refreshes recency. */
  RW.ruleRegexCache.clear();
  const hot = compile({ regex: '^hot$' });
  for (let i = 0; i < bound - 1; i++) {
    compile({ regex: `cold-${i}-x` });
  }
  check('the cache fills to the bound while the hot pattern is in use',
    RW.ruleRegexCache.size === bound);
  check('a cache hit returns the same compiled regex', compile({ regex: '^hot$' }) === hot);
  compile({ regex: 'newest-x' });
  check('the hottest pattern survives a flood of one-offs',
    compile({ regex: '^hot$' }) === hot);
  check('while the coldest one-off was evicted instead',
    !RW.ruleRegexCache.has(JSON.stringify(['', 'cold-0-x'])));

  /* Refused patterns are cached as null and logged once on the miss. */
  RW.ruleRegexCache.clear();
  const refusedFirst = captureErrors(() => compile({ regex: '(a+)+$' }));
  const refusedSecond = captureErrors(() => compile({ regex: '(a+)+$' }));
  check('a nested-quantifier pattern is refused to null and cached',
    refusedFirst.result === null && refusedSecond.result === null
    && RW.ruleRegexCache.size === 1);
  check('the nested-quantifier refusal is logged once on the cache miss',
    refusedFirst.logs.length === 1 && refusedSecond.logs.length === 0
    && refusedFirst.logs[0].includes('nested quantifiers'));

  RW.ruleRegexCache.clear();
  captureErrors(() => compile({ regex: '(a+)+$' }));
  for (let i = 0; i < bound * 2; i++) {
    compile({ regex: `post-${i}-x` });
  }
  check('refused patterns count against the same cache bound',
    RW.ruleRegexCache.size === bound);

  RW.ruleRegexCache.clear();
  const invalid = captureErrors(() => compile({ regex: '[' }));
  check('an invalid regex source fails to null and is cached once',
    invalid.result === null && invalid.logs.length === 0
    && RW.ruleRegexCache.size === 1);

  if (RW.MAX_RULE_REGEX_SOURCE !== undefined) {
    const max = RW.MAX_RULE_REGEX_SOURCE;
    check('the regex source length cap is 512', max === 512);

    RW.ruleRegexCache.clear();
    const over = captureErrors(() => compile({ regex: 'a'.repeat(max + 1) }));
    check('an oversized pattern is refused before compiling and logged as too long',
      over.result === null && RW.ruleRegexCache.size === 1
      && over.logs.length === 1 && /source too long/i.test(over.logs[0]));

    RW.ruleRegexCache.clear();
    const atCap = captureErrors(() => compile({ regex: 'a'.repeat(max) }));
    check('a pattern exactly at the length cap still compiles',
      atCap.result !== null && atCap.result.test('a'.repeat(max))
      && atCap.logs.length === 0);
  } else {
    RW.ruleRegexCache.clear();
    const longSource = 'a'.repeat(600);
    const long = compile({ regex: longSource });
    check('the base shell has no regex source length cap yet',
      long !== null && long.test(longSource));
  }

  RW.ruleRegexCache.clear();
}

/* ------------------------------------------------------------------------ *
 * specialName
 * ------------------------------------------------------------------------ */

{
  const s = RW.specialName;
  check('specialName recognises special:NAME and trims it',
    s({ workspace: 'special:scratchpad' }) === 'scratchpad'
    && s({ workspace: 'special:  music  ' }) === 'music'
    && s({ workspace: 'special:pinned' }) === 'pinned');
  check('specialName recognises the bare scratchpad alias',
    s({ workspace: 'scratchpad' }) === 'scratchpad');
  check('specialName rejects ordinary, empty, pinned-bare and malformed rules',
    s({ workspace: '2' }) === null
    && s({ workspace: 'special:' }) === null
    && s({ workspace: 'special:   ' }) === null
    && s({ workspace: 'pinned' }) === null
    && s({ workspace: 2 }) === null
    && s({}) === null
    && s(null) === null);
}

/* ------------------------------------------------------------------------ *
 * ruleFor matchers
 * ------------------------------------------------------------------------ */

function matches(rule, appId = '', title = '', tag = null,
  openingWorkspace = null, extra = {}) {
  globalThis.windowRules = [rule];
  return RW.ruleFor(appId, title, tag, openingWorkspace, extra) === rule;
}

{
  check('legacy app_id is a case-insensitive substring match',
    matches({ app_id: 'firefox' }, 'Firefox Nightly', '')
    && !matches({ app_id: 'firefox' }, 'chromium', ''));
  check('legacy title is a case-insensitive substring match',
    matches({ title: 'youtube' }, 'chromium', 'YouTube Music')
    && !matches({ title: 'youtube' }, 'chromium', 'Docs'));
  check('a rule with neither app_id nor title matches nothing',
    !matches({ effect: 'empty' }, 'anything', 'anything'));

  check('match.app_id string condition is a case-insensitive substring',
    matches({ match: { app_id: 'firefox' } }, 'Firefox Nightly', '')
    && !matches({ match: { app_id: 'firefox' } }, 'chromium', ''));
  check('match contains condition works',
    matches({ match: { app_id: { contains: 'fox' } } }, 'Firefox', '')
    && !matches({ match: { app_id: { contains: 'fox' } } }, 'Chromium', ''));
  check('match equals condition is case-insensitive exact',
    matches({ match: { app_id: { equals: 'Firefox' } } }, 'firefox', '')
    && !matches({ match: { app_id: { equals: 'Firefox' } } }, 'firefox nightly', ''));
  check('match regex condition uses flags and the raw value',
    matches({ match: { app_id: { regex: '^fire' } } }, 'firefox', '')
    && !matches({ match: { app_id: { regex: '^fire' } } }, 'Foxfire', '')
    && matches({ match: { app_id: { regex: '^fire', flags: 'i' } } }, 'Firefox', ''));

  check('multiple match fields must all match',
    matches({ match: { app_id: 'firefox', title: { contains: 'docs' } } },
      'Firefox', 'MDN Docs')
    && !matches({ match: { app_id: 'firefox', title: { contains: 'docs' } } },
      'Firefox', 'MDN Blog'));

  check('class and initial_class both match app_id',
    matches({ match: { class: 'firefox' } }, 'Firefox Nightly', '')
    && matches({ match: { initial_class: { equals: 'kitty' } } }, 'kitty', ''));
  check('initial_title matches the title',
    matches({ match: { initial_title: { contains: 'bash' } } }, '', 'bash - x')
    && !matches({ match: { initial_title: { contains: 'bash' } } }, '', 'zsh'));
  check('tag matches the window tag case-insensitively',
    matches({ match: { tag: { equals: 'work' } } }, '', '', 'Work')
    && !matches({ match: { tag: { equals: 'work' } } }, '', '', null));
  check('a match object with only unknown keys matches nothing',
    !matches({ match: { unknown: 'x' } }, 'anything', 'anything'));

  check('xwayland boolean matcher requires an exact boolean match',
    matches({ match: { xwayland: true } }, '', '', null, null, { xwayland: true })
    && !matches({ match: { xwayland: true } }, '', '', null, null, {})
    && matches({ match: { xwayland: false } }, '', '', null, null, {}));
  check('modal boolean matcher requires an exact boolean match',
    matches({ match: { modal: true } }, '', '', null, null, { modal: true })
    && !matches({ match: { modal: true } }, '', '', null, null, { modal: false })
    && matches({ match: { modal: false } }, '', '', null, null, {}));
  check('group boolean matcher requires an exact boolean match',
    matches({ match: { group: true } }, '', '', null, null, { group: true })
    && !matches({ match: { group: true } }, '', '', null, null, { group: false })
    && matches({ match: { group: false } }, '', '', null, null, {}));

  check('content maps Hyprland image to photo and defaults to none',
    matches({ match: { content: 'image' } }, '', '', null, null, { content: 'photo' })
    && !matches({ match: { content: 'image' } }, '', '', null, null, { content: 'video' })
    && matches({ match: { content: 'video' } }, '', '', null, null, { content: 'video' })
    && matches({ match: { content: 'none' } }, '', '', null, null, {})
    && !matches({ match: { content: 'none' } }, '', '', null, null, { content: 'game' }));

  check('workspace matcher requires a valid integer equal to the opening workspace',
    matches({ match: { workspace: 3 } }, '', '', null, 3)
    && !matches({ match: { workspace: 3 } }, '', '', null, 4)
    && !matches({ match: { workspace: 0 } }, '', '', null, 0)
    && !matches({ match: { workspace: '3' } }, '', '', null, 3)
    && !matches({ match: { workspace: 3 } }, '', '', null, null));

  /* Rule order and named-rule disabling. */
  const disabledRule = { name: 'off-rule', effect: 'disabled', app_id: 'firefox' };
  const appRule = { effect: 'app', app_id: 'firefox' };
  const titleRule = { effect: 'title', title: 'youtube' };
  globalThis.windowRules = [disabledRule, appRule, titleRule];
  globalThis.disabledRuleNames = new Set(['off-rule']);
  check('ruleFor returns the first enabled matching rule',
    RW.ruleFor('Firefox', 'YouTube', null) === appRule);
  check('and picks a title rule when the app does not match',
    RW.ruleFor('chromium', 'YouTube Music', null) === titleRule);
  globalThis.disabledRuleNames = new Set();
  check('re-enabling a named rule lets it match again',
    RW.ruleFor('Firefox', 'YouTube', null) === disabledRule);
  globalThis.windowRules = [];
  check('ruleFor returns null when there are no rules',
    RW.ruleFor('firefox', 'YouTube', null) === null);
}

/* ------------------------------------------------------------------------ *
 * wallpaperVideoUrl: extension, query and fragment parsing
 * ------------------------------------------------------------------------ */

{
  const videoUrls = [
    'https://example.com/clip.mp4',
    'https://example.com/clip.MP4',
    'https://example.com/a/b/movie.webm?token=abc',
    'https://example.com/clip.mov#t=10',
    'https://example.com/clip.webm?token=abc#t=10',
    'https://example.com/clip.mp4?next=/pic.png#frag.mp4',
    'http://example.com/a/b/CLIP.MKV',
    'file:///home/user/video.m4v',
    'https://example.com/clip.ogv',
  ];
  for (const url of videoUrls) {
    check(`wallpaperVideoUrl treats ${url} as a film and preserves it`,
      RW.wallpaperVideoUrl(url) === url);
  }

  const pictureValues = [
    'https://example.com/picture.png',
    'https://example.com/animation.gif',
    'https://example.com/photo.webp',
    'https://example.com/archive.mp4.zip',
    'https://example.com/no-extension',
    'https://example.com/clip.mp4/extra',
    'https://example.com.a/file',
    'https://example.com/clip.png?next=clip.mp4',
    'https://example.com/clip#frag.mp4',
    'url(https://example.com/clip.mp4)',
    'url("/clip.mp4")',
    'linear-gradient(#000, #fff)',
    'radial-gradient(circle, #000, #fff)',
    '/relative/clip.mp4',
    'clip.mp4',
    'mailto:user@example.com/clip.mp4',
  ];
  for (const value of pictureValues) {
    check(`wallpaperVideoUrl leaves ${value} as a picture`,
      RW.wallpaperVideoUrl(value) === null);
  }
}

/* ------------------------------------------------------------------------ *
 * handleWallpaperSample: warn, refuse and stale-output checks
 * ------------------------------------------------------------------------ */

{
  resetWallpaperDom();
  const bright = { apl: 0.5, drive50: 0.5, max: 1, over25: 0.9 };
  const calm = { apl: 0.01, drive50: 0, max: 0.5, over25: 0.05 };
  const output = {
    name: 'DP-1',
    el: { classList: makeClassList() },
    wallpaperEl: null,
    wallpaperExtension: { name: 'probe', descriptor: null, optionsKey: '{}', refused: false },
  };

  RW.applyWallpaperOledGuard('warn');
  RW.activeWallpaperExtensions.set('DP-1', 'probe');
  const calmRun = captureErrors(() => RW.handleWallpaperSample(output, 'probe', calm));
  check('a within-budget sample logs nothing and leaves the extension up',
    calmRun.logs.length === 0
    && RW.activeWallpaperExtensions.get('DP-1') === 'probe'
    && output.wallpaperExtension.refused === false);

  const warnRun = captureErrors(() => RW.handleWallpaperSample(output, 'probe', bright));
  check('warn mode logs an over-budget extension with its output and name',
    warnRun.logs.length === 1
    && warnRun.logs[0].includes('wallpaper extension probe on DP-1')
    && warnRun.logs[0].includes('exceeds the OLED drive budget'));
  check('warn mode keeps the extension mounted and not refused',
    RW.activeWallpaperExtensions.get('DP-1') === 'probe'
    && output.wallpaperExtension.refused === false);

  const staleReplaced = captureErrors(
    () => RW.handleWallpaperSample(output, 'other', bright));
  check('a sample for a replaced extension is ignored',
    staleReplaced.logs.length === 0
    && RW.activeWallpaperExtensions.get('DP-1') === 'probe'
    && output.wallpaperExtension.refused === false);

  RW.activeWallpaperExtensions.delete('DP-1');
  const staleGone = captureErrors(
    () => RW.handleWallpaperSample(output, 'probe', bright));
  check('a sample arriving after the extension was taken down is ignored',
    staleGone.logs.length === 0 && output.wallpaperExtension.refused === false);

  RW.applyWallpaperOledGuard('refuse');
  RW.activeWallpaperExtensions.set('DP-1', 'probe');
  output.wallpaperExtension = {
    name: 'probe', descriptor: null, optionsKey: '{}', refused: false,
  };
  const refuseRun = captureErrors(
    () => RW.handleWallpaperSample(output, 'probe', bright));
  check('refuse mode logs the take-down',
    refuseRun.logs.length === 1
    && refuseRun.logs[0].includes('taking it down')
    && refuseRun.logs[0].includes('exceeds the OLED drive budget'));
  check('refuse mode takes the extension down and marks the selection refused',
    !RW.activeWallpaperExtensions.has('DP-1')
    && output.wallpaperExtension.refused === true
    && output.wallpaperExtension.name === 'probe');

  RW.activeWallpaperExtensions.set('DP-1', 'fresh');
  output.wallpaperExtension = {
    name: 'fresh', descriptor: null, optionsKey: '{}', refused: false,
  };
  const staleRefuse = captureErrors(
    () => RW.handleWallpaperSample(output, 'probe', bright));
  check('a stale sample cannot take down its replacement even in refuse mode',
    staleRefuse.logs.length === 0
    && RW.activeWallpaperExtensions.get('DP-1') === 'fresh'
    && output.wallpaperExtension.refused === false);

  RW.applyWallpaperOledGuard('invalid');
  check('an unknown OLED guard value falls back to warn',
    RW.wallpaperOledGuard === 'warn');
}

/* ------------------------------------------------------------------------ *
 * applyWallpaperConfig: signature de-duplication
 * ------------------------------------------------------------------------ */

{
  const dom = resetWallpaperDom();
  const imageUrl = 'https://example.com/bg.png';
  const imageMessage = { wallpaper: imageUrl, wallpaper_mode: 'fit' };
  RW.applyWallpaperConfig(imageMessage);
  check('an image wallpaper sets the root classes and CSS custom property',
    dom.classList.contains('wallpaper')
    && dom.classList.contains('wallpaper-fit')
    && dom.style.getPropertyValue('--wallpaper') === `url("${imageUrl}")`
    && dom.style.getPropertyValue('--wallpaper-color') === ''
    && RW.wallpaperRootSignature !== null);

  /* Mutate outside the config path; an identical config that is skipped must
     not put the class back, while a changed one must re-apply. */
  dom.classList.toggle('wallpaper-fit', false);
  RW.applyWallpaperConfig({ wallpaper: imageUrl, wallpaper_mode: 'fit' });
  check('an identical config is de-duplicated and not re-applied',
    !dom.classList.contains('wallpaper-fit'));

  RW.applyWallpaperConfig({ wallpaper: imageUrl, wallpaper_mode: 'tile' });
  check('a changed fitting changes the signature and re-applies',
    dom.classList.contains('wallpaper')
    && dom.classList.contains('wallpaper-tile')
    && !dom.classList.contains('wallpaper-fit')
    && dom.style.getPropertyValue('--wallpaper') === `url("${imageUrl}")`);
}

{
  const dom = resetWallpaperDom();
  RW.applyWallpaperConfig({ wallpaper: '#112233' });
  const signature = RW.wallpaperRootSignature;
  const colour = dom.style.getPropertyValue('--wallpaper-color');
  check('a colour wallpaper sets the colour property and root class',
    colour === '#112233' && dom.classList.contains('wallpaper')
    && dom.style.getPropertyValue('--wallpaper') === '');

  RW.applyWallpaperConfig({ wallpaper: '   ' });
  check('an empty wallpaper value leaves the live wallpaper untouched',
    RW.wallpaperRootSignature === signature
    && dom.style.getPropertyValue('--wallpaper-color') === colour
    && dom.classList.contains('wallpaper'));

  RW.applyWallpaperConfig({ wallpaper: '#112233', background_terminal: true });
  check('background_terminal changes the signature and clears the wallpaper',
    RW.wallpaperRootSignature !== signature
    && !dom.classList.contains('wallpaper')
    && dom.style.getPropertyValue('--wallpaper-color') === ''
    && globalThis.wallpaperVideoSrc === null);

  const videoUrl = 'https://example.com/clip.webm?token=1#t=2';
  RW.applyWallpaperConfig({ wallpaper: videoUrl });
  check('a video wallpaper takes the media path rather than a CSS image',
    dom.classList.contains('wallpaper')
    && dom.classList.contains('wallpaper-video')
    && dom.style.getPropertyValue('--wallpaper') === ''
    && dom.style.getPropertyValue('--wallpaper-color') === ''
    && globalThis.wallpaperVideoSrc === videoUrl);
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
