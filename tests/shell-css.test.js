/* SPDX-License-Identifier: MIT
 *
 * Stylesheet cascade suite split out of tests/shell.test.js.
 *
 * Runs shell.css through the cascade in css.js against the real elements the
 * shell builds on the shared fake-DOM harness (tests/support/shell-harness.js):
 *
 *   node tests/shell-css.test.js
 *   node tests/shell-css.test.js data/shell
 *
 * Exits non-zero on failure.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const css = require('./css.js');
const { createShellHarness } = require('./support/shell-harness.js');

const harness = createShellHarness();
const {
  El, documentElement, sent, wallpaperMediaEl, emit, check,
} = harness;

const EXPORTS = ';globalThis.__shell = { views, outputs,'
  + ' workspaceOfForTest: workspaceOf,'
  + ' wallpaperVideoForTest: wallpaperVideoUrl,'
  + ' reportGeometryForTest: reportGeometry,'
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

/* --- the stylesheet ----------------------------------------------------
 *
 * A window is a border and a hole, and both of them are CSS. Nothing above
 * this point can tell whether that CSS reaches the elements the shell builds:
 * geometry.js toggles `focused` on and the assertion that it did so is an
 * assertion about geometry.js. Rename the class in shell.css alone and the
 * frame stops changing colour with focus, with every test still passing.
 *
 * So shell.css is run through the cascade in css.js against the elements the
 * shell has just built — the real class list, the real ancestors, the real
 * inline styles — and the question asked is the one a browser answers: which
 * declaration wins here? That covers selector matching, specificity, source
 * order, `!important` and var(). It covers no pixels whatever: nothing here
 * knows what `flex: 0 0 8px` looks like, only that it is what is in force.
 * --------------------------------------------------------------------- */
{
  const sheet = css.parse(fs.readFileSync(`${shellDir}/shell.css`, 'utf8'),
    { root: documentElement });

  /* The resolver is itself something that can be wrong, and a broken one
     answers every question with the empty string — which would quietly satisfy
     any assertion phrased as "is not the focus colour". So it is given a
     stylesheet whose answers are known before it is trusted with the real
     one. */
  {
    const fixture = css.parse(
      '.a { color: red; border: 1px solid red }'
      + '.a.b { color: green }'
      + '.c { color: blue }'
      + '.d { color: black !important }');
    const el = new El('div');

    el.className = 'a c';
    check('a later rule of equal specificity wins',
      fixture.value(el, 'color') === 'blue');

    el.className = 'a b c';
    check('and a more specific one wins wherever it sits in the file',
      fixture.value(el, 'color') === 'green');

    el.className = 'e';
    check('a rule that matches nothing contributes nothing',
      fixture.value(el, 'color') === '');

    el.className = 'a b c';
    el.style.color = 'purple';
    check('an inline style beats an ordinary rule',
      fixture.value(el, 'color') === 'purple');

    el.className = 'a b c d';
    check('and !important beats the inline style',
      fixture.value(el, 'color') === 'black');

    el.className = 'a';
    check('a shorthand is seen as the longhands it sets',
      fixture.value(el, 'border-top-style') === 'solid');
  }

  /* The bar's height is the `--bar` variable the bar's own layout stands on;
     30px is the value the shell is drawn with, and var() resolves off the
     document element like every other root variable. */
  {
    const bar = new El('header');
    bar.className = 'bar';
    bar.parentElement = documentElement;
    check('the bar is 30px tall', sheet.value(bar, 'height') === '30px');
  }

  /* Every `display: grid` has a fallback, which is a portability assertion
     rather than a matter of taste.
   *
   * The shell is drawn by whichever engine the backend names, and one of them
   * has no grid: Servo drops the declaration outright — "Unsupported property
   * declaration: 'display: grid'" — and the box falls back to `block`. That
   * turned the overview into a single column of thumbnails running off the
   * bottom of the screen and the empty state into a mark in the top-left
   * corner.
   *
   * The overview keeps its grid and gains an `@supports not (display: grid)`
   * fallback, because measuring said the flex version costs the engines that
   * *do* have grid about twice the compositor CPU. The empty state is flex
   * outright: it is laid out once and has no per-frame cost to protect.
   *
   * So the sweep is not "no grid anywhere" — it is that every rule declaring
   * one is answered by a fallback somewhere in the file. */
  {
    const text = fs.readFileSync(`${shellDir}/shell.css`, 'utf8')
      /* Comments stripped, or this finds the paragraphs explaining the
         fallback and reports them as declarations. */
      .replace(/\/\*[\s\S]*?\*\//g, '');

    const empty = new El('div');
    empty.className = 'empty';
    check('the empty state lays out with flexbox',
      sheet.value(empty, 'display') === 'flex');

    /* The keymap on a full config is fifty chords or more, which is taller
       than the box it is drawn in. That box has been bounded since it was
       written, and until now nothing could scroll it:

       `.empty` is inert so a click on an empty desktop reaches the desktop,
       and `pointer-events` is inherited -- so the wheel went through the list
       to the page behind it. And a `columns: 2` box with a bounded height does
       not scroll at all: it lays out a third column to the right, which with
       `overflow-y` computing the other axis to `auto` put the rest of the
       chords behind a horizontal scrollbar instead.

       A wrapping flex row overflows downwards, which is what a bounded box
       wants. Flex and not grid for the reason the sweep below exists: Servo
       has no grid, and this is drawn by Servo. */
    const keys = new El('pre');
    keys.className = 'keys';
    empty.append(keys);
    check('the keymap wraps into rows rather than into columns',
      sheet.value(keys, 'display') === 'flex'
      && sheet.value(keys, 'flex-wrap') === 'wrap'
      && sheet.value(keys, 'columns') === '');
    check('and a keymap taller than its box scrolls',
      sheet.value(keys, 'overflow-y') === 'auto'
      && sheet.value(keys, 'max-height') !== '');
    check('and takes the wheel, which the empty state around it does not',
      sheet.value(keys, 'pointer-events') === 'auto'
      && sheet.value(empty, 'pointer-events') === 'none');

    /* The focus ring.
     *
     * `kbd-here` is where the keyboard is on whichever surface has it, and it
     * has to be visible on top of every background the pickers already paint
     * for hover and for state. Being last in the file is what settles that
     * without an `!important`, and being an outline is what stops a
     * background painted by a row's own rule from covering it — so both are
     * asserted here rather than trusted to stay that way. A rename in
     * shell.css alone would leave every keyboard assertion above still
     * passing against a highlight nobody could see.
     *
     * The clipboard row is the harder of the two: `.clipboard-row` sets no
     * background of its own, and `.launcher-row` did until the rule that did
     * it was folded into this one. */
    for (const [what, cls] of [['a clipboard row', 'clipboard-row'],
      ['a launcher row', 'launcher-row'], ['a power row', 'power-row'],
      ['a tray menu row', 'tray-menu-row'], ['a network row', 'radio-row']]) {
      const row = new El('button');
      row.className = cls;
      const plain = sheet.value(row, 'outline-style');
      row.className = `${cls} kbd-here`;
      check(`${what} the keyboard is on draws a ring, and does not otherwise`,
        plain !== 'solid' && sheet.value(row, 'outline-style') === 'solid'
        && sheet.value(row, 'outline-color') === '#7aa2f7');
      /* Inside the row's own box: the lists clip, and a ring drawn outside
         the first row would be cut in half by the list it is in. */
      check(`and the ring on ${what} is drawn inside it`,
        sheet.value(row, 'outline-offset') === '-2px');
    }

    /* Nothing about the ring is animated. Everything else in this file that
       changes on a state change fades; a ring that arrives over 120ms is not
       there yet when a held arrow key has already moved on, and somebody
       steering by keyboard is reading their position from it. */
    {
      const row = new El('button');
      row.className = 'launcher-row kbd-here';
      check('and it appears at once rather than fading in',
        !/outline/.test(sheet.value(row, 'transition-property')));
    }

    /* Reduced motion, in the cascade. The media query zeroes the duration
       variables every transition is written against — but only where no
       inline property outranks it, which is why motion.js takes a
       configured pace off the document under the setting (checked above,
       against the document element itself). What the variables cannot
       reach is a literal duration, so the two animations written that
       way are switched off by name under the query and under the class
       alike. */
    {
      const reduce = ['(prefers-reduced-motion: reduce)'];

      /* Under the document element, so the `.motion-off` ancestor rule
         below can reach them the way it reaches the real bar. Whatever
         classes the element happens to carry by now — the game-mode
         block above leaves `motion-off` on it — the pulse is asked
         about with and without that class, deliberately. */
      const tray = new El('button');
      tray.className = 'tray-item needs-attention';
      tray.parentElement = documentElement;
      const savedClasses = documentElement.className;
      documentElement.className = savedClasses.replace(/\bmotion-off\b/g, '').trim();
      check('the tray attention pulse runs while motion is allowed',
        !/none/.test(sheet.value(tray, 'animation')));
      check('and is switched off under reduced motion',
        sheet.value(tray, 'animation', { media: reduce }) === 'none');
      const chevron = new El('span');
      chevron.className = 'tray-menu-chevron';
      chevron.parentElement = documentElement;
      /* `value()` substitutes var(), with nothing behind the root in a
         stubbed tree to substitute from, so the variable is read off the
         raw declaration the cascade holds. */
      check('the chevron turn follows the shared pace variable',
        sheet.declarations(chevron).get('transition').includes('var(--anim)'));
      check('and is switched off under reduced motion',
        sheet.value(chevron, 'transition', { media: reduce }) === 'none');

      documentElement.className = `${savedClasses} motion-off`.trim();
      check('and the pulse is off under the motion-off class too',
        sheet.value(tray, 'animation') === 'none');
      documentElement.className = savedClasses;
    }

    /* The bar's fit budget, asked in CSS. bar.js estimates one button at
       most — the 16rem in BAR_ITEM_MAX_PX, copied from .taskbar's max-width
       — and fits the strips against it. The estimate is only honest while
       every button it prices actually stops there: a workspace pill had no
       cap at all, so a long name ran past the allowance and painted over
       the taskbar the fit had supposedly protected. Both strips are held
       to the same ceiling here, so the number cannot drift in one file
       without the other disagreeing. */
    {
      const pillParent = new El('div');
      pillParent.className = 'workspaces';
      const pill = new El('button');
      pillParent.append(pill);
      const taskParent = new El('div');
      taskParent.className = 'taskbar';
      const task = new El('button');
      taskParent.append(task);
      check('a workspace pill is capped where the fit budget says it stops',
        sheet.value(pill, 'max-width') === sheet.value(task, 'max-width')
        && sheet.value(pill, 'max-width') === '16rem'
        && sheet.value(pill, 'overflow') === 'hidden'
        && sheet.value(pill, 'white-space') === 'nowrap'
        && sheet.value(pill, 'text-overflow') === 'ellipsis');
    }

    /* `:focus-visible` is the browser's own ring for anything reached by Tab
       rather than by the arrow keys — the settings panel's switches, the
       calendar's arrows, the lock screen's buttons, the on-screen
       keyboard's keys and the ANR dialog's rows. It is asserted with the
       element in focus, which is the only state it applies in: without the
       focus the rule matches nothing and the ring could be deleted without
       any check noticing. */
    for (const [what, build] of [
      ['a settings switch', () => {
        const dlg = new El('div'); dlg.className = 'settings-dialog';
        const b = new El('button'); b.className = 'settings-toggle';
        dlg.append(b); documentElement.append(dlg); return b;
      }],
      ['a calendar arrow', () => {
        const cal = new El('div'); cal.id = 'calendar';
        const b = new El('button'); b.className = 'calendar-step';
        cal.append(b); documentElement.append(cal); return b;
      }],
      ['an on-screen keyboard key', () => {
        const box = new El('div'); box.id = 'osk';
        const b = new El('button'); b.className = 'osk-key';
        box.append(b); documentElement.append(box); return b;
      }],
      ['the lock screen Unlock button', () => {
        const lock = new El('div'); lock.id = 'lock';
        const b = new El('button'); b.className = 'lock-unlock';
        lock.append(b); documentElement.append(lock); return b;
      }],
      ['an ANR row', () => {
        const box = new El('div'); box.id = 'anr';
        const dlg = new El('div'); dlg.className = 'screencast-dialog';
        const r = new El('div'); r.className = 'screencast-source';
        dlg.append(r); box.append(dlg); documentElement.append(box);
        return r;
      }],
    ]) {
      const el = build();
      check(`${what} reached by keyboard draws a ring`,
        sheet.value(el, 'outline-style', { focus: true }) === 'solid'
        && sheet.value(el, 'outline-color', { focus: true }) === '#7aa2f7');
      check(`and ${what} unfocused draws none`,
        sheet.value(el, 'outline-style') !== 'solid');
      el.remove();
      el.parentElement?.remove();
    }

    const grids = text.split('\n')
      /* The `@supports` condition names the property it is testing for and is
         not a declaration of it. */
      .filter((line) => !/@supports/.test(line))
      .filter((line) => /display\s*:\s*(inline-)?grid/.test(line));
    check('the overview is the only rule left asking for a grid',
      grids.length === 1);
    check('and an engine without one is given flexbox instead',
      /@supports\s+not\s*\(\s*display\s*:\s*grid\s*\)\s*\{[^}]*\.overview\s*\{[^}]*display\s*:\s*flex/
        .test(text));

    /* The script's half of the same fallback: the flex row needs to be told
       how wide one row is, or it wraps wherever the output runs out. */
    const js = fs.readFileSync(`${shellDir}/scrolling.js`, 'utf8');
    check('and the script asks the engine which of the two it is drawing',
      js.includes("CSS.supports('display', 'grid')")
      && js.includes('maxWidth'));

    /* Translucent lock screen: `.desktop .windows` stays in layout (never
       `display: none`, which collapses its measured rect to 0x0 on DPMS wake
       while locked) while painting nothing through the scrim. */
    {
      const desktop = new El('main');
      desktop.className = 'desktop';
      const winArea = new El('div');
      winArea.className = 'windows';
      const barArea = new El('header');
      barArea.className = 'bar';
      desktop.append(barArea, winArea);
      documentElement.append(desktop);
      documentElement.classList.add('locked', 'lock-transparent');
      check('a transparent lock keeps .desktop .windows in layout while hiding it',
        sheet.value(winArea, 'display') !== 'none'
        && sheet.value(winArea, 'visibility') === 'hidden'
        && sheet.value(winArea, 'opacity') === '0'
        && sheet.value(winArea, 'pointer-events') === 'none');
      check('and still hides the bar under a transparent lock',
        sheet.value(barArea, 'display') === 'none');
      documentElement.classList.remove('locked', 'lock-transparent');
      desktop.remove();
    }
  }

  /* The wallpaper: a picture the compositor resolved, painted by the page.
   *
   * Both halves are checked here because neither is worth much alone — the
   * config handler setting a class nothing styles, or a rule keyed on a class
   * nothing sets, both look exactly like a wallpaper that does not appear.
   * `body` is built for this rather than taken from the harness, which has no
   * document to speak of: what the cascade needs is the tag and the parent. */
  {
    const body = new El('body');
    body.parentElement = documentElement;
    const wallpaperOf = () => sheet.value(body, 'background-image');
    /* The shell's own background is a layered shorthand, which the resolver
       keeps whole under `background` — so "the gradient is what is showing" is
       asked as "there is no background-image over it". */
    check('the shell paints a gradient of its own',
      sheet.value(body, 'background').includes('gradient'));

    emit({ type: 'config', layout: mode,
      wallpaper: 'file:///pic/wall%20paper.png', wallpaper_mode: 'fit' });
    check('a wallpaper is drawn as the desktop background',
      wallpaperOf().includes('url("file:///pic/wall%20paper.png")'));
    check('and the fitting it was given is the one in force',
      sheet.value(body, 'background-size') === 'contain');

    /* The mode changes without the picture being named again, which is what
       `config.wallpaper --mode` alone sends. */
    emit({ type: 'config', layout: mode,
      wallpaper: 'file:///pic/wall%20paper.png', wallpaper_mode: 'tile' });
    check('a tiled wallpaper repeats at its own size',
      sheet.value(body, 'background-repeat') === 'repeat'
      && sheet.value(body, 'background-size') === 'auto');

    /* A colour is a wallpaper too, and lands on the colour rather than the
       image: `background-image: #1a1b26` is nothing at all, and a desktop that
       came up black would look exactly like the setting being ignored. */
    emit({ type: 'config', layout: mode, wallpaper: '#1a1b26' });
    check('a colour paints the desktop rather than an image',
      sheet.value(body, 'background-color') === '#1a1b26'
      && wallpaperOf() === 'none');
    check('and a colour has no fitting to leave behind',
      !documentElement.classList.contains('wallpaper-tile'));

    /* A gradient is an image, because that is the property it belongs to. */
    emit({ type: 'config', layout: mode,
      wallpaper: 'linear-gradient(#1a1b26, #24283b)' });
    check('a gradient is drawn as the image, not the colour',
      wallpaperOf() === 'linear-gradient(#1a1b26, #24283b)');

    /* Absent is the gradient back, and not a black screen: this is what the
       empty `wallpaper` in a config file and `--path ''` over the socket both
       arrive as, so it is the only way back. */
    emit({ type: 'config', layout: mode });
    check('no wallpaper leaves the shell its own background',
      wallpaperOf() === '' && sheet.value(body, 'background').includes('gradient'));

    /* A terminal behind the page wins over a picture in it. Both cannot be
       seen — the page is what would cover the terminal — and the terminal is
       the one that was asked for by running a program. */
    emit({ type: 'config', layout: mode, background_terminal: true,
      wallpaper: 'file:///pic/wall.png' });
    check('a background terminal is not painted over by a wallpaper',
      !wallpaperOf().includes('url('));

    /* The wallpaper, when it moves. A GIF is a picture and the engine
       animates a `background-image` of it, fittings and all; a video cannot
       be one, so it gets an element of its own to play in. */
    const videoFor = globalThis.__shell.wallpaperVideoForTest;
    check('a film is named by its extension',
      videoFor('file:///pic/loop.mp4') === 'file:///pic/loop.mp4'
      && videoFor('https://host/clip.WEBM') === 'https://host/clip.WEBM'
      && videoFor('file:///pic/clip.mkv') === 'file:///pic/clip.mkv');
    check('a query or fragment is not part of the extension',
      videoFor('https://host/loop.mp4?token=abc#t=3') !== null
      && videoFor('https://host/loop') === null);
    check('a picture and a CSS value are never a film',
      videoFor('file:///pic/wall.png') === null
      && videoFor('#1a1b26') === null
      && videoFor('linear-gradient(#000, #fff)') === null
      && videoFor('url(/pic/loop.mp4)') === null);

    /* The cascade needs the element under the document element, as the real
       markup has it under `body`. */
    wallpaperMediaEl.parentElement = documentElement;
    const mediaSrc = () => wallpaperMediaEl.getAttribute('src');
    const loads = () => wallpaperMediaEl._loads;

    /* The animated picture stays on the background path. This is the half
       that makes GIFs work: the engine's own animation runs a background
       image, and `tile` — which a video element cannot do — keeps working. */
    emit({ type: 'config', layout: mode,
      wallpaper: 'file:///pic/anim.gif', wallpaper_mode: 'tile' });
    check('an animated picture is still the desktop background',
      wallpaperOf().includes('url("file:///pic/anim.gif")')
      && sheet.value(body, 'background-repeat') === 'repeat'
      && wallpaperMediaEl.hidden);

    emit({ type: 'config', layout: mode,
      wallpaper: 'file:///pic/loop.mp4', wallpaper_mode: 'fit' });
    check('a video goes to the media element, not to a url()',
      mediaSrc() === 'file:///pic/loop.mp4'
      && !wallpaperMediaEl.hidden && wallpaperMediaEl._playing);
    check('and it is muted and looping, because a wallpaper is not a concert',
      wallpaperMediaEl.autoplay === true && wallpaperMediaEl.muted === true
      && wallpaperMediaEl.loop === true && wallpaperMediaEl.playsInline === true);
    check('and the picture the page would have drawn is gone',
      wallpaperOf() === 'none');
    check('and the fitting is on the element, where object-fit lives',
      sheet.value(wallpaperMediaEl, 'object-fit') === 'contain');

    const afterStart = loads();
    emit({ type: 'config', layout: mode,
      wallpaper: 'file:///pic/loop.mp4', wallpaper_mode: 'fill' });
    check('a fitting change does not restart the film',
      afterStart > 0 && loads() === afterStart
      && mediaSrc() === 'file:///pic/loop.mp4'
      && wallpaperMediaEl._playing);
    check('and fill is the default, which needs no fitting class',
      sheet.value(wallpaperMediaEl, 'object-fit') === 'cover');

    /* `tile` is a picture's mode; on a film it fills the screen rather than
       leaving the desktop colour around a single frame. */
    emit({ type: 'config', layout: mode,
      wallpaper: 'file:///pic/loop.mp4', wallpaper_mode: 'tile' });
    check('tile on a film fills the screen rather than repeating it',
      sheet.value(wallpaperMediaEl, 'object-fit') === 'cover');

    /* A terminal behind the page wins, and it wins by unloading: a film
       nobody can see is still a decoder and a core. */
    emit({ type: 'config', layout: mode, background_terminal: true,
      wallpaper: 'file:///pic/loop.mp4' });
    check('a background terminal stops and unloads the film',
      mediaSrc() === null && wallpaperMediaEl.hidden
      && !wallpaperMediaEl._playing);

    emit({ type: 'config', layout: mode, background_terminal: false,
      wallpaper: 'file:///pic/loop.mp4' });
    check('and taking it away starts the film again',
      mediaSrc() === 'file:///pic/loop.mp4'
      && !wallpaperMediaEl.hidden && wallpaperMediaEl._playing);

    emit({ type: 'config', layout: mode, wallpaper: 'file:///pic/wall.png' });
    check('a picture stops the film rather than hiding it behind one',
      mediaSrc() === null && wallpaperMediaEl.hidden
      && !wallpaperMediaEl._playing
      && wallpaperOf().includes('url("file:///pic/wall.png")'));

    check('and the film element is behind everything and takes no input',
      sheet.value(wallpaperMediaEl, 'pointer-events') === 'none'
      && sheet.value(wallpaperMediaEl, 'z-index') === '-1');

    /* And back to where this section found the desktop: a config event is the
       whole configuration, so leaving one of these in force would hand the
       rest of the file a different shell. */
    emit({ type: 'config', layout: mode });
  }

  /* A shorthand expands to one longhand per side, so this is how a test asks
     what the frame looks like all the way round rather than on one edge. */
  const sides = (el, part) => {
    const values = ['top', 'right', 'bottom', 'left']
      .map((side) => sheet.value(el, `border-${side}-${part}`));
    return values.every((v) => v === values[0]) ? values[0] : 'mixed';
  };
  const snapshot = (el) => [...sheet.declarations(el)]
    .map(([prop, value]) => `${prop}:${value}`).sort().join(';');

  /* Classes seen on a real window element during this section, so the sweep at
     the end is about what the shell does rather than about a list kept here. */
  const seen = new Set();
  const record = () => {
    for (const [, view] of globalThis.__shell.views) {
      for (const c of String(view.el.className).split(/\s+/)) {
        if (c !== '' && c !== 'window') seen.add(c);
      }
    }
  };

  const open = (id, app, floating = false) => emit({ type: 'view.added', id,
    title: app, app_id: app, output: 'DP-1', min_width: 0, min_height: 0,
    floating, width: 800, height: 600 });

  const views = globalThis.__shell.views;
  const outs = globalThis.__shell.outputs;

  /* Everything above has left windows, tabbed containers and fullscreen state
     scattered over the workspaces, and a container someone tabbed earlier
     draws titles instead of the divider this section is about. So it starts on
     one nobody has touched, and parks a window on a second that no monitor is
     showing — which is what makes a hidden window hidden. */
  const workspaceOf = globalThis.__shell.workspaceOfForTest;
  const busy = new Set([...views.keys()].map((id) => workspaceOf(id)));
  const shown = new Set([...outs.values()].map((o) => o.workspace));
  const free = [1, 2, 3, 4, 5, 6, 7, 8, 9]
    .filter((n) => !busy.has(n) && !shown.has(n));
  check('the test found two workspaces of its own', free.length >= 2);
  const [home, park] = free;

  emit({ type: 'shell.command', command: 'workspace.switch',
    args: [String(home)] });
  const output = outs.get(globalThis.__shell.activeOutput);

  open(80, 'framed');
  open(81, 'framed');
  emit({ type: 'view.focused', id: 80 });
  record();

  const framed = views.get(80);
  const other = views.get(81);

  check('a window is drawn as a frame around its hole',
    sheet.value(framed.el, 'display') === 'flex' &&
    sheet.value(framed.el, 'overflow') === 'hidden');
  check('two pixels of border on every side',
    sides(framed.el, 'width') === '2px');

  /* A hole is whole pixels and layout is not.
   *
   * Rounding a fractional rect to the nearest pixel moves the hole outwards
   * half the time, and the compositor then draws the client over the pixel the
   * page painted the border into: invisible at 2px, where the other pixel
   * survives, and the entire border at 1px. The hole has to be the pixels
   * *inside* the rect, so the frame is never overdrawn. */
  {
    const at = sent.length;
    const measured = framed.viewport.getBoundingClientRect;
    framed.viewport.getBoundingClientRect = () => ({
      left: 100.4, top: 50.6, width: 800.9, height: 600.2,
      x: 100.4, y: 50.6,
    });
    globalThis.__shell.reportGeometryForTest(80);
    framed.viewport.getBoundingClientRect = measured;
    const laid = sent.slice(at).find((m) => m.type === 'view.layout' && m.id === 80);
    /* 100.4 .. 901.3 encloses whole pixels 101 .. 901, so x=101 and width=800.
       Nearest-rounding would have said x=100, width=801 — a hole reaching a
       pixel past the frame at both ends. */
    check('a fractional rect becomes the whole pixels inside it',
      laid !== undefined && laid.x === 101 && laid.width === 800);
    /* 50.6 .. 650.8 likewise encloses 51 .. 650, which is 599 rows and not the
       600 the measured height rounds to. */
    check('and the same on the other axis',
      laid !== undefined && laid.y === 51 && laid.height === 599);
    check('with a clip that does not reach past the hole',
      laid === undefined || laid.clip === undefined ||
      (laid.clip.x >= laid.x &&
       laid.clip.x + laid.clip.width <= laid.x + laid.width));

    /* Translating an integer-sized window across fractional pixel coordinates
       (scrolling strip / FLIP slide on focus switch) must keep width and height
       invariant instead of shrinking by 1px mid-slide and triggering SIGWINCH
       redraws in terminal clients like Ghostty/tmux. */
    const slideAt = sent.length;
    for (const left of [17.0, 17.34, 184.72, 0.0]) {
      framed.viewport.getBoundingClientRect = () => ({
        left, top: 17.0, width: 1260.0, height: 1406.0,
        x: left, y: 17.0,
      });
      globalThis.__shell.reportGeometryForTest(80);
    }
    framed.viewport.getBoundingClientRect = measured;
    const slides = sent.slice(slideAt).filter((m) => m.type === 'view.layout' && m.id === 80);
    check('translating an integer-sized window never shrinks width or height by 1px',
      slides.length === 3 &&
      slides.every((m) => m.width === 1260 && m.height === 1406));
  }

  /* Against the custom property rather than against #7aa2f7: a theme from the
     config file arrives as an override of exactly these, so a literal here
     would be asserting the default theme rather than the rule. */
  const radius = sheet.custom(documentElement, '--radius');
  const focusColour = sheet.custom(documentElement, '--border-focus');
  const restColour = sheet.custom(documentElement, '--border');
  check('rounded by the theme rather than by a literal',
    radius !== '' && sheet.value(framed.el, 'border-radius') === radius);
  check('and focused and unfocused are different colours',
    focusColour !== '' && restColour !== '' && focusColour !== restColour);

  /* Two windows differing in one class, so this is the class doing it.
     Solar and the matrix both draw the window beside the focused one in a
     colour of their own — a tier, or a slot in the focus history, is not
     merely "not focused" — so the second half of the pair is asked for there
     rather than the resting grey. */
  const besideColour = (mode === 'solar' || mode === 'matrix')
    ? sheet.custom(documentElement, '--border-hover') : restColour;
  check('the focused window wears the focus colour',
    sides(framed.el, 'color') === focusColour);
  check('and the one beside it does not',
    besideColour !== focusColour && sides(other.el, 'color') === besideColour);

  emit({ type: 'view.focused', id: 81 });
  check('moving focus moves the colour with it',
    sides(other.el, 'color') === focusColour &&
    sides(framed.el, 'color') === besideColour);
  emit({ type: 'view.focused', id: 80 });

  /* The rule the whole file is written around: the compositor paints the
     client into whatever rect this element occupies, on a layer above the web
     view, so anything painted here is composited and then covered. */
  check('the hole is painted with nothing at all',
    sheet.value(framed.viewport, 'background-color') === 'transparent' &&
    sheet.value(framed.viewport, 'background') === '');

  /* The gap between two windows is a real element — that is what makes edge
     dragging need no compositor support — so it has a width of its own and
     must never take any of a window's. */
  const gap = sheet.custom(documentElement, '--gap');
  /* Solar has no dividers, because it has no shared edges: windows overlap on
     purpose there and the space between two of them is not a thing anyone
     could drag. The matrix has none either, for the nearer reason that its
     rectangles are arithmetic: the space between two slots is a number in
     matrix.js, not an element. The area's own inset below still applies to
     both. The canvas has none for both reasons at once: its windows overlap
     and its rectangles are arithmetic. */
  const divider = output.windowsEl.querySelector('.divider');
  if (mode !== 'solar' && mode !== 'matrix' && mode !== 'canvas') {
    check('the shell drew a real element in the gap', divider !== null);
    check('as wide as the gap, and it never grows',
      sheet.value(divider, 'flex-basis') === gap &&
      sheet.value(divider, 'flex-grow') === '0' &&
      sheet.value(divider, 'flex-shrink') === '0');
    check('and its container leaves no CSS gap for it to sit on top of',
      sheet.value(divider.parentElement, 'gap') === '');
  }
  /* The edge padding is inner + outer. With the defaults (outer 0) the two
     resolve to a calc whose value is the inner gap, so the inset is still the
     gap — but an outer gap should widen it, and it is the calc that says so. */
  const edgePadding = sheet.value(output.windowsEl, 'padding-top');
  const gapOuter = sheet.custom(documentElement, '--gap-outer');
  check('the tiling area is inset by that same gap',
    ['top', 'right', 'bottom', 'left'].every((side) =>
      sheet.value(output.windowsEl, `padding-${side}`) === edgePadding));
  check('and the edge padding is the inner gap plus the outer gap',
    edgePadding === `calc(${gap} + ${gapOuter})`);
  /* scrolling.js reads --gap out of the stylesheet at runtime and falls back to
     8 where there are no computed styles, which is every run of this harness.
     The two have to agree or the column arithmetic checked above is not the
     arithmetic that ships. */
  check('which is the 8px this harness and scrolling.js fall back to',
    gap === '8px');

  /* Floating: positioned rather than laid out, and sized as the client asked
     rather than as the frame around it. */
  open(82, 'floaty', true);
  const floaty = views.get(82);
  record();

  check('a floating window carries its rect as an inline style',
    floaty.el.style.left !== '' && floaty.el.style.width !== '');
  /* content-box has to beat the `*` rule that makes everything else
     border-box, or the rect describes the frame and the hole comes out two
     pixels smaller on every side than the client asked for. */
  check('and its rect describes the hole rather than the frame',
    sheet.value(floaty.el, 'box-sizing') === 'content-box');
  const floatingLayer = Number(sheet.value(floaty.el, 'z-index'));
  check('it is lifted above the tiled windows',
    sheet.value(floaty.el, 'position') === 'absolute' && floatingLayer > 0);
  check('and its hole is still a hole',
    sheet.value(floaty.viewport, 'background-color') === 'transparent');

  let before = sent.length;
  emit({ type: 'view.focused', id: 82 });
  emit({ type: 'shell.command', command: 'window.minimized', args: [] });
  check('minimize retains the window in the taskbar but omits its layout',
    floaty.el.hidden
      && output.taskbarEl.children.some((button) => button.dataset.key === '82'));
  check('minimize tells the compositor-owned state',
    sent.slice(before).some((m) => m.type === 'view.minimized'
      && m.id === 82 && m.minimized));
  const taskButton = output.taskbarEl.children.find((button) => button.dataset.key === '82');
  before = sent.length;
  taskButton.click();
  check('activating a minimized taskbar entry restores it before focusing',
    !floaty.hidden
      && sent.slice(before).some((m) => m.type === 'view.minimized'
        && m.id === 82 && !m.minimized)
      && sent.slice(before).some((m) => m.type === 'view.focus' && m.id === 82));
  emit({ type: 'view.added', id: 83, title: 'already minimized', app_id: 'minimized',
    output: 'DP-1', min_width: 0, min_height: 0, floating: true,
    minimized: true, width: 320, height: 200, replay: false });
  check('an initially minimized view starts omitted but remains in the taskbar',
    views.get(83).el.hidden
      && output.taskbarEl.children.some((button) => button.dataset.key === '83'));
  emit({ type: 'view.removed', id: 83 });

  before = sent.length;
  emit({ type: 'view.focused', id: 82 });
  emit({ type: 'shell.command', command: 'window.maximized', args: [] });
  check('maximize marks the focused window without making it fullscreen',
    floaty.el.classList.contains('maximized') &&
    !output.el.classList.contains('has-fullscreen'));
  check('maximize tells the client about its state',
    sent.slice(before).some((m) => m.type === 'view.maximized' &&
      m.id === 82 && m.maximized));
  emit({ type: 'shell.command', command: 'window.maximized.set',
    args: ['82', '0'] });
  check('a client unmaximize request restores the old placement',
    !floaty.el.classList.contains('maximized') && floaty.el.style.left !== '');

  /* A resized-while-maximized column cannot move: the maximized window is
     rendered outside the strip at the whole output, so cycling its column
     width changes nothing on screen (Steam, which asks for
     _NET_WM_STATE_MAXIMIZED on launch, sat at 100% through every press).
     The cycle leaves maximize first, so the window comes back to the
     column the preset is about to set and the resize reaches it. */
  before = sent.length;
  emit({ type: 'shell.command', command: 'window.maximized', args: [] });
  emit({ type: 'view.focused', id: 82 });
  emit({ type: 'shell.command', command: 'layout.column.width', args: [] });
  check('an X client\'s own maximize does not swallow the width cycle',
    !floaty.el.classList.contains('maximized') &&
    sent.slice(before).some((m) => m.type === 'view.maximized' &&
      m.id === 82 && !m.maximized));

  /* Fullscreen over a floating window is the case the !important in shell.css
     exists for: the inline rect is left where it was, and the rule has to win
     over it without the JS stripping and restoring four properties. */
  emit({ type: 'shell.command', command: 'window.fullscreen.set',
    args: ['82', '1'] });
  record();

  check('the desktop knows something on it is fullscreen',
    output.el.classList.contains('has-fullscreen'));
  check('fullscreen takes the frame off entirely',
    sides(floaty.el, 'width') === '0' &&
    sheet.value(floaty.el, 'border-radius') === '0');
  check('and covers the output over the rect the window still carries',
    floaty.el.style.left !== '' &&
    sheet.value(floaty.el, 'left') === '0' &&
    sheet.value(floaty.el, 'top') === '0' &&
    sheet.value(floaty.el, 'width') === 'auto');
  /* Above the floating layer, and this is the whole of what decides it:
     `.window.fullscreen` asks for 10 and `.window.floating` for 5, the two
     selectors are equally specific, and nothing but source order separates
     them. Written the other way round — as they were, fullscreen first — the 5
     won and the 10 had never once applied to anything.

     Which showed nowhere, because a fullscreen window painted nothing at all:
     its border is gone, its hole is transparent, and client surfaces are
     stacked by the compositor rather than by anything the shell says. It
     paints something now — the rule switches off the shadow a floating window
     brings with it — and a window declaring a layer it does not get is worth
     failing on whether or not this year's stylesheet can show it. */
  check('and above a floating window rather than merely level with it',
    Number(sheet.value(floaty.el, 'z-index')) > floatingLayer);
  check('the gap goes with it: fullscreen means the whole output',
    sheet.value(output.windowsEl, 'padding-top') === '0' &&
    sheet.value(output.windowsEl, 'top') === '0');

  if (mode === 'scrolling') {
    /* A transform makes the strip the containing block for anything positioned
       inside it, which would anchor the fullscreen window to the scrolled strip
       rather than to the output. The rule that stops that has to beat the
       strip's own inline transform, which is what !important is for here. */
    const strip = output.windowsEl.querySelector('.strip');
    check('the strip is translated by an inline style',
      strip !== null && strip.style.transform !== '');
    check('and fullscreen stops the scrolling outright',
      strip !== null && sheet.value(strip, 'transform') === 'none');
  }

  emit({ type: 'shell.command', command: 'window.fullscreen.set',
    args: ['82', '0'] });
  check('and the frame comes back when it is over',
    sides(floaty.el, 'width') === '2px');
  emit({ type: 'view.removed', id: 82 });

  if (mode === 'tiling') {
    /* Tabs are the only place the shell draws a title at all — without one
       there is nothing to tell two collapsed windows apart — so this is the
       whole of its titlebar styling. */
    emit({ type: 'shell.command', command: 'layout.tabbed', args: [] });
    const strip = output.windowsEl.querySelector('.tabs');
    const tabs = (strip?.children ?? [])
      .filter((el) => el.classList.contains('tab'));
    check('a tabbed container draws a title strip', tabs.length >= 2);

    const active = tabs.filter((el) => el.classList.contains('active'));
    check('with exactly one title marked as the one on show',
      active.length === 1);
    check('the tab on show is lit',
      sides(active[0], 'color') === focusColour);
    check('and the ones behind it are not',
      tabs.filter((el) => !el.classList.contains('active'))
        .every((el) => sides(el, 'color') === restColour));
    check('each title is one --tab tall',
      sheet.value(tabs[0], 'height') ===
        sheet.custom(documentElement, '--tab'));
    /* The strip scrolls rather than squashing: tabs keep a floor and
       ellipsise, the strip takes the overflow. */
    check('the tab strip scrolls horizontally when it overflows',
      sheet.value(strip, 'overflow-x') === 'auto'
      && sheet.value(strip, 'min-width') === '0');
    check('a tab ellipsises instead of pushing its neighbours',
      sheet.value(tabs[0], 'text-overflow') === 'ellipsis'
      && sheet.value(tabs[0], 'white-space') === 'nowrap'
      && sheet.value(tabs[0], 'overflow') === 'hidden');
    check('and keeps a readable floor, so the ellipsis has text to eat',
      sheet.value(tabs[0], 'min-inline-size') === '6rem');

    emit({ type: 'shell.command', command: 'layout.toggle', args: [] });
  }

  /* Hidden on another workspace: the element stays in the DOM so the client
     stays alive, so something has to stop it being drawn. */
  emit({ type: 'view.focused', id: 81 });
  emit({ type: 'shell.command', command: 'workspace.move',
    args: [String(park)] });
  check('the test parked a window off screen', other.el.hidden);
  check('and a parked window is not drawn',
    sheet.value(other.el, 'display') === 'none');
  emit({ type: 'view.focused', id: 80 });

  /* In the overview a window is a miniature of itself, and the rule that says
     so reaches it through the thumbnail it was rendered into — a descendant
     selector, so this is a check that the tree the shell built has the shape
     the stylesheet expects. */
  emit({ type: 'shell.command', command: 'layout.overview', args: [] });
  record();
  check('a window in a thumbnail is drawn with a thinner frame',
    sides(framed.el, 'width') === '1px');
  check('and without the shadow it would otherwise cast',
    sheet.value(framed.el, 'box-shadow') === 'none');
  /* Kept for the sweep below, which needs somewhere a window can be dragged
     between workspaces. The overview closing detaches this from the desktop
     but not from the thumbnail above it, which is the part that matters. */
  const insideThumb = framed.el.parentElement;

  emit({ type: 'shell.command', command: 'layout.overview', args: [] });
  check('and it is the full frame again once the overview is gone',
    sides(framed.el, 'width') === '2px');

  /* Both directions of the same drift.
   *
   * A class renamed in shell.css alone leaves a rule that can never match; one
   * renamed in the shell alone leaves a state nothing draws. Neither shows up
   * as anything but a window that stops changing appearance, which no other
   * test in this file can see. */
  const states = new Set();
  for (const rule of sheet.rules) {
    const subject = rule.parts[rule.parts.length - 1].compound;
    if (!subject.classes.includes('window')) continue;
    for (const c of subject.classes) if (c !== 'window') states.add(c);
  }
  check('the stylesheet draws several window states', states.size >= 5);
  check('every one of them is a class the shell actually sets',
    [...states].every((c) => src.includes(`'${c}'`)));
  check('and every class the shell put on a window is one it draws',
    seen.size > 0 && [...seen].every((c) => states.has(c)));

  /* And that each of those rules still reaches a window, rather than existing
     and being overridden into having no effect at all.

     The probe goes inside a thumbnail because one of the states — being
     carried to another workspace — is only ever drawn there, and a bare
     .window would report that rule as dead when it is merely somewhere
     else. */
  const probe = document.createElement('section');
  insideThumb.append(probe);
  probe.className = 'window';
  const plain = snapshot(probe);
  check('each state changes how the window is drawn', [...states].every((c) => {
    probe.className = `window ${c}`;
    return snapshot(probe) !== plain;
  }));
  /* And that none of those layers is above the bar.
   *
   * The shell is one buffer under the clients, so what the compositor draws
   * over the windows is a crop of this same page — the bar under `auto` is
   * exactly that. A window layer that outranks the bar here is therefore a
   * window border drawn across the clock on screen, in every backend, and the
   * only place the question can be asked is the stylesheet: `.windows` makes
   * no stacking context of its own, so a window's z-index competes with the
   * bar's directly.
   *
   * It went wrong with two of these already at 4 and 5 against a bar at 3.
   * Written as a sweep over the states rather than as a list, so a layer added
   * later is held to the same rule without anyone remembering this. */
  const layer = new El('div');
  layer.className = 'bar';
  const barZ = Number(sheet.value(layer, 'z-index'));
  check('the bar is drawn on a layer of its own', Number.isFinite(barZ));

  const above = [...states].filter((c) => {
    probe.className = `window ${c}`;
    const z = Number(sheet.value(probe, 'z-index'));
    /* Fullscreen is the one exception, and not really one: it does cover the
       bar, by taking it off the desktop with `display: none` rather than by
       being drawn over it. */
    return c !== 'fullscreen' && Number.isFinite(z) && z >= barZ;
  });
  check('and every window layer is under it', above.length === 0);
  check('including the ones a lifted window carries',
    ['floating', 'front', 'sun'].every((c) => {
      probe.className = `window ${c}`;
      return Number(sheet.value(probe, 'z-index')) < barZ;
    }));

  probe.remove();

  /* The calendar hangs off the bar, so it has to be drawn over it — a dropdown
     under the thing it drops from is a dropdown nobody can read. The other
     half is the one the marked day depends on: `today` has to change how the
     cell is drawn, or the one state in the grid is invisible and the whole
     panel is a table of numbers. */
  {
    const dropdown = new El('div');
    dropdown.id = 'calendar';
    const layer = new El('div');
    layer.className = 'bar';
    check('the calendar is drawn over the bar it hangs from',
      Number(sheet.value(dropdown, 'z-index'))
        > Number(sheet.value(layer, 'z-index')));

    const day = new El('span');
    day.className = 'calendar-day';
    const plain = snapshot(day);
    day.className = 'calendar-day today';
    check('and today is drawn differently from every other day',
      snapshot(day) !== plain);
    day.className = 'calendar-day adjacent';
    check('as is a day belonging to the month next door',
      snapshot(day) !== plain);
  }

  /* Forced colours.
   *
   * `@media (forced-colors: active)` is where the platform takes the
   * palette over: author colours are remapped to the user's, and a state
   * the shell draws with a fill alone becomes a fill the colour of
   * everything around it. The block at the end of shell.css is what keeps
   * the frame, the ring where the keyboard is and the selected row
   * findable there — asked for here with the media query in force, and
   * against the same elements without it, because a rule that also fires
   * on an ordinary desktop would be restyling the shell for everybody. */
  {
    const fc = { media: ['(forced-colors: active)'] };
    const syn = (cls, tag = 'div') => {
      const el = new El(tag);
      el.className = cls;
      return el;
    };

    /* The frame first: an unfocused window against Canvas, a focused one
       told apart by a ring rather than by a colour the theme may place
       next to its own Highlight, and a selected one told apart from the
       focused one by the ring's shape — both would otherwise be the same
       Highlight border. */
    const win = syn('window');
    check('under forced colours a window frame is CanvasText on Canvas',
      sheet.value(win, 'border-top-color', fc) === 'CanvasText'
      && sheet.value(win, 'border-top-width', fc) === '2px');
    win.className = 'window focused';
    check('and focus adds a Highlight ring of its own',
      sheet.value(win, 'border-top-color', fc) === 'Highlight'
      && sheet.value(win, 'outline-style', fc) === 'solid'
      && sheet.value(win, 'outline-width', fc) === '2px'
      && sheet.value(win, 'outline-color', fc) === 'Highlight'
      && sheet.value(win, 'outline-width') === '1px');
    win.className = 'window selected';
    check('and selection is a double ring with no glow under it',
      sheet.value(win, 'border-top-color', fc) === 'Highlight'
      && sheet.value(win, 'outline-style', fc) === 'double'
      && sheet.value(win, 'outline-width', fc) === '3px'
      && sheet.value(win, 'box-shadow', fc) === 'none');
    /* The two states forced colours must not resurrect: a fullscreen
       window has no frame to recolour, and the gap a divider is measured
       by is geometry, not chrome. */
    win.className = 'window fullscreen';
    check('but fullscreen still takes the frame off entirely',
      sheet.value(win, 'border-top-width', fc) === '0');
    check('and the gap does not move',
      sheet.custom(documentElement, '--gap', fc) === '8px');

    /* The row the arrow keys are on. Its ring in the ordinary theme is the
       focus colour, which here would sit on its own Highlight fill and
       vanish — so under forced colours the ring is the other colour of
       the pair. */
    const kbd = syn('launcher-row kbd-here', 'button');
    check('the keyboard row is Highlight with a CanvasText ring',
      sheet.value(kbd, 'background-color', fc) === 'Highlight'
      && sheet.value(kbd, 'color', fc) === 'HighlightText'
      && sheet.value(kbd, 'outline-color', fc) === 'CanvasText'
      && sheet.value(kbd, 'outline-color') === '#7aa2f7');

    /* Selected rows that carry no border: colour alone is what forced
       colours removes first, so the fill has to say it. */
    const screencast = syn('screencast-source selected');
    check('the row being shared is Highlight-filled',
      sheet.value(screencast, 'background-color', fc) === 'Highlight'
      && sheet.value(screencast, 'border-top-color', fc) === 'Highlight');
    for (const cls of ['power-row active', 'radio-row active']) {
      const row = syn(cls, 'button');
      check(`a ${cls} row is Highlight-filled under forced colours`,
        sheet.value(row, 'background-color', fc) === 'Highlight'
        && sheet.value(row, 'color', fc) === 'HighlightText');
    }
    const spots = syn('workspaces');
    const spot = syn('active', 'button');
    spots.append(spot);
    check('the workspace you are on is Highlight-filled',
      sheet.value(spot, 'background-color', fc) === 'Highlight'
      && sheet.value(spot, 'color', fc) === 'HighlightText');
    const taskPar = syn('taskbar');
    const taskBtn = syn('focused', 'button');
    taskPar.append(taskBtn);
    check('and so is the taskbar button of the window in focus',
      sheet.value(taskBtn, 'background-color', fc) === 'Highlight'
      && sheet.value(taskBtn, 'color', fc) === 'HighlightText');

    /* Hover, which is a fill in every rule above and therefore nothing at
       all once the fill is forced to Canvas. An outline says it without
       moving a box anything has measured. */
    const hoverRow = syn('launcher-row', 'button');
    check('a hovered row keeps an outline under forced colours',
      sheet.value(hoverRow, 'outline-style', { hover: true, ...fc }) === 'solid'
      && sheet.value(hoverRow, 'outline-style', { hover: true }) === '');
    const dividerEl = syn('divider');
    check('and a divider edge fills in CanvasText under the pointer',
      sheet.value(dividerEl, 'background-color', { hover: true, ...fc })
        === 'CanvasText'
      && sheet.value(dividerEl, 'background-color', { hover: true })
        === '#ffffff14');

    /* States drawn on a single colour: the tab on show leaned on a
       gradient wash, today is a Highlight fill whose text defaults to the
       surface colour, and an on switch is the stock accent everywhere. */
    const tab = syn('tab active', 'button');
    check('the tab on show does not lean on its gradient wash',
      sheet.value(tab, 'background-image', fc) === 'none'
      && sheet.value(tab, 'border-top-color', fc) === 'Highlight');
    const today = syn('calendar-day today', 'span');
    check('and today is HighlightText on Highlight',
      sheet.value(today, 'background-color', fc) === 'Highlight'
      && sheet.value(today, 'color', fc) === 'HighlightText');
    const toggle = syn('settings-toggle on', 'button');
    check('an on switch is drawn in Highlight rather than the stock accent',
      sheet.value(toggle, 'border-top-color', fc) === 'Highlight'
      && sheet.value(toggle, 'border-top-color') === '#7aa2f7');

    /* The bar, the dialogs and the desktop: no gradient against the
       palette, no shadow standing in for an edge, and no picture. */
    const bar = syn('bar', 'header');
    check('the bar loses its gradient wash and keeps its edge',
      sheet.value(bar, 'background-image', fc) === 'none'
      && sheet.value(bar, 'background-image').includes('linear-gradient')
      && sheet.value(bar, 'border-bottom-color', fc) === 'CanvasText');
    const dialog = syn('launcher-dialog');
    check('a dialog has a CanvasText edge and no shadow where one was',
      sheet.value(dialog, 'border-top-color', fc) === 'CanvasText'
      && sheet.value(dialog, 'box-shadow', fc) === 'none'
      && sheet.value(dialog, 'box-shadow') === '0 .5rem 1.5rem #0008');
    const body = syn('', 'body');
    check('the desktop itself is Canvas with nothing over it',
      sheet.value(body, 'background-color', fc) === 'Canvas'
      && sheet.value(body, 'background-image', fc) === 'none'
      && sheet.value(body, 'background').includes('gradient'));

    /* A wallpaper has to be asked for by name: with no picture named the
       cascade falls back to `none` either way and the check would pass
       against a stylesheet that never mentions forced colours. */
    {
      const hroot = new El('html');
      hroot.className = 'wallpaper';
      hroot.style['--wallpaper'] = 'url("file:///pic/w.png")';
      const wbody = new El('body');
      hroot.append(wbody);
      check('a wallpaper is not drawn under forced colours',
        sheet.value(wbody, 'background-image', fc) === 'none'
        && sheet.value(wbody, 'background-color', fc) === 'Canvas'
        && sheet.value(wbody, 'background-image').includes('url('));
    }
    /* A terminal behind the page outranks the wallpaper in the ordinary
       rules, and it keeps that win here: forced colours recolours the
       shell, it does not paint over a program. */
    {
      const hroot = new El('html');
      hroot.className = 'behind wallpaper';
      hroot.style['--wallpaper'] = 'url("file:///pic/w.png")';
      const wbody = new El('body');
      hroot.append(wbody);
      check('but a terminal behind the page still shows through',
        sheet.value(wbody, 'background-color', fc) === 'transparent'
        && sheet.value(wbody, 'background-image', fc) === 'none');
    }
    const film = syn('wallpaper-media');
    film.id = 'wallpaper-media';
    check('and a wallpaper film is taken off the desktop altogether',
      sheet.value(film, 'display', fc) === 'none'
      && sheet.value(film, 'display') === 'block');
  }

  emit({ type: 'view.removed', id: 80 });
  emit({ type: 'view.removed', id: 81 });
}

check('teardown clean', process.exitCode !== 1);
/* The shell's bar interval keeps Node's event loop alive; exit explicitly. */
process.exit(process.exitCode ?? 0);
