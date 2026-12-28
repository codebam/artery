/* SPDX-License-Identifier: MIT
 *
 * Clipboard history, launcher, notification centre, screen-share chooser and
 * picker key-navigation suites split out of tests/shell.test.js.
 *
 * Runs standalone against the real shell scripts (loaded in index.html order)
 * on the shared fake-DOM harness from tests/support/shell-harness.js:
 *
 *   node tests/shell-pickers.test.js
 *   node tests/shell-pickers.test.js data/shell
 *
 * Dropped picker sections (power-profile menu, wireless, Bluetooth, and the
 * dropped OSK/ANR surfaces) are not carried over. Exits non-zero on failure.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { createShellHarness } = require('./support/shell-harness.js');

const harness = createShellHarness();
const {
  sent, documentListeners, screencastEl, emit, check,
} = harness;

const EXPORTS = ';globalThis.__shell = { views, outputs,'
  + ' get trayMenuEl() { return trayMenuEl; },'
  + ' get clipboardEl() { return clipboardEl; },'
  + ' get launcherEl() { return launcherEl; },'
  + ' get notificationCentreEl() { return notificationCentreEl; },'
  + ' notificationAgeForTest: notificationAge,'
  + ' overlaysForTest: typeof overlays !== "undefined" ? overlays : undefined,'
  + ' sanitizeInboundForTest: typeof sanitizeInbound !== "undefined" ? sanitizeInbound : undefined };';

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

/* The clipboard history picker. The compositor brokers every selection on the
 * session and keeps the last few; this file draws them and sends back which
 * one was chosen. Nothing here reads a selection or knows what a mime type is,
 * which is the point — the history outlives the application that copied it,
 * and that is only possible in the compositor. */
{
  const picker = () => globalThis.__shell.clipboardEl;
  /* The docking box `picker()` names to the compositor is only ever the
     output-sized frame the dialog is centred in — see renderClipboard's own
     comment for why. Everything actually drawn is one level in, inside the
     `.clipboard-dialog` that box holds. */
  const dialog = () => picker().children[0];
  const list = () => dialog()?.querySelector('.clipboard-list');
  const rows = () => (list()?.children ?? [])
    .filter((el) => el._classes.has('clipboard-row'));
  const click = (el, event = {}) => (el.listeners.click ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, ...event }));
  const fire = (type) => (documentListeners[type] ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));

  emit({ type: 'clipboard.history', entries: [
    { id: 3, text: 'the newest thing' },
    { id: 2, text: 'a\nmultiline\nentry' },
    { id: 1, text: 'the oldest thing' },
  ] });
  /* Kept, but nothing drawn: the message arrives on every copy, and drawing
     a picker nobody opened would be a composited frame of the whole desktop
     per copy. */
  check('the history is kept but not drawn until it is asked for',
    picker().children.length === 0);

  let before = sent.length;
  emit({ type: 'shell.command', command: 'clipboard', args: [] });
  check('the binding opens the picker', picker().hidden === false);
  check('and it asks the compositor what is in the clipboard now',
    sent.slice(before).some((m) => m.type === 'clipboard.query'));
  check('every entry is a row, newest first', rows().length === 3 &&
    rows()[0].children[0].textContent === 'the newest thing');
  /* What is pasted is what was copied; what is drawn is one line, or a row
     could be as tall as the screen. */
  check('a multi-line entry is drawn on one line',
    rows()[1].children[0].textContent === 'a multiline entry');

  before = sent.length;
  click(rows()[2]);
  check('choosing a row asks the compositor to put it back on the clipboard',
    sent.slice(before).some((m) => m.type === 'clipboard.paste' && m.id === 1));
  check('and the picker goes', picker().hidden === true);
  check('so nothing of it is drawn over the windows any more',
    !(sent.slice(before).filter((m) => m.type === 'shell.overlay').at(-1)
      ?.rects ?? []).some((r) => r.name === 'clipboard'));

  emit({ type: 'shell.command', command: 'clipboard', args: [] });
  before = sent.length;
  click(rows()[0], { target: rows()[0].children[1] });
  check('the cross on a row forgets that entry rather than pasting it',
    sent.slice(before).some((m) => m.type === 'clipboard.forget' && m.id === 3) &&
    !sent.slice(before).some((m) => m.type === 'clipboard.paste'));
  check('and forgetting one leaves the picker open', picker().hidden === false);

  before = sent.length;
  const forgetAll = dialog().querySelector('.clipboard-clear');
  click(forgetAll);
  check('and forgetting everything names no entry at all',
    sent.slice(before).some((m) => m.type === 'clipboard.forget' &&
      m.id === undefined));

  emit({ type: 'clipboard.history', entries: [] });
  check('an emptied history redraws the open picker',
    rows().length === 0);

  before = sent.length;
  fire('click');
  check('a click that missed takes the picker down', picker().hidden === true);
  emit({ type: 'shell.command', command: 'clipboard', args: [] });
  emit({ type: 'shell.command', command: 'clipboard', args: [] });
  check('and the binding closes it again when it is already open',
    picker().hidden === true);
}

/* Filtering the history. Sixty-four entries is not a list anybody reads down;
 * it is a list somebody remembers a word of, and the field is where they say
 * the word. What is checked here is that the rows are narrowed by it, that the
 * keyboard steers the narrowed list rather than the whole one, and that the
 * two keys which already meant something in this picker — Delete and Escape —
 * still mean it with a filter typed. */
{
  const picker = () => globalThis.__shell.clipboardEl;
  const dialog = () => picker().children[0];
  const field = () => dialog()?.querySelector('.clipboard-input');
  const list = () => dialog()?.querySelector('.clipboard-list');
  const rows = () => (list()?.children ?? [])
    .filter((el) => el._classes.has('clipboard-row'));
  const texts = () => rows().map((row) => row.children[0].textContent);
  const here = () => rows().findIndex((row) => row._classes.has('kbd-here'));
  const key = (el, k) => (el.listeners.keydown ?? [])
    .forEach((fn) => fn({ key: k, preventDefault() {}, stopPropagation() {} }));
  /* Typing, as the engine delivers it: the field's value changes and an
     `input` event follows. Nothing here synthesises keydowns for characters —
     a real field turns those into text itself, and a test that typed one
     character and one keydown would be testing its own stub. */
  const type = (value) => {
    field().value = value;
    (field().listeners.input ?? []).forEach((fn) => fn());
  };
  const overlayRects = () => sent.filter((m) => m.type === 'shell.overlay')
    .at(-1)?.rects ?? [];

  const history = [
    { id: 5, text: 'git push --force-with-lease' },
    { id: 4, text: 'SELECT * FROM notes' },
    { id: 3, text: 'git status' },
    { id: 2, text: 'a\nmulti\nline entry' },
    { id: 1, text: 'the oldest thing' },
  ];

  emit({ type: 'clipboard.history', entries: history });
  emit({ type: 'shell.command', command: 'clipboard', args: [] });

  check('the picker has a filter field, with the caret in it',
    field() !== null && field()._focused === true && field().value === '');
  check('and nothing is narrowed before anything is typed', rows().length === 5);

  let before = sent.length;
  type('GIT');
  check('typing narrows the list to the entries containing it, ignoring case',
    texts().length === 2 &&
    texts()[0] === 'git push --force-with-lease' &&
    texts()[1] === 'git status');
  check('and filtering costs no round trip — the history is already here',
    !sent.slice(before).some((m) => m.type === 'clipboard.query'));
  check('the highlight goes back to the top of the narrowed list', here() === 0);

  key(dialog(), 'ArrowDown');
  check('the arrows step over the narrowed list alone', here() === 1);
  key(dialog(), 'ArrowDown');
  /* The stop after the last matching row is the footer's own button — what is
     not a match is not a stop, and the footer is not an entry. */
  check('and the footer is the stop after its last row', here() === -1);
  key(dialog(), 'ArrowDown');
  check('stepping past it wraps to the first matching row', here() === 0);
  key(dialog(), 'ArrowDown');
  before = sent.length;
  key(dialog(), 'Enter');
  check('Enter pastes the highlighted entry of the narrowed list',
    sent.slice(before).some((m) => m.type === 'clipboard.paste' && m.id === 3));
  check('and the picker goes', picker().hidden === true);

  emit({ type: 'shell.command', command: 'clipboard', args: [] });
  check('reopening starts from the whole history again',
    field().value === '' && rows().length === 5 && here() === 0);

  type('from');
  check('a filter matches the middle of an entry too',
    texts().length === 1 && texts()[0] === 'SELECT * FROM notes');
  before = sent.length;
  key(dialog(), 'Delete');
  check('Delete while editing a non-empty filter edits the filter rather than forgetting',
    !sent.slice(before).some((m) => m.type === 'clipboard.forget'));
  check('and pastes nothing', !sent.slice(before)
    .some((m) => m.type === 'clipboard.paste'));
  before = sent.length;
  (dialog()?.listeners.keydown ?? []).forEach((fn) => fn({
    key: 'Delete', target: rows()[0], preventDefault() {}, stopPropagation() {},
  }));
  check('Delete explicitly targeting a row still forgets the highlighted entry',
    sent.slice(before).some((m) => m.type === 'clipboard.forget' && m.id === 4));

  /* Backspace in a text field is a character of what is being typed. The
     shared binding cannot tell the two apart — it treats Delete and Backspace
     alike — so this is the case that would quietly forget an entry instead. */
  before = sent.length;
  key(dialog(), 'Backspace');
  check('Backspace is a character of the filter, not a row being forgotten',
    !sent.slice(before).some((m) => m.type === 'clipboard.forget'));

  /* A copy that lands while a filter is typed: the list is redrawn under the
     filter, and the field keeps the word in it. */
  before = sent.length;
  emit({ type: 'clipboard.history', entries: [
    { id: 6, text: 'git commit -m wip' }, ...history,
  ] });
  check('a copy arriving under a filter is narrowed by it too',
    field().value === 'from' && texts().length === 1);

  type('git');
  check('and the filter keeps working across the redraw',
    field().value === 'git' && texts().length === 3 &&
    texts()[0] === 'git commit -m wip');

  /* Matched against the line the row draws, not the raw entry: an entry copied
     as three lines is found by the sentence it reads as. */
  type('a multi line');
  check('a multi-line entry is found by the text the row draws',
    texts().length === 1 && texts()[0] === 'a multi line entry');

  /* A space belongs to the filter. keys.js reads Space as activation for every
     surface it steers — right for a list of buttons, wrong for a field whose
     filter is full of phrases somebody has typed two words of — so the field
     stops that one press before the dialog's handler sees it, and nothing
     else, or the arrows and Enter would stop working. */
  const fieldKey = (k) => {
    const e = { key: k, stopped: false, preventDefault() {},
      stopPropagation() { e.stopped = true; } };
    (field().listeners.keydown ?? []).forEach((fn) => fn(e));
    return e;
  };
  check('a space in the filter is typed rather than activating the row',
    fieldKey(' ').stopped === true);
  check('and the keys that do steer are still let through',
    fieldKey('Enter').stopped === false &&
    fieldKey('ArrowDown').stopped === false);

  type('oldest');
  check('a filter narrower still leaves the one entry',
    texts().length === 1 && texts()[0] === 'the oldest thing');
  before = sent.length;
  key(dialog(), 'Escape');
  check('Escape sets a typed filter aside rather than closing the picker',
    picker().hidden === false && field().value === '' && rows().length === 6);
  check('and pastes and forgets nothing on the way',
    !sent.slice(before).some((m) => m.type === 'clipboard.paste' ||
      m.type === 'clipboard.forget'));

  before = sent.length;
  key(dialog(), 'Escape');
  check('a second Escape, with nothing typed, is the picker going',
    picker().hidden === true && !sent.slice(before)
      .some((m) => m.type === 'clipboard.paste'));

  /* Nothing matches. The footer's own button forgets the whole history, and it
     is the only stop a filter that matches nothing leaves — so Enter there must
     not be the keystroke that erases what the picker was opened to find. */
  emit({ type: 'shell.command', command: 'clipboard', args: [] });
  type('nothing like this');
  check('a filter that matches nothing says so, rather than claiming the history is empty',
    rows().length === 0 &&
    list().children[0].textContent === 'Nothing matches “nothing like this”.');
  before = sent.length;
  key(dialog(), 'Enter');
  check('and Enter on the one stop left does not erase the history',
    !sent.slice(before).some((m) => m.type === 'clipboard.forget') &&
    !sent.slice(before).some((m) => m.type === 'clipboard.paste') &&
    picker().hidden === false);

  /* The rectangle the compositor crops the page to follows the list, and the
     list now gets shorter without the dialog being rebuilt. A rectangle left
     at the height of the unfiltered list is a band of the shell's own
     background drawn over the window below the picker. */
  dialog().__rect = { left: 100, top: 200, width: 512, height: 400 };
  type('git');
  check('the dialog is reported where it is drawn',
    overlayRects().some((r) => r.width === 512 && r.height === 400));
  dialog().__rect = { left: 100, top: 200, width: 512, height: 180 };
  before = sent.length;
  type('git commit');
  check('and reported again when a filter makes the list shorter',
    sent.slice(before).some((m) => m.type === 'shell.overlay' &&
      (m.rects ?? []).some((r) => r.width === 512 && r.height === 180)));
  check('so the taller rectangle is not still drawn over the window',
    !overlayRects().some((r) => r.height === 400));

  emit({ type: 'shell.command', command: 'clipboard', args: [] });
}

/* The launcher. The compositor scans the .desktop directories — the page
 * cannot read XDG_DATA_DIRS — and sends back the rows to draw; this file
 * draws them, sends the filter on every keystroke, and sends back the id of
 * the row that was chosen. What is checked here is that the page asks for the
 * keyboard when it opens, draws the list it is given, and gives the keyboard
 * back when it goes away. */
{
  const picker = () => globalThis.__shell.launcherEl;
  const dialog = () => picker().children[0];
  const input = () => dialog()?.children[0];
  const list = () => dialog()?.children[1];
  const rows = () => (list()?.children ?? [])
    .filter((el) => el._classes.has('launcher-row'));
  const click = (el, event = {}) => (el.listeners.click ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, ...event }));
  const fire = (type) => (documentListeners[type] ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
  const key = (el, k) => (el.listeners.keydown ?? [])
    .forEach((fn) => fn({ key: k, preventDefault() {}, stopPropagation() {} }));
  const apps = [
    { id: 0, name: 'Firefox', icon: 'data:image/png;base64,x', detail: 'web, browser' },
    { id: 1, name: 'Terminal' },
    { id: 2, name: 'htop', detail: 'console' },
  ];

  /* The window that has the keyboard before the picker takes it. */
  emit({ type: 'view.added', id: 7, title: 'Work', app_id: 'work',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'view.focused', id: 7 });

  emit({ type: 'launcher.list', apps, generation: 1 });
  /* Kept, but nothing drawn: the message arrives on every keystroke, and
     drawing a picker nobody opened would be a composited frame of the whole
     desktop per keystroke. */
  check('the list is kept but not drawn until it is asked for',
    picker().children.length === 0);

  let before = sent.length;
  emit({ type: 'shell.command', command: 'launcher', args: [] });
  check('the binding opens the picker', picker().hidden === false);
  check('and it asks the compositor for the list',
    sent.slice(before).some((m) => m.type === 'launcher.query' &&
      m.filter === undefined));
  check('and it takes the keyboard, remembering who had it',
    sent.slice(before).some((m) => m.type === 'shell.focus'));

  before = sent.length;
  emit({ type: 'launcher.list', apps, generation: 2 });
  check('every application is a row, in the order the compositor sent it',
    rows().length === 3 &&
    rows()[0].children[1].children[0].textContent === 'Firefox');
  check('a row with no icon draws a letter',
    rows()[1].children[0].textContent === 'T');
  check('a row with no detail is one line',
    rows()[1].children[1].children.length === 1);

  /* Typing in the field is a filter for the compositor, not for the page:
     the list it holds may already be stale, and only the scan knows. */
  const field = input();
  field.value = 'fi';
  before = sent.length;
  (field.listeners.input ?? []).forEach((fn) => fn());
  check('a keystroke sends the filter to the compositor',
    sent.slice(before).some((m) => m.type === 'launcher.query' &&
      m.filter === 'fi'));

  before = sent.length;
  key(field, 'ArrowDown');
  check('the highlight steps without a round trip',
    rows()[1]._classes.has('kbd-here'));
  /* Said as well as painted. A class is not in the accessibility tree, so a
     reader following the field's own list has nothing to follow unless the
     row is marked. */
  check('and the row the keyboard is on says so to a reader',
    rows()[1].getAttribute('aria-selected') === 'true' &&
    rows()[0].getAttribute('aria-selected') === 'false');
  key(field, 'ArrowDown');
  key(field, 'ArrowDown');
  check('and it wraps at the end', rows()[0]._classes.has('kbd-here'));
  key(field, 'End');
  check('End goes to the last row', rows()[2]._classes.has('kbd-here'));
  key(field, 'Home');
  check('and Home back to the first', rows()[0]._classes.has('kbd-here'));

  before = sent.length;
  key(field, 'Enter');
  check('launching asks the compositor to start the highlighted row',
    sent.slice(before).some((m) => m.type === 'launcher.launch' && m.id === 0));
  check('with the generation of the list the row was drawn from',
    sent.slice(before).some((m) => m.type === 'launcher.launch' &&
      m.id === 0 && m.generation === 2));
  check('and the picker goes', picker().hidden === true);
  check('giving the keyboard back to the window that had it',
    sent.slice(before).some((m) => m.type === 'view.focus' && m.id === 7));
  check('so nothing of it is drawn over the windows any more',
    !(sent.slice(before).filter((m) => m.type === 'shell.overlay').at(-1)
      ?.rects ?? []).some((r) => r.name === 'launcher'));

  before = sent.length;
  emit({ type: 'shell.command', command: 'launcher', args: [] });
  check('reopening re-shows the last list rather than a blank',
    rows().length === 3);
  check('but the filter typed last time is gone from the field',
    input().value === '');
  check('and the query asks for the unfiltered list',
    sent.slice(before).some((m) => m.type === 'launcher.query' &&
      m.filter === undefined));
  before = sent.length;
  click(rows()[2]);
  check('a click on a row launches that row, whichever is highlighted',
    sent.slice(before).some((m) => m.type === 'launcher.launch' && m.id === 2 &&
      m.generation === 2));
  check('and the picker goes', picker().hidden === true);

  emit({ type: 'shell.command', command: 'launcher', args: [] });
  before = sent.length;
  key(input(), 'Escape');
  check('Escape takes the picker down without launching',
    picker().hidden === true &&
    !sent.slice(before).some((m) => m.type === 'launcher.launch'));

  emit({ type: 'shell.command', command: 'launcher', args: [] });
  before = sent.length;
  fire('click');
  check('a click that missed takes the picker down', picker().hidden === true);
  emit({ type: 'shell.command', command: 'launcher', args: [] });
  emit({ type: 'shell.command', command: 'launcher', args: [] });
  check('and the binding closes it again when it is already open',
    picker().hidden === true);

  /* The rectangle the compositor draws the page cropped to, in front of the
     windows. The dialog is the same element on every answer — only the list
     inside it is rebuilt — so its height changes with nothing new to measure,
     and a rectangle left at the height the picker opened with is drawn over
     the window below as a band of the page's own wallpaper. That band under
     the last row is what a filter that shortened the list used to leave. */
  emit({ type: 'shell.command', command: 'launcher', args: [] });
  dialog().__rect = { left: 40, top: 60, width: 512, height: 340 };
  emit({ type: 'launcher.list', apps, generation: 2 });
  const overlayRects = () => sent.filter((m) => m.type === 'shell.overlay')
    .at(-1)?.rects ?? [];
  check('the dialog is reported where it is drawn',
    overlayRects().some((r) => r.x === 40 && r.y === 60 && r.width === 512
      && r.height === 340));

  before = sent.length;
  dialog().__rect = { left: 40, top: 60, width: 512, height: 120 };
  emit({ type: 'launcher.list', apps: [apps[0]], generation: 2 });
  check('and reported again when a shorter list makes it shorter',
    sent.slice(before).some((m) => m.type === 'shell.overlay' &&
      (m.rects ?? []).some((r) => r.width === 512 && r.height === 120)));
  check('so the taller rectangle is not still drawn over the window',
    !overlayRects().some((r) => r.height === 340));

  emit({ type: 'shell.command', command: 'launcher', args: [] });

  /* The window the test focused goes away with the test: a view left in the
     tree is a window the next section's counts do not expect. */
  emit({ type: 'view.removed', id: 7 });
}

/* The launcher's filter, racing its own answers. A query is sent on every
 * keystroke and not waited for, so an answer can arrive after the one that
 * replaced it — the compositor drops the superseded ones it can see, but the
 * shell cannot tell which answer a late one is for, only that its
 * generation has been moved past. What is checked here is that a late
 * answer never overwrites the newer list, that the highlight stays on the
 * row it was on when the list redraws under it, and that an empty result
 * for the empty filter really empties the list. */
{
  const picker = () => globalThis.__shell.launcherEl;
  const dialog = () => picker().children[0];
  const input = () => dialog()?.children[0];
  const list = () => dialog()?.children[1];
  const rows = () => (list()?.children ?? [])
    .filter((el) => el._classes.has('launcher-row'));
  const names = () => rows().map(
    (r) => r.children[1]?.children[0]?.textContent);
  const key = (el, k) => (el.listeners.keydown ?? [])
    .forEach((fn) => fn({ key: k, preventDefault() {}, stopPropagation() {} }));
  const type = (el, value) => {
    el.value = value;
    (el.listeners.input ?? []).forEach((fn) => fn());
  };

  emit({ type: 'shell.command', command: 'launcher', args: [] });
  /* Generation 10 answers the open, so anything older is stale by the
     shell's own accounting from here on. */
  emit({ type: 'launcher.list', generation: 10, apps: [
    { id: 0, name: 'Alpha' },
    { id: 1, name: 'Beta' },
    { id: 2, name: 'Gamma' },
  ] });
  check('three rows arrive for the fresh generation',
    names().join(',') === 'Alpha,Beta,Gamma');

  /* Out of order: the newer answer (11) lands first, then the older query's
     (9) is delivered late. The list on screen is the newer one — that is
     what the highlight would start, and what a launch would name. */
  emit({ type: 'launcher.list', generation: 11, apps: [
    { id: 0, name: 'Newer' },
  ] });
  check('the newer answer replaces the list',
    names().join(',') === 'Newer');
  emit({ type: 'launcher.list', generation: 9, apps: [
    { id: 0, name: 'StaleQuery' },
    { id: 1, name: 'StaleQueryTwo' },
  ] });
  check('an older generation arriving later does not overwrite the newer list',
    names().join(',') === 'Newer');
  let before = sent.length;
  key(input(), 'Enter');
  check('a launch after the stale answer still names the newer list',
    sent.slice(before).some((m) => m.type === 'launcher.launch' &&
      m.generation === 11));
  check('and the picker goes', picker().hidden === true);

  /* The same, with the picker closed: the stale answer must not be kept
     either, or the next open would draw what the newer query superseded
     before the query it sends on open answers. */
  emit({ type: 'launcher.list', generation: 12, apps: [
    { id: 0, name: 'Kept' },
  ] });
  emit({ type: 'launcher.list', generation: 11, apps: [
    { id: 0, name: 'Dropped' },
  ] });
  emit({ type: 'shell.command', command: 'launcher', args: [] });
  check('a stale answer kept while closed is not drawn on the next open',
    names().join(',') === 'Kept');

  /* The highlight follows its row, not its index: Alpha drops one place
     when Beta is filtered out, and the keyboard stays on Alpha, so Enter
     starts the row the user is looking at rather than whatever slid into
     the index. */
  emit({ type: 'launcher.list', generation: 13, apps: [
    { id: 0, name: 'Beta' },
    { id: 1, name: 'Alpha' },
    { id: 2, name: 'Gamma' },
  ] });
  key(input(), 'ArrowDown');
  check('the highlight starts on Alpha, at its new place',
    rows()[1]._classes.has('kbd-here'));
  emit({ type: 'launcher.list', generation: 14, apps: [
    { id: 0, name: 'Alpha' },
    { id: 1, name: 'Gamma' },
  ] });
  check('a row that survives a redraw keeps the highlight with it',
    rows()[0]._classes.has('kbd-here') &&
    rows()[0].children[1].children[0].textContent === 'Alpha');

  /* A genuinely empty result for a genuinely empty filter clears the
     list, and a launch names nothing rather than a row already gone. */
  type(input(), '');
  emit({ type: 'launcher.list', generation: 15, apps: [] });
  check('an empty filter with an empty answer clears the list',
    rows().length === 0 &&
      (list()?.children ?? []).some(
        (el) => el._classes.has('launcher-empty')));
  before = sent.length;
  key(input(), 'Enter');
  check('Enter on a cleared list launches nothing',
    !sent.slice(before).some((m) => m.type === 'launcher.launch'));

  key(input(), 'Escape');
}

/* The notification centre. A popup is a moment; this is the record of it, kept
 * by the compositor because the shell is a page that restarts and reloads.
 * What is checked here is that the page draws the list it is given, sends the
 * two verbs back, and does not throw away what it cannot act on. */
{
  const centre = () => globalThis.__shell.notificationCentreEl;
  const dialog = () => centre().children[0];
  const rows = () => (dialog()?.children[0]?.children ?? [])
    .filter((el) => el._classes.has('notification-centre-row'));
  const click = (el, event = {}) => (el.listeners.click ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, ...event }));
  const fire = (type) => (documentListeners[type] ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
  const now = Math.floor(Date.now() / 1000);

  emit({ type: 'notification.history', entries: [
    { id: 3, app_name: 'chat', summary: 'newest', body: 'a message',
      urgency: 1, timeout: -1, actions: [], at: now - 30 },
    { id: 2, app_name: 'mail', summary: 'middle', body: 'another',
      urgency: 1, timeout: -1,
      actions: [{ key: 'default', label: 'Open' }, { key: 'read', label: 'Mark read' }],
      at: now - 7200 },
    { id: 1, app_name: 'backup', summary: 'oldest', body: '', urgency: 0,
      timeout: -1, actions: [], at: 0 },
  ] });
  check('the history is kept but not drawn until the centre is asked for',
    centre().children.length === 0);

  let before = sent.length;
  emit({ type: 'shell.command', command: 'notifications', args: [] });
  check('the binding opens the centre', centre().hidden === false);
  check('and it asks the compositor for the history now',
    sent.slice(before).some((m) => m.type === 'notification.list'));
  check('every notification is a row, newest first', rows().length === 3 &&
    rows()[0].children[1].textContent === 'newest');

  /* The body is drawn in full rather than on one line: a centre that shows
     the first line answers "was there something?" and not "what was it?". */
  check('the body is drawn under the summary',
    rows()[0].children[2].textContent === 'a message');

  before = sent.length;
  click(rows()[0].children[0].children[2]);
  check('the cross on a row forgets that notification',
    sent.slice(before).some((m) => m.type === 'notification.forget' && m.id === 3));
  check('and forgetting one leaves the centre open', centre().hidden === false);

  before = sent.length;
  const buttons = rows()[1].children[3];
  click(buttons.children[0]);
  check('an action button sends the same message the popup sends',
    sent.slice(before).some((m) => m.type === 'notification.action' &&
      m.id === 2 && m.action === 'read'));

  before = sent.length;
  click(rows()[1]);
  check('and clicking a row with a default action invokes it',
    sent.slice(before).some((m) => m.type === 'notification.action' &&
      m.id === 2 && m.action === 'default'));

  before = sent.length;
  click(rows()[2]);
  check('while a row with no default action does nothing at all',
    !sent.slice(before).some((m) => m.type === 'notification.action'));

  before = sent.length;
  const footer = dialog().children[1];
  click(footer.children[0]);
  check('clearing names no notification at all',
    sent.slice(before).some((m) => m.type === 'notification.forget' &&
      m.id === undefined));

  emit({ type: 'notification.history', entries: [] });
  check('an emptied history redraws the open centre', rows().length === 0);

  before = sent.length;
  fire('click');
  check('a click that missed takes the centre down', centre().hidden === true);
  check('so nothing of it is drawn over the windows any more',
    !(sent.slice(before).filter((m) => m.type === 'shell.overlay').at(-1)
      ?.rects ?? []).some((r) => r.name === 'notifications-centre'));

  emit({ type: 'shell.command', command: 'notifications', args: [] });
  emit({ type: 'shell.command', command: 'notifications', args: [] });
  check('and the binding closes it again when it is already open',
    centre().hidden === true);

  /* The ages. Seconds are not drawn — eleven seconds ago and forty are the
     same thing to somebody reading a list — and an unstamped notification
     draws as nothing rather than as 1970. */
  const age = globalThis.__shell.notificationAgeForTest;
  const stamp = 1_700_000_000;
  check('a notification from seconds ago is "just now"',
    age(stamp, stamp * 1000 + 30_000) === 'just now');
  check('minutes are minutes', age(stamp, stamp * 1000 + 5 * 60_000) === '5m ago');
  check('hours are hours', age(stamp, stamp * 1000 + 3 * 3600_000) === '3h ago');
  check('and anything older than a day is a date rather than arithmetic',
    !/ago$/.test(age(stamp, stamp * 1000 + 48 * 3600_000)));
  check('an unstamped notification says nothing about when it arrived',
    age(0) === '');
}

/* A visible entry in the bar opens and closes the centre, and popup clicks
 * through the real shell harness send exactly one action or dismissal with
 * the right id, never both and never past the popup to the document. */
{
  const sh = globalThis.__shell;
  const centre = () => sh.notificationCentreEl;
  const entry = () => sh.outputs.get('DP-1').barEl.querySelector('.notifications-entry');
  const strip = () => sh.outputs.get('DP-1').notificationsEl;
  const clickStopped = (el, type) => {
    const tracked = { stopped: false };
    el.dispatch(type, { stopPropagation() { tracked.stopped = true; } });
    return tracked.stopped;
  };

  emit({ type: 'notification.history', entries: [] });
  check('the bar carries a visible notification centre entry',
    !!entry() && entry().textContent === '󰂚');
  let before = sent.length;
  check('clicking the entry opens the centre and stops the click escaping',
    clickStopped(entry(), 'click') && centre().hidden === false);
  check('and it asks for the history on open',
    sent.slice(before).some((m) => m.type === 'notification.list'));
  check('clicking the entry again closes it',
    clickStopped(entry(), 'click') && centre().hidden === true);

  /* Named action on a popup: one action message, no dismiss/expire, and the
     press and click are kept off the document. */
  before = sent.length;
  emit({ type: 'notification.add', id: 700, app_name: 'mail',
    summary: 'with actions', body: 'body', urgency: 1, timeout: 0,
    actions: [{ key: 'default', label: 'Open' }, { key: 'reply', label: 'Reply' }] });
  let card = strip().children[0];
  const reply = card.querySelector('.notification-actions').children[0];
  check('popup named action press stops propagation',
    clickStopped(reply, 'mousedown'));
  let popupSent = sent.slice(before).filter((m) => String(m.type).startsWith('notification.'));
  check('named action sends exactly one action with the right id and key',
    popupSent.length === 1 && popupSent[0].type === 'notification.action'
    && popupSent[0].id === 700 && popupSent[0].action === 'reply');
  check('the popup leaves after its action', strip().children.length === 0);
  reply.dispatch('click', { stopPropagation() {} });
  popupSent = sent.slice(before).filter((m) => String(m.type).startsWith('notification.'));
  check('the following click does not send a second action', popupSent.length === 1);

  before = sent.length;
  emit({ type: 'notification.add', id: 701, app_name: 'mail',
    summary: 'default action', body: 'body', urgency: 1, timeout: 0,
    actions: [{ key: 'default', label: 'Open' }] });
  card = strip().children[0];
  check('clicking a popup card stops propagation', clickStopped(card, 'mousedown'));
  popupSent = sent.slice(before).filter((m) => String(m.type).startsWith('notification.'));
  check('clicking a card with a default invokes it exactly once',
    popupSent.length === 1 && popupSent[0].type === 'notification.action'
    && popupSent[0].id === 701 && popupSent[0].action === 'default');

  before = sent.length;
  emit({ type: 'notification.add', id: 702, app_name: 'mail',
    summary: 'no action', body: 'body', urgency: 1, timeout: 0, actions: [] });
  card = strip().children[0];
  check('clicking a popup card with no action stops propagation',
    clickStopped(card, 'mousedown'));
  popupSent = sent.slice(before).filter((m) => String(m.type).startsWith('notification.'));
  check('a popup with no action falls back to one dismissal',
    popupSent.length === 1 && popupSent[0].type === 'notification.dismiss'
    && popupSent[0].id === 702);
  check('and it leaves the screen', strip().children.length === 0);
}

/* The three competing overlay pickers exclude each other. Clipboard, launcher
 * and notification centre dock to the same output and take the same keyboard:
 * opening one takes the other two down — hidden, emptied, with their overlay
 * rectangles cleared — rather than stranding the older one behind the newer,
 * where neither its chord nor Escape could reach it. */
{
  const clipboard = () => globalThis.__shell.clipboardEl;
  const launcher = () => globalThis.__shell.launcherEl;
  const centre = () => globalThis.__shell.notificationCentreEl;
  const command = (name) => emit({ type: 'shell.command', command: name, args: [] });
  const overlayNames = () => [...globalThis.__shell.overlaysForTest.keys()];
  const closeAll = () => {
    if (!clipboard().hidden) command('clipboard');
    if (!launcher().hidden) command('launcher');
    if (!centre().hidden) command('notifications');
  };

  closeAll();
  check('the competing pickers all start closed',
    clipboard().hidden && launcher().hidden && centre().hidden);

  /* Launcher over an open clipboard. */
  command('clipboard');
  check('the clipboard picker opens on its own', clipboard().hidden === false);
  command('launcher');
  check('opening the launcher takes the clipboard picker down',
    launcher().hidden === false && clipboard().hidden === true
    && clipboard().children.length === 0);
  check('and clears its overlay rectangle rather than stranding it',
    !overlayNames().includes('clipboard') && overlayNames().includes('launcher'));

  /* Notification centre over an open launcher. */
  command('notifications');
  check('opening the notification centre takes the launcher down',
    centre().hidden === false && launcher().hidden === true
    && launcher().children.length === 0);
  check('and its rectangle gives way to the centre',
    !overlayNames().includes('launcher')
    && overlayNames().includes('notifications-centre'));

  /* Clipboard over an open notification centre. */
  command('clipboard');
  check('opening the clipboard picker takes the notification centre down',
    clipboard().hidden === false && centre().hidden === true
    && centre().children.length === 0);
  check('and the centre rectangle is gone with it',
    !overlayNames().includes('notifications-centre')
    && overlayNames().includes('clipboard'));

  /* The reverse pairs, so no direction is left to a chance load order. */
  command('launcher');
  check('the launcher also closes the clipboard picker in the other order',
    launcher().hidden === false && clipboard().hidden === true);
  command('notifications');
  check('the centre closes the launcher and the clipboard in either order',
    centre().hidden === false && launcher().hidden === true
    && clipboard().hidden === true);
  command('clipboard');
  check('and the clipboard closes the centre again',
    clipboard().hidden === false && centre().hidden === true
    && launcher().hidden === true);
  command('launcher');
  check('the launcher closes the clipboard and the centre together',
    launcher().hidden === false && clipboard().hidden === true
    && centre().hidden === true);
  check('with only the newest picker rectangle reported',
    overlayNames().includes('launcher')
    && !overlayNames().includes('clipboard')
    && !overlayNames().includes('notifications-centre'));

  closeAll();
  check('and closing the last leaves all three down with no rectangles',
    clipboard().hidden && launcher().hidden && centre().hidden);
}


{
  const sh = globalThis.__shell;
  /* 8. A notification is validated at ingestion. `urgency` past critical
     *    styled nothing (the stylesheet has urgency-0/1/2 only) and was read
     *    as critical-never-expires, and a non-array `actions` threw in the
     *    popup's `(actions ?? []).filter(...)`, losing the popup whole — the
     *    message was still delivered, the throw contained, and nothing was
     *    drawn. Both are snapped here instead: urgency into 0..2 (anything
     *    not that number reads as normal), a bad `actions` member as no
     *    actions, and each action row rebuilt with a string key and label or
     *    dropped. History entries carry the same shape and are cleaned the
     *    same way, or the centre took the throw instead. */
  {
    const sanitize = sh.sanitizeInboundForTest;
    const base = { type: 'notification.add', id: 77, app_name: 'test',
      summary: 's', body: '', urgency: 1, timeout: -1, actions: [] };
    check('notification.add urgency is clamped into 0..2',
      sanitize({ ...base, urgency: 255 })?.urgency === 2
      && sanitize({ ...base, urgency: 3 })?.urgency === 2
      && sanitize({ ...base, urgency: -1 })?.urgency === 0
      && sanitize({ ...base, urgency: 0 })?.urgency === 0
      && sanitize({ ...base, urgency: 2 })?.urgency === 2);
    check('notification.add urgency that is not a number reads as normal',
      sanitize({ ...base, urgency: 'high' })?.urgency === 1
      && sanitize({ ...base, urgency: NaN })?.urgency === 1
      && sanitize({ ...base, urgency: undefined })?.urgency === 1
      && sanitize({ ...base, urgency: null })?.urgency === 1);
    check('notification.add with a non-array actions reads as no actions, not a refusal',
      (() => {
        const clean = sanitize({ ...base, actions: 'junk' });
        return clean && Array.isArray(clean.actions)
          && clean.actions.length === 0 && clean.id === 77;
      })()
      && sanitize({ ...base, actions: 42 })?.actions.length === 0
      && sanitize({ ...base, actions: { key: 'x' } })?.actions.length === 0
      && sanitize({ ...base, actions: null })?.actions.length === 0
      && sanitize({ ...base, actions: undefined })?.actions.length === 0);
    check('notification.add action rows are kept only with a string key, label typed',
      (() => {
        const clean = sanitize({ ...base, actions: [
          { key: 'default', label: 'Open' }, { key: 'reply', label: 'Reply' },
          null, 'str', 42, { label: 'no key' }, { key: 7, label: 'numeric' },
          { key: 'nolabel' }, { key: 'badlabel', label: 42 },
        ] });
        return clean && clean.actions.length === 4
          && clean.actions.map((a) => a.key).join(',') ===
            'default,reply,nolabel,badlabel'
          && clean.actions[2].label === '' && clean.actions[3].label === '';
      })());
    check('notification.history entries are cleaned the same way',
      (() => {
        const clean = sanitize({ type: 'notification.history', entries: [
          { id: 1, app_name: 'a', summary: 's', body: '', urgency: 9,
            timeout: -1, actions: 'junk', at: 1 },
          null, 'str',
          { id: 2, app_name: 'b', summary: 't', body: '', urgency: 0,
            timeout: -1, actions: [{ key: 'open', label: 'Open' }, null], at: 2 },
        ] });
        return clean && clean.entries.length === 2
          && clean.entries[0].urgency === 2 && clean.entries[0].actions.length === 0
          && clean.entries[1].urgency === 0
          && clean.entries[1].actions.length === 1
          && clean.entries[1].actions[0].key === 'open';
      })());
    check('notification.history with a non-array entries is refused whole',
      sanitize({ type: 'notification.history', entries: 42 }) === null
      && sanitize({ type: 'notification.history', entries: 'junk' }) === null);

    /* The live path: the popup that used to throw is drawn, styled with the
       clamped urgency, and its one good action still works. */
    const quiet = (fn) => {
      const errors = []; const warnings = [];
      const realError = console.error; const realWarn = console.warn;
      console.error = (...a) => errors.push(a.join(' '));
      console.warn = (...a) => warnings.push(a.join(' '));
      try { fn(); } finally { console.error = realError; console.warn = realWarn; }
      return { errors, warnings };
    };
    const strip = () => sh.outputs.get('DP-1').notificationsEl;
    const bad = quiet(() => emit({ type: 'notification.add', id: 880,
      app_name: 'test', summary: 'bad actions', body: 'still here',
      urgency: 255, timeout: 0,
      actions: [{ key: 'reply', label: 'Reply' }, null, 'junk'] }));
    const card = strip().children[0];
    check('a notification with a bad actions member still draws its popup',
      strip().children.length === 1 && card?.parentElement === strip()
      && bad.errors.length === 0
      && !bad.warnings.some((l) => l.includes('notification.add')));
    check('and it is styled as the critical it was clamped to, not urgency-255',
      card?._classes.has('urgency-2') === true
      && ![...card._classes].some((c) => c.startsWith('urgency-') && c !== 'urgency-2'));
    const actionButton = card.querySelector('.notification-actions')?.children[0];
    const beforeAct = sent.length;
    actionButton?.dispatch('mousedown', {});
    check('and its one good action still sends', actionButton
      && sent.slice(beforeAct).some((m) => m.type === 'notification.action'
        && m.id === 880 && m.action === 'reply'));
    check('and the card leaves when the action is taken', strip().children.length === 0);

    const worse = quiet(() => emit({ type: 'notification.add', id: 881,
      app_name: 'test', summary: 'no actions at all', body: '',
      urgency: 1, timeout: 0, actions: 'nonsense' }));
    check('a notification whose actions is a string draws a plain popup',
      strip().children.length === 1 && worse.errors.length === 0
      && !worse.warnings.some((l) => l.includes('notification.add')));
    emit({ type: 'notification.close', id: 881 });

    /* The centre, fed the same bad history, draws rows instead of throwing
       mid-list and stranding a half-built dialog. */
    emit({ type: 'notification.history', entries: [] });
    const badHist = quiet(() => emit({ type: 'notification.history', entries: [
      { id: 882, app_name: 'test', summary: 'centre survivor', body: '',
        urgency: 255, timeout: -1, actions: 'junk', at: 1 },
    ] }));
    emit({ type: 'shell.command', command: 'notifications', args: [] });
    const centreRows = sh.notificationCentreEl.children[0]?.children[0]?.children ?? [];
    const survivor = centreRows.find((el) => el._classes.has('notification-centre-row'));
    check('a history entry with a bad actions member still draws its centre row',
      badHist.errors.length === 0 && !!survivor
      && survivor.children[1]?.textContent === 'centre survivor');
    check('and the row carries the clamped urgency class',
      survivor?._classes.has('urgency-2') === true);
    emit({ type: 'shell.command', command: 'notifications', args: [] });
    emit({ type: 'notification.history', entries: [] });
  }
}

/* --- the screen-share chooser ------------------------------------------
 *
 * Drawn here and decided in the compositor: the highlight arrives in the
 * message rather than being moved by a key, because the shell receives no
 * input of its own. So what these check is that the shell draws exactly what
 * it was told, and takes it down when it is told to.
 * --------------------------------------------------------------------- */

{
  const rows = () => {
    const dialog = screencastEl.children[0];
    if (!dialog) return [];
    const list = dialog.children.find((c) => c._classes.has('screencast-list'));
    return list ? list.children : [];
  };
  const highlighted = () => rows().findIndex((r) => r._classes.has('selected'));
  const label = (row) => row.children[0].textContent;

  const beforeOpen = sent.length;
  emit({ type: 'screencast.pick', id: 7, selected: 0, sources: [
    { kind: 'window', label: 'a terminal', detail: 'foot' },
    { kind: 'window', label: '', detail: 'firefox' },
    { kind: 'output', label: 'DP-1', detail: 'Dell U2720Q' },
  ] });

  check('the chooser is up', screencastEl.hidden === false);
  check('one row per source', rows().length === 3);
  check('the first is highlighted', highlighted() === 0);

  /* The compositor intercepts every key while the chooser is up, so the
     page never sees an arrow and does not ask for the keyboard. What it can
     still get wrong is everything a screen reader or a switch reads: whether
     the question is a dialog, which row is the answer, and where the page's
     own focus is. Those are the parts checked here — the keys are somebody
     else's and are proved by the compositor's own tests. */
  const openDialog = screencastEl.children[0];
  const openList = openDialog.children
    .find((c) => c._classes.has('screencast-list'));
  check('the chooser says it is a dialog',
    openDialog.getAttribute('role') === 'dialog'
      && openDialog.getAttribute('aria-modal') === 'true');
  check('and is named by its title',
    openDialog.getAttribute('aria-labelledby') === 'screencast-title'
      && openDialog.querySelector('.screencast-title').id === 'screencast-title');
  check('and described by what is being asked',
    openDialog.getAttribute('aria-describedby') === 'screencast-help'
      && openDialog.querySelector('.screencast-help').id === 'screencast-help');
  check('the choices are a listbox of options',
    openList.getAttribute('role') === 'listbox'
      && rows().every((r) => r.getAttribute('role') === 'option'));
  /* A row with the page's focus is one an assistive client can read out and
     a switch can activate; a row that only has a class is drawn but not
     reachable. */
  check('the first choice is focused when the dialog opens',
    rows()[0]._focused === true);
  check('and only it would be a Tab stop',
    rows()[0].tabIndex === 0
      && rows()[1].tabIndex === -1 && rows()[2].tabIndex === -1);
  check('the screen reader is told which choice is current',
    rows()[0].getAttribute('aria-selected') === 'true'
      && rows()[1].getAttribute('aria-selected') === 'false');
  /* The one thing the page must *not* do: ask for the keyboard. That move
     would take focus off the desktop for a chooser the compositor is
     already steering, and shell.md calls it out as the exception. */
  check('opening the chooser leaves the desktop keyboard alone',
    !sent.slice(beforeOpen).some((m) => m.type === 'shell.focus'));
  check('because the page deliberately has no key handler for it',
    (openDialog.listeners.keydown ?? []).length === 0);
  check('a window is named by its title', label(rows()[0]) === 'a terminal');
  /* A row with no text in it reads as a bug rather than as a choice. */
  check('an untitled window still says something',
    label(rows()[1]) === 'an untitled window');
  check('a monitor is marked as one', rows()[2].dataset.kind === 'output');

  /* The three sources that name nothing in particular. The compositor names
     them — there is no client title to fall back from — so the shell's job is
     to draw them as rows like any other and to keep the kind on the element,
     which is the only thing the stylesheet has to tell them apart by. */
  emit({ type: 'screencast.pick', id: 7, selected: 0, sources: [
    { kind: 'window', label: 'a terminal', detail: 'foot' },
    { kind: 'follow-window', label: 'The focused window',
      detail: 'follows as you switch windows' },
    { kind: 'all-outputs', label: 'All monitors', detail: '2 screens, side by side' },
    { kind: 'follow-output', label: 'The active monitor',
      detail: 'follows as you move between screens' },
    /* A kind from a newer compositor than this shell. Drawing nothing would
       hide a source the user could otherwise have picked. */
    { kind: 'something-new', label: 'A tablet', detail: '' },
  ] });
  check('every kind gets a row', rows().length === 5);
  check('a following window says so', label(rows()[1]) === 'The focused window');
  check('and is marked as following', rows()[1].dataset.kind === 'follow-window');
  check('the whole desk is offered', label(rows()[2]) === 'All monitors');
  check('a following monitor says so', label(rows()[3]) === 'The active monitor');
  check('and what it will follow is under it',
    rows()[3].children[1].textContent === 'follows as you move between screens');
  check('an unknown kind is still drawn', label(rows()[4]) === 'A tablet');
  /* Only the two kinds that borrow a client's text can arrive unnamed. */
  emit({ type: 'screencast.pick', id: 7, selected: 0, sources: [
    { kind: 'something-new', label: '', detail: '' },
  ] });
  check('an unknown kind with no name still says something',
    label(rows()[0]) === 'something to share');

  /* The compositor moved the highlight and re-sent the list, which is the
     whole of the interaction: there is no state here to move. */
  emit({ type: 'screencast.pick', id: 7, selected: 2, sources: [
    { kind: 'window', label: 'a terminal', detail: 'foot' },
    { kind: 'window', label: '', detail: 'firefox' },
    { kind: 'output', label: 'DP-1', detail: 'Dell U2720Q' },
  ] });
  check('the highlight moved', highlighted() === 2);
  check('and only one row has it',
    rows().filter((r) => r._classes.has('selected')).length === 1);
  /* The compositor re-sends the whole list on every arrow, which builds new
     rows and drops the focus the page had put on the old one. Putting it
     back on the highlighted row is what makes the arrows audible: a screen
     reader follows the focused option, and an option that is only coloured
     is a selection nobody using one can hear move. */
  check('the page focus followed the step',
    rows()[2]._focused === true && rows()[0]._focused === false);
  check('and the accessible selection moved with it',
    rows()[2].getAttribute('aria-selected') === 'true'
      && rows().filter((r) => r.getAttribute('aria-selected') === 'true').length === 1);
  check('with the Tab stop on the new row',
    rows()[2].tabIndex === 0 && rows()[0].tabIndex === -1);

  /* An answer for a request that is already dealt with must not take down the
     chooser that replaced it. */
  emit({ type: 'screencast.pick.done', id: 6 });
  check('a stale answer leaves it alone', screencastEl.hidden === false);

  /* The compositor cannot draw the chooser above the windows without being
     told which part of the shell it is. */
  /* `shell.overlay` carries every rectangle that floats above the windows —
     the chooser here, a notification elsewhere — so the check is that one of
     them is the dialog rather than that the message exists. */
  const overlay = sent.filter((m) => m.type === 'shell.overlay').at(-1);
  check('the shell says where the dialog is',
    overlay !== undefined
      && overlay.rects.some((r) => r.width > 0 && r.height > 0));

  emit({ type: 'screencast.pick.done', id: 7 });
  check('the chooser goes away when it is answered',
    screencastEl.hidden === true);
  check('and takes its rows with it', screencastEl.children.length === 0);
  /* Otherwise the compositor goes on drawing that piece of the shell over
     whatever is there now. */
  const gone = sent.filter((m) => m.type === 'shell.overlay').at(-1);
  check('and tells the compositor there is nothing on top now',
    gone !== undefined && gone.rects.length === 0);

  emit({
    type: 'screencast.pick',
    id: 8,
    selected: 0,
    sources: [],
    devices: ['keyboard', 'mouse'],
    purpose: 'input-capture',
  });
  const captureDialog = screencastEl.children[0];
  check('input capture is named separately from remote control',
    captureDialog.children.find((c) => c._classes.has('screencast-title')).textContent
      === 'Let an application capture your input');
  check('input capture says local events leave the compositor',
    captureDialog.children.find((c) => c._classes.has('screencast-devices')).textContent
      === 'It would receive events from the keyboard and mouse. Press Ctrl+Alt+Escape to stop capture.');
  /* Nothing to choose between, so the question itself is what holds the
     page's focus. A dialog nobody can reach is one a screen reader reads as
     a stray sentence over the desktop. */
  check('a yes-or-no remote question focuses the dialog',
    captureDialog._focused === true && captureDialog.tabIndex === -1);
  check('and has no rows to offer as choices', rows().length === 0);
  emit({ type: 'screencast.pick.done', id: 8 });

  /* A remote request that wants only the pointer — the shape Xwayland's
     XTEST translation produces, which is how a controller drives the
     desktop — must be asked as cursor control: the grant is a cursor, and
     "control this computer" would be describing something larger than what
     the person is agreeing to. */
  emit({ type: 'screencast.pick', id: 41, selected: 0, sources: [],
    devices: ['mouse'] });
  const cursorDialog = screencastEl.children[0];
  check('pointer-only remote control is named as cursor control',
    cursorDialog.children.find((c) => c._classes.has('screencast-title')).textContent
      === 'Let an application control the cursor');
  check('and says what the application would do',
    cursorDialog.children.find((c) => c._classes.has('screencast-help')).textContent
      === 'An application is asking to move and click the pointer on this desktop.');
  check('and names the device that would be handed over',
    cursorDialog.children.find((c) => c._classes.has('screencast-devices')).textContent
      === 'It would be able to use the mouse.');
  emit({ type: 'screencast.pick.done', id: 41 });

  /* The larger remote grant keeps its own words: a keyboard is not a cursor,
     and a dialogue that called it one would be asking the wrong question. */
  emit({ type: 'screencast.pick', id: 42, selected: 0, sources: [],
    devices: ['keyboard', 'mouse'] });
  const remoteDialog = screencastEl.children[0];
  check('a keyboard-and-pointer request keeps the larger wording',
    remoteDialog.children.find((c) => c._classes.has('screencast-title')).textContent
      === 'Let an application control this computer');
  check('and names both devices',
    remoteDialog.children.find((c) => c._classes.has('screencast-devices')).textContent
      === 'It would be able to use the keyboard and mouse.');
  emit({ type: 'screencast.pick.done', id: 42 });

  /* The third question through the same dialog: keys an application wants to
     hear while something else has focus. There is nothing to choose between,
     so there is no highlight and the list is sent once. */
  emit({ type: 'shortcuts.pick', id: 9, app: 'Discord', shortcuts: [
    { id: 'talk', description: 'push to talk', trigger: 'Mod4+grave' },
    { id: 'mute', description: '', trigger: 'Mod4+Shift+m' },
  ] });
  check('the shortcut dialog is up', screencastEl.hidden === false);
  check('one row per shortcut', rows().length === 2);
  /* The same accessibility tree as the chooser, with the difference the
     question has: this one is a yes or no to the whole list, so the list is
     a list rather than a listbox and no row claims to be the selection.
     Enter allows the lot and Escape refuses it — both keys the compositor
     routes here, as the line under the list says. */
  const shortcutDialog = screencastEl.children[0];
  const shortcutList = shortcutDialog.children
    .find((c) => c._classes.has('screencast-list'));
  check('the shortcut question says it is a dialog',
    shortcutDialog.getAttribute('role') === 'dialog'
      && shortcutDialog.getAttribute('aria-modal') === 'true');
  check('and is named by its title',
    shortcutDialog.getAttribute('aria-labelledby') === 'screencast-title'
      && shortcutDialog.querySelector('.screencast-title').id === 'screencast-title');
  check('the question itself holds the page focus',
    shortcutDialog._focused === true);
  check('the chords are a plain list, not a listbox of choices',
    shortcutList.getAttribute('role') === 'list'
      && rows().every((r) => r.getAttribute('role') === 'listitem'));
  check('and no chord pretends to be the selected one',
    rows().every((r) => r.getAttribute('aria-selected') === null
      && r.tabIndex !== 0));
  check('the answer is yes or no to the whole list',
    shortcutDialog.children.find((c) => c._classes.has('screencast-keys'))
      .textContent === 'Enter allow · Esc cancel');
  /* The chord is what the person compares against their own keyboard, so it
     is the row's headline rather than the description. */
  check('a row is headed by the chord', label(rows()[0]) === 'Mod4+grave');
  check('with what it is for under it',
    rows()[0].children[1].textContent === 'push to talk');
  /* An application that will not say what a key is for is worth seeing as
     exactly that. */
  check('an unexplained shortcut says so',
    rows()[1].children[1].textContent === 'no reason given');
  /* Nothing is being chosen between: a highlight would say otherwise. */
  check('nothing is highlighted', highlighted() === -1);
  const shortcutOverlay = sent.filter((m) => m.type === 'shell.overlay').at(-1);
  check('the shell says where the shortcut dialog is',
    shortcutOverlay !== undefined
      && shortcutOverlay.rects.some((r) => r.width > 0 && r.height > 0));

  emit({ type: 'shortcuts.pick.done', id: 8 });
  check('a stale answer leaves the shortcut dialog alone',
    screencastEl.hidden === false);
  emit({ type: 'shortcuts.pick.done', id: 9 });
  check('and it goes away when it is answered', screencastEl.hidden === true);

  /* An application the frontend could not name is still an application asking
     for a key, and a sentence with a hole in it would read as though nothing
     were asking. */
  emit({ type: 'shortcuts.pick', id: 10, app: '', shortcuts: [
    { id: 'talk', description: 'push to talk', trigger: 'Mod4+grave' },
  ] });
  const help = screencastEl.children[0].children
    .find((c) => c._classes.has('screencast-help'));
  check('an unnamed application is named as one',
    help.textContent.startsWith('An unidentified application'));
  emit({ type: 'shortcuts.pick.done', id: 10 });
}

/* --- the keyboard, on every surface that can be opened -----------------
 *
 * The launcher and the passphrase box grew their own `keydown` because each
 * has a text field. Everything else here — the tray menu, the clipboard
 * history, the notification centre, the power menu, the two radio pickers —
 * was opened by a chord and then had to be finished with the pointer, which
 * is the same gap as a power menu a touch screen could not open.
 *
 * What is checked is the whole of what "has a keyboard" means for one of
 * these: that opening it asks the compositor for the keys at all (nothing
 * else can make an arrow key arrive), that the arrows move a highlight the
 * page can see, that Enter travels the row's own click handler rather than a
 * second path of its own, that Escape takes the surface down, and that going
 * down hands the keyboard back to the window that had it. See keys.js.
 * --------------------------------------------------------------------- */
{
  const key = (el, k, extra = {}) => (el.listeners.keydown ?? [])
    .forEach((fn) => fn({ key: k, preventDefault() {}, stopPropagation() {},
      ...extra }));
  const fire = (type) => (documentListeners[type] ?? [])
    .forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
  const here = (list) => list.findIndex((el) => el._classes.has('kbd-here'));
  /* Every stop the arrows make, wherever the surface happened to hang it. The
     power menu puts its verbs beside the list rather than in it and the radio
     pickers put the switch in a header, so a walk of the dialog is the only
     reading of "what can the keyboard reach" that is not a restatement of the
     markup it is checking. */
  const stops = (root) => {
    const out = [];
    const walk = (el) => {
      for (const c of el.children) {
        if (c.hidden) continue;
        if (c._classes.has('kbd-row') && !c._classes.has('disabled')) out.push(c);
        walk(c);
      }
    };
    if (root) walk(root);
    return out;
  };

  /* Something for the surfaces to hand the keyboard back to. */
  emit({ type: 'view.added', id: 90, title: 'Work', app_id: 'work',
    output: 'DP-1', min_width: 0, min_height: 0, floating: false,
    width: 800, height: 600 });
  emit({ type: 'view.focused', id: 90 });

  /* --- the clipboard history --- */
  {
    const dialog = () => globalThis.__shell.clipboardEl.children[0];
    const rows = () => stops(dialog());

    emit({ type: 'clipboard.history', entries: [
      { id: 3, text: 'newest' }, { id: 2, text: 'middle' },
      { id: 1, text: 'oldest' },
    ] });
    let before = sent.length;
    emit({ type: 'shell.command', command: 'clipboard', args: [] });
    /* The one thing that has to happen first: the shell is a Wayland client
       and the window under the picker has the keyboard until this is sent. */
    check('opening the clipboard picker asks for the keyboard',
      sent.slice(before).some((m) => m.type === 'shell.focus'));
    /* Three entries and "forget everything", which is a stop too — a footer a
       keyboard could not reach is a button that only exists for a pointer. */
    check('every row and the footer are stops', rows().length === 4);
    check('and it opens on the first row', here(rows()) === 0);

    key(dialog(), 'ArrowDown');
    key(dialog(), 'ArrowDown');
    check('the arrows move the highlight', here(rows()) === 2);
    key(dialog(), 'ArrowUp');
    check('and back', here(rows()) === 1);

    /* Tab is trapped the same way: an untrapped Tab would walk out of the
       dialog into the window underneath, which is the one place the keyboard
       was taken from. This picker grew a filter field (below), and a field is
       where the caret belongs — so the trap here has one stop in it, the field
       itself: the rows are pointed at rather than focused, and a Tab that
       stepped the highlight would make the ring disagree with the text that
       chose it. On the same terms as the launcher's own field. */
    const field = () => dialog().querySelector?.('.clipboard-input');
    key(dialog(), 'Tab');
    check('Tab keeps the caret in the filter and does not step the rows',
      here(rows()) === 1 && field()?._focused === true);
    key(dialog(), 'Tab', { shiftKey: true });
    check('and Shift+Tab leaves it there too',
      here(rows()) === 1 && field()?._focused === true);

    before = sent.length;
    key(dialog(), 'Delete');
    /* The row under the keyboard, not the whole history: a Delete that
       cleared the clipboard would be a keystroke away from losing what
       somebody opened the picker to find. */
    check('Delete forgets the row the keyboard is on and nothing else',
      sent.slice(before).some((m) => m.type === 'clipboard.forget' &&
        m.id === 2));

    before = sent.length;
    key(dialog(), 'Enter');
    check('Enter pastes it, by the same click a pointer would have made',
      sent.slice(before).some((m) => m.type === 'clipboard.paste' && m.id === 2));
    check('and the picker goes',
      globalThis.__shell.clipboardEl.hidden === true);
    check('handing the keyboard back to the window that had it',
      sent.slice(before).some((m) => m.type === 'view.focus' && m.id === 90));

    emit({ type: 'shell.command', command: 'clipboard', args: [] });
    check('and it opens on the first row again rather than where it was left',
      here(rows()) === 0);
    before = sent.length;
    key(dialog(), 'Escape');
    check('Escape takes it down without pasting anything',
      globalThis.__shell.clipboardEl.hidden === true &&
      !sent.slice(before).some((m) => m.type === 'clipboard.paste'));
    check('and hands the keyboard back the same way',
      sent.slice(before).some((m) => m.type === 'view.focus' && m.id === 90));
  }

  /* --- the notification centre --- */
  {
    const dialog = () => globalThis.__shell.notificationCentreEl.children[0];
    const rows = () => (dialog()?.children[0]?.children ?? [])
      .filter((el) => el._classes.has('notification-centre-row'));
    const now = Math.floor(Date.now() / 1000);

    emit({ type: 'notification.history', entries: [
      { id: 30, app_name: 'chat', summary: 'newest', body: 'a message',
        urgency: 1, timeout: -1, actions: [], at: now - 30 },
      { id: 20, app_name: 'mail', summary: 'middle', body: '', urgency: 1,
        timeout: -1, actions: [{ key: 'default', label: 'Open' }], at: now - 60 },
    ] });
    let before = sent.length;
    emit({ type: 'shell.command', command: 'notifications', args: [] });
    check('opening the notification centre asks for the keyboard',
      sent.slice(before).some((m) => m.type === 'shell.focus'));
    check('and it opens on the newest', here(rows()) === 0);
    /* Read out as one sentence starting with the part that says whether the
       rest is worth hearing. Four fragments in visual order would make a
       reader say "chat, just now, newest, a message". */
    check('a row is named for a reader, summary first',
      rows()[0].getAttribute('aria-label').startsWith('newest, a message'));

    before = sent.length;
    key(dialog(), 'Delete');
    check('Delete forgets the row the keyboard is on',
      sent.slice(before).some((m) => m.type === 'notification.forget' &&
        m.id === 30));
    /* And not the whole list, which is what an id-less forget means. */
    check('and not the whole record',
      !sent.slice(before).some((m) => m.type === 'notification.forget' &&
        m.id === undefined));

    key(dialog(), 'ArrowDown');
    before = sent.length;
    key(dialog(), 'Enter');
    check('Enter invokes the row default action where there is one',
      sent.slice(before).some((m) => m.type === 'notification.action' &&
        m.id === 20 && m.action === 'default'));

    before = sent.length;
    key(dialog(), 'Escape');
    check('Escape closes the centre and gives the keyboard back',
      globalThis.__shell.notificationCentreEl.hidden === true &&
      sent.slice(before).some((m) => m.type === 'view.focus' && m.id === 90));
  }

  /* --- a tray item's menu --- */
  {
    const menu = () => globalThis.__shell.trayMenuEl;
    const rows = () => stops(menu());

    let before = sent.length;
    emit({ type: 'tray.menu', id: ':1.9/StatusNotifierItem', x: 100, y: 30,
      items: [
        { id: 1, label: 'Open', kind: 'standard', enabled: true },
        { id: 2, label: '', kind: 'separator', enabled: true },
        { id: 3, label: 'Sync now', kind: 'standard', enabled: false },
        { id: 4, label: 'Recent', kind: 'standard', enabled: true, children: [
          { id: 5, label: 'notes.md', kind: 'standard', enabled: true },
        ] },
      ] });
    check('opening a tray menu asks for the keyboard',
      sent.slice(before).some((m) => m.type === 'shell.focus'));
    /* Open and Recent. The separator is not a row at all, the disabled one is
       a dead end the keyboard would have to press past, and the submenu's own
       row is hidden until Recent is opened. */
    check('the arrows stop only at rows that can be chosen',
      rows().length === 2);

    key(menu(), 'ArrowDown');
    check('the row the keyboard lands on is reported to the application',
      sent.slice(before).some((m) => m.type === 'tray.menu.key' &&
        m.key === 'down' && m.item === 4 &&
        m.id === ':1.9/StatusNotifierItem'));
    before = sent.length;
    key(menu(), 'Enter');
    check('Enter on a row with children opens it rather than choosing it',
      !sent.slice(before).some((m) => m.type === 'tray.menu.click'));
    /* The application is told its submenu opened, by the id it gave the row:
       that is the dbusmenu event the compositor forwards, and the one the
       pointer's own toggle sends too. */
    check('and the application is told a submenu opened on it',
      sent.slice(before).some((m) => m.type === 'tray.menu.key' &&
        m.key === 'right' && m.item === 4 &&
        m.id === ':1.9/StatusNotifierItem'));
    check('and its rows join the ones the arrows stop at',
      rows().length === 3);
    /* The highlight stays on the row that was opened rather than following
       the rows that appeared under it: opening a submenu is not choosing
       something in it. */
    check('with the keyboard still on the row that was opened',
      here(rows()) === 1);

    key(menu(), 'ArrowDown');
    before = sent.length;
    key(menu(), 'Enter');
    check('and Enter in the submenu names the row to the application',
      sent.slice(before).some((m) => m.type === 'tray.menu.click' &&
        m.item === 5 && m.id === ':1.9/StatusNotifierItem'));
    check('and the menu goes', menu().hidden === true);

    emit({ type: 'tray.menu', id: ':1.9/StatusNotifierItem', x: 100, y: 30,
      items: [{ id: 1, label: 'Open', kind: 'standard', enabled: true }] });
    before = sent.length;
    key(menu(), 'Escape');
    check('Escape takes the menu down and tells the application it went',
      menu().hidden === true &&
      sent.slice(before).some((m) => m.type === 'tray.menu.closed'));

    /* The arrows open and close a submenu on the row the keyboard is on, and
       each is reported as the application's own id — the same two events the
       pointer's click on that row sends. */
    emit({ type: 'tray.menu', id: ':1.9/StatusNotifierItem', x: 100, y: 30,
      items: [{ id: 4, label: 'Recent', kind: 'standard', enabled: true,
        children: [{ id: 5, label: 'notes.md', kind: 'standard',
          enabled: true }] }] });
    before = sent.length;
    key(menu(), 'ArrowRight');
    check('Right opens the submenu and says so',
      rows().length === 2 &&
      sent.slice(before).some((m) => m.type === 'tray.menu.key' &&
        m.key === 'right' && m.item === 4));
    before = sent.length;
    key(menu(), 'ArrowLeft');
    check('Left closes it again and says that too',
      rows().length === 1 &&
      sent.slice(before).some((m) => m.type === 'tray.menu.key' &&
        m.key === 'left' && m.item === 4));

    /* A menu the compositor took down itself — Enter or Escape arrived over
       the control socket rather than from this page — is put away without
       anything going back: the application has already been told. */
    before = sent.length;
    emit({ type: 'tray.menu.closed', id: ':1.9/StatusNotifierItem' });
    check('a menu the compositor closed goes without being told twice',
      menu().hidden === true &&
      !sent.slice(before).some((m) => m.type === 'tray.menu.closed'));
  }

  /* --- a tray menu's submenus, and where the keyboard goes back to -------
   *
   * The arrows stop only at what can be chosen and Enter travels the row's
   * own click handler; what is left is the shape of the menu itself. A
   * submenu opens in place, so getting back out of one is a key of its own
   * rather than a wrap round the whole list — and a tray menu is the one
   * surface here that is opened from the bar, which is where the keyboard
   * has to land again when it goes.
   * --------------------------------------------------------------------- */
  {
    const menu = () => globalThis.__shell.trayMenuEl;
    const rows = () => stops(menu());
    const icon = () =>
      globalThis.__shell.outputs.get('DP-1').modules.tray.children[0];

    /* The keyboard is the shell's before this menu opens — the compositor
       naming no window as focused is what that looks like from here — so
       there is no window for the menu to hand it back to. */
    emit({ type: 'view.focused', id: 0 });
    emit({ type: 'tray.update', items: [
      { id: ':1.9/StatusNotifierItem', title: 'Steam', status: 'active',
        icon: '', tooltip: '', is_menu: true },
    ] });
    emit({ type: 'tray.menu', id: ':1.9/StatusNotifierItem', x: 100, y: 30,
      items: [
        { id: 1, label: 'Open', kind: 'standard', enabled: true },
        { id: 4, label: 'Recent', kind: 'standard', enabled: true, children: [
          { id: 5, label: 'notes.md', kind: 'standard', enabled: true },
        ] },
      ] });
    check('a tray menu opens with the arrows on its first row',
      rows().length === 2 && here(rows()) === 0);

    key(menu(), 'ArrowDown');
    check('an arrow moves the highlight one row at a time', here(rows()) === 1);

    /* Right opens and steps in. Enter on a parent toggles it too — it is the
       row's own click — but it leaves the keyboard on the parent, which is
       the wrong place to be when the submenu is what is being read. */
    key(menu(), 'ArrowRight');
    check('Right opens the submenu and steps into it',
      rows().length === 3 && here(rows()) === 2);
    check('and the row that owns it says it opened',
      rows()[1].getAttribute('aria-expanded') === 'true');

    key(menu(), 'ArrowLeft');
    check('Left closes it and steps back out to the row that owns it',
      rows().length === 2 && here(rows()) === 1);
    check('and the row that owns it says it closed again',
      rows()[1].getAttribute('aria-expanded') === 'false');

    /* Left on the first level is not a second way to dismiss the menu: Escape
       is that, and a surface that also closed on Left could not hold a
       horizontal control. */
    key(menu(), 'ArrowLeft');
    check('Left on the first level leaves the menu standing',
      menu().hidden === false);

    let before = sent.length;
    key(menu(), 'Escape');
    check('Escape takes the menu down', menu().hidden === true);
    check('and puts the page\'s focus back on the tray icon it came from',
      icon()._focused === true);
    check('and, with no window to give the keyboard to, keeps it by asking the shell',
      sent.slice(before).some((m) => m.type === 'shell.focus'));

    /* The other ending: a row was chosen, so the application is told and the
       menu goes without a second message saying it did. */
    emit({ type: 'tray.menu', id: ':1.9/StatusNotifierItem', x: 100, y: 30,
      items: [{ id: 1, label: 'Open', kind: 'standard', enabled: true }] });
    before = sent.length;
    key(menu(), 'Enter');
    check('Enter chooses the row and tells the application',
      sent.slice(before).some((m) => m.type === 'tray.menu.click' &&
        m.item === 1));
    check('and does not send a closed event as well',
      !sent.slice(before).some((m) => m.type === 'tray.menu.closed'));
    check('and the keyboard is back on the icon for the next press',
      icon()._focused === true);

    emit({ type: 'tray.update', items: [] });
    /* Whatever runs after this expects the window it focused to have it. */
    emit({ type: 'view.focused', id: 90 });
  }

  /* --- the two surfaces whose keyboard is a text field --- */
  {
    /* The launcher is a list *and* a field, and the caret belongs in the
       field. Every other surface here puts the keyboard on the row under the
       highlight, which is what makes a screen reader read it; doing that to
       the launcher would take the caret out of the filter, and the list is
       rebuilt on the answer to every keystroke — so the field would lose the
       caret a moment after opening and the second character typed would go
       nowhere. The row is pointed at with `aria-activedescendant` instead,
       which is what the field's own `role="combobox"` already promised. */
    const dialog = () => globalThis.__shell.launcherEl.children[0];
    const field = () => {
      const find = (el) => {
        for (const c of el?.children ?? []) {
          if (c._classes?.has?.('launcher-input')) return c;
          const r = find(c);
          if (r) return r;
        }
        return null;
      };
      return find(dialog());
    };

    emit({ type: 'shell.command', command: 'launcher', args: [] });
    emit({ type: 'launcher.list', apps: [
      { id: 0, name: 'Alpha' }, { id: 1, name: 'Beta' }], generation: 40 });

    check('the launcher leaves the caret in its filter field',
      field()._focused === true);
    check('and no row took it', stops(dialog()).every((r) => !r._focused));
    check('the row under the keyboard is pointed at instead',
      field().getAttribute('aria-activedescendant') ===
        stops(dialog())[0].id);

    key(field(), 'ArrowDown');
    check('an arrow moves what is pointed at, not where the caret is',
      field()._focused === true &&
      field().getAttribute('aria-activedescendant') ===
        stops(dialog())[1].id);

    /* A filter that matches nothing draws a line of text and no rows, and a
       pointer left naming the row that was there has a reader announcing an
       application that is not drawn. */
    emit({ type: 'launcher.list', apps: [], generation: 41 });
    check('a list with nothing in it points at nothing',
      field().getAttribute('aria-activedescendant') === null);

    key(field(), 'Escape');
  }

  /* A surface that never took the keyboard must not hand one back: the
     screen-share chooser is steered from the compositor and receives no input
     of its own, and a view.focus from it would move focus on a desktop nobody
     touched. */
  {
    const before = sent.length;
    emit({ type: 'screencast.pick', id: 40, app: 'obs', outputs: [
      { name: 'DP-1', description: 'a monitor' },
    ], windows: [] });
    emit({ type: 'screencast.pick.done', id: 40 });
    check('the screen-share chooser neither takes the keyboard nor returns it',
      !sent.slice(before).some((m) => m.type === 'shell.focus' ||
        m.type === 'view.focus'));
  }

  fire('click');
  emit({ type: 'view.removed', id: 90 });

  check('teardown clean', process.exitCode !== 1);
}

check('teardown clean', process.exitCode !== 1);
/* The shell's bar interval keeps Node's event loop alive; exit explicitly. */
process.exit(process.exitCode ?? 0);
