/* SPDX-License-Identifier: MIT
 *
 * The clipboard history picker.
 *
 * A Wayland selection is an offer from the client that owns it: close the
 * terminal you copied from and the clipboard is empty. The compositor brokers
 * every selection on the session, so it keeps the last few and hands them over
 * here — this file is the list, and nothing more. Nothing in the shell reads a
 * selection or knows what a mime type is.
 *
 * The list can be narrowed by typing. Sixty-four entries of prose is not a
 * list anybody reads down; it is a list somebody remembers a word of, and the
 * filter field is where they say the word. It filters here rather than in the
 * compositor — unlike the launcher, the whole history is already on this side
 * of the wire, sent on every copy, so a round trip per keystroke would buy
 * nothing and cost a frame.
 *
 * One of the ordered scripts that make up the shell; see index.html for the
 * load order and shell.md for what the whole is meant to do.
 */

/* The filter typed into the field. Kept out here rather than read off the
   input because the list is rebuilt under it on every copy and every
   keystroke, and the value has to survive that. Emptied when the picker goes,
   like the launcher's: a picker left standing at a half-typed word from the
   last invocation is a word to delete rather than a picker. */
let clipboardFilter = '';

/* The dialog built when the picker opened, and the list inside it. The dialog
 * outlives its list: the field being typed into must not be thrown away
 * halfway through a word, which is what rebuilding the whole dialog on every
 * keystroke would do. See renderClipboard. */
let clipboardDialogEl = null;
let clipboardInputEl = null;
let clipboardListEl = null;

/* The picker's open/close lifecycle — including closing the competing
 * launcher and notification centre first, taking the keyboard on the way up,
 * handing it back on the way down and clearing the overlay rectangle. */
const clipboardPicker = createPicker({
  name: 'clipboard',
  host: clipboardEl,
  isOpen: () => clipboardOpen,
  setOpen: (open) => { clipboardOpen = open; },
  onOpen: () => {
    /* Asked for on open rather than kept up to date: the compositor sends the
       history whenever it changes anyway, and a picker that is not on screen
       has no use for it. */
    send({ type: 'clipboard.query' });
    renderClipboard();
  },
  onClose: () => {
    clipboardFilter = '';
    clipboardDialogEl = null;
    clipboardInputEl = null;
    clipboardListEl = null;
  },
});

/* Open it, or take it down. Bound to Mod4+Shift+v by default, which arrives
 * here as a shell command — the compositor routes the chord, so opening is
 * never a key handler. Steering inside it is: the picker takes the keyboard
 * on the way up so that the arrow keys reach the rows rather than the window
 * underneath, and hands it back on the way down. See keys.js. */
function toggleClipboard() {
  clipboardPicker.toggle();
}

function closeClipboard() {
  clipboardPicker.close();
}

/* What the compositor last sent. Drawn only if the picker is open — the
 * message arrives on every copy, and redrawing a hidden element would be a
 * composited frame of the whole desktop per copy. */
function applyClipboard(entries) {
  /* Identity, not position, across a redraw: the highlighted row's id is
     what the keyboard is on, and a copy arriving at the top of the history
     shifts every row below it by one. Keeping the numeric index would leave
     the highlight on whatever slid into that slot rather than on the entry
     somebody was looking at. Captured from the filtered list because that is
     the list the keyboard is steering, and followed in the new filtered list
     after the update. */
  const wasOpen = clipboardOpen;
  const selectedId = wasOpen
    ? clipboardEntries.filter(clipboardMatches)[keyNavIndex('clipboard')]?.id
    : undefined;
  clipboardEntries = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && typeof e === 'object' && !Array.isArray(e)
      && Number.isInteger(e.id) && e.id >= 0 && e.id <= 0xffffffff
      && typeof e.text === 'string')
    .slice(0, 64)
    .map((e) => ({ id: e.id, text: e.text.slice(0, 4096) }));
  if (!wasOpen) return;
  const follow = selectedId === undefined
    ? -1
    : clipboardEntries.filter(clipboardMatches)
      .findIndex((entry) => entry.id === selectedId);
  if (follow >= 0) keyNavSelect('clipboard', follow);
  renderClipboardList();
}

/* The one line a row draws for an entry: whitespace collapsed, because a
 * multi-line entry drawn as it stands would make one row as tall as the
 * screen. */
function clipboardRowText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/* Whether an entry is under the filter.
 *
 * Matched against the text the row draws rather than the raw entry, so what is
 * searched is exactly what is on screen: an entry copied out of a document as
 * several lines is found by the sentence it reads as, not by the newlines
 * inside it. Case-insensitive, because nobody remembers the capitalisation of
 * a line they copied yesterday. */
function clipboardMatches(entry) {
  if (!clipboardFilter) return true;
  const needle = clipboardFilter.toLowerCase();
  return clipboardRowText(entry?.text).toLowerCase().includes(needle);
}

/* Build the dialog: the field, the list and the footer. Called when the picker
 * opens, and not again while it is up — only the list is rebuilt under it, or
 * every keystroke would take the field away from the caret typing into it. */
function renderClipboard() {
  clipboardEl.replaceChildren();
  clipboardEl.hidden = false;

  /* Over the output being looked at, rather than centred across all of them:
     the shell is one page spanning the whole layout, so a dialog centred in
     it lands in the middle of the desk — between two monitors, on the usual
     two-monitor desk. `#clipboard` is only the docking box; the dialog inside
     it is what `.clipboard-dialog`'s flex centring puts in the middle of that
     box, the same way renderScreencastPicker positions `#screencast`. */
  dockToOutput(clipboardEl);

  /* A dialog says so, and says what it is for. Nothing in the shell is a
     document landmark an assistive client can arrive at by wandering — every
     one of these surfaces appears in answer to a chord — so the label is the
     only thing that will be read when it does. createPickerDialog gives it
     the role, the modal flag and the click stopper a picker frame needs. */
  const dialog = createPickerDialog('clipboard-dialog', 'Clipboard history');

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'clipboard-input';
  input.placeholder = 'Type to filter';
  input.value = clipboardFilter;
  /* A combobox, on the same terms as the launcher's field: the keyboard stays
     in the field and the row it is on is pointed at, rather than focused — see
     the `field` option to bindKeyNav. */
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-label', 'Filter clipboard history');
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-controls', 'clipboard-list');
  input.setAttribute('aria-autocomplete', 'list');
  input.addEventListener('input', () => {
    const filter = String(input.value ?? '');
    if (filter === clipboardFilter) return;
    clipboardFilter = filter;
    /* Back to the top: the list about to be drawn is a different list, and a
       highlight left on row four of the old one would paste whatever happened
       to land there. */
    keyNavSelect('clipboard', 0);
    renderClipboardList();
  });
  /* A space in the filter is a space. keys.js reads Space as activation — the
     right answer for a list of buttons and the wrong one for a field, where
     the highlight is always on a row and the filter is full of phrases
     somebody has typed two words of. Stopped on the field itself, before the
     press reaches the dialog's own handler; nothing else is, or the arrows and
     Enter would stop working. */
  input.addEventListener('keydown', (e) => {
    if (e.key === ' ') e.stopPropagation?.();
  });
  dialog.append(input);
  clipboardInputEl = input;

  const list = document.createElement('div');
  list.className = 'clipboard-list';
  list.id = 'clipboard-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Copied items');
  dialog.append(list);
  clipboardListEl = list;

  const footer = document.createElement('div');
  footer.className = 'clipboard-footer';
  const clear = document.createElement('button');
  clear.className = 'clipboard-clear';
  clear.textContent = 'Forget everything';
  keyNavRowEl(clear);
  clear.addEventListener('click', (e) => {
    e.stopPropagation?.();
    /* What somebody asks for after copying a password. The selection itself is
       left where it is: taking the clipboard away from the application that
       owns it is not the shell's to do. */
    send({ type: 'clipboard.forget' });
  });
  footer.append(clear);
  dialog.append(footer);

  clipboardEl.append(dialog);
  clipboardDialogEl = dialog;

  /* Arrows to choose, Enter to paste, Escape to clear the filter or go. Bound
     after the rows exist because the binding paints the selection on as it
     goes. The keys go on the dialog and not on the field, which is a real
     element the field's own keydowns bubble to: one listener, and one place
     where a press is decided.

     Delete is not bound here. bindKeyNav treats Delete and Backspace alike,
     and in a dialog with a text field Backspace is a character of the filter
     rather than an entry being forgotten — so Delete is read below, where the
     key itself can be looked at.

     Enter is answered with the row's paste rather than the default synthetic
     click, because the footer's own button forgets the *whole* history: with
     a filter that matches nothing the footer is the only stop left, and a
     keystroke that lands there by accident must not be one that erases what
     the picker was opened to find. It calls the same function the row's click
     handler calls, so this is not a second path to the message. */
  bindKeyNav('clipboard', dialog, {
    focus: input,
    field: true,
    dismiss: dismissClipboard,
    activate: (row) => row._keyPaste?.(),
  });

  dialog.addEventListener('keydown', (e) => {
    if (e.key !== 'Delete') return;
    /* A held Delete is the same press repeating; it must not walk down the
       history forgetting one entry after another. */
    if (isRepeatKeydown(e)) return;
    const input = clipboardInputEl;
    const editing = !!input
      && (document.activeElement === input || input._focused === true);
    const filterText = clipboardFilter || String(input?.value ?? '');
    const hasCaretSelection = typeof input?.selectionStart === 'number'
      && typeof input?.selectionEnd === 'number'
      && input.selectionStart !== input.selectionEnd;
    /* Deleting a character out of a typed filter is text editing, not
       forgetting the row that happens to be highlighted under it. Only a
       key event explicitly targeting a row may forget one while the field is
       active and non-empty. */
    const targetsRow = e.target?.classList?.contains?.('clipboard-row') === true;
    if (editing && !targetsRow && (filterText !== '' || hasCaretSelection)) return;
    const row = keyNavRow('clipboard');
    if (!row?._keyRemove) return;
    e.preventDefault?.();
    row._keyRemove();
  });

  renderClipboardList();
  input.focus?.();
}

/* One row per entry that is under the filter, newest first, which is the order
 * the compositor keeps them in. Rebuilt rather than synced: this is drawn when
 * the picker opens, when the history changes under it and when the filter
 * changes, not on a timer, and a dozen rows is nothing to build. */
function renderClipboardList() {
  const list = clipboardListEl;
  if (!list) return;
  list.replaceChildren();

  const shown = clipboardEntries.filter(clipboardMatches);

  if (shown.length === 0) {
    /* Two reasons for an empty list and the shell can tell them apart here,
       unlike at the last copy: something was typed, so say what found
       nothing — a picker that answered "nothing copied yet" to a filter would
       read as though the history had been emptied. */
    list.append(createPickerEmpty('clipboard-empty', clipboardFilter
      ? `Nothing matches “${clipboardFilter}”.`
      : 'Nothing copied yet.'));
  }

  for (const entry of shown) {
    const row = document.createElement('div');
    row.className = 'clipboard-row';
    keyNavRowEl(row);

    /* The paste and forget controls are siblings rather than a clickable
       element nested in another: a button inside a button is invalid markup
       and an assistive client has no unambiguous thing to announce when the
       nested control has no role, label or focus of its own. The row keeps
       the keyboard-nav row and its chosen actions so arrows, Enter and Delete
       behave exactly as before. */
    const pasteButton = document.createElement('button');
    pasteButton.type = 'button';
    pasteButton.setAttribute('type', 'button');
    pasteButton.className = 'clipboard-paste clipboard-text';
    pasteButton.tabIndex = -1;
    /* Whitespace collapsed for the row only: what is pasted is what was
       copied, and a multi-line entry drawn as it stands would make one row as
       tall as the screen. */
    pasteButton.textContent = clipboardRowText(entry.text);

    const forgetButton = document.createElement('button');
    forgetButton.type = 'button';
    forgetButton.setAttribute('type', 'button');
    forgetButton.className = 'clipboard-forget';
    forgetButton.setAttribute('aria-label', 'Forget entry');
    forgetButton.tabIndex = -1;
    forgetButton.textContent = '✕';

    /* What it means to have chosen this row, on either input device. Written
       on the element rather than kept beside the list, because the list is
       rebuilt on every copy and a parallel array would have to be rebuilt with
       it. */
    const paste = () => {
      send({ type: 'clipboard.paste', id: entry.id });
      closeClipboard();
    };
    const remove = () => send({ type: 'clipboard.forget', id: entry.id });
    row._keyPaste = paste;
    /* And what Delete does on it. */
    row._keyRemove = remove;

    pasteButton.addEventListener('click', (e) => {
      e.stopPropagation?.();
      paste();
    });
    forgetButton.addEventListener('click', (e) => {
      e.stopPropagation?.();
      remove();
    });
    /* Kept as a row-level handler too, so a click delivered to the row itself
       (or a target inside it that did not stop propagation) still means what
       it did when the whole row was one button. The two controls stop their
       own clicks, so a real pointer press never runs both paths. */
    row.addEventListener('click', (e) => {
      e.stopPropagation?.();
      if (e.target === forgetButton) {
        remove();
        return;
      }
      paste();
    });
    row.append(pasteButton, forgetButton);
    list.append(row);
  }

  /* The highlight painted back on: the rows are new elements every time, and
     the index the keyboard is on lives in keys.js — see its own comment on why
     it cannot live on the elements. Clamped, so a filter that leaves the list
     shorter than the highlight puts it on the last row rather than nowhere. */
  keyNavRefresh('clipboard');
  /* And the box those rows made: the dialog is the same element it was, but
     its height follows the list, and the compositor draws the page cropped to
     the rectangle it was last given. A rectangle left at the height of the
     unfiltered list is the shell's own background drawn over the window below
     it — see reportClipboardRect. */
  reportClipboardRect();
}

/* Escape: clear the filter first, and only then go.
 *
 * A filter is a narrowing of a list somebody opened to find one thing in, and
 * Escape is how they say "not that" about it. Closing the whole picker would
 * make getting back to the unfiltered history a chord away, and would land
 * somebody who mistyped one character exactly where they started. So the first
 * press empties the field and draws the whole list again; a second one, with
 * nothing typed, is the picker going — which is also the only thing Escape can
 * mean when the filter is already empty. */
function dismissClipboard() {
  if (clipboardFilter) {
    clipboardFilter = '';
    if (clipboardInputEl) clipboardInputEl.value = '';
    keyNavSelect('clipboard', 0);
    renderClipboardList();
    clipboardInputEl?.focus?.();
    return;
  }
  closeClipboard();
}

/* Where the dialog is, so the compositor can draw that piece of the page above
 * the windows — see setOverlay's own comment in state.js. The dialog alone,
 * not the docking box that spans the whole output: what is being chosen from
 * is text, and covering the windows to offer it would be a strange way to
 * ask.
 *
 * Reported again on every rebuild of the list, not once when the picker opens.
 * The dialog outlives the list it holds, so a list a filter shortened leaves
 * the rectangle at the height it had, and the page under a dialog that is no
 * longer that tall is the desktop's own wallpaper — a band of it, drawn over
 * the window the picker is over. That band under the last row is what a
 * filter used to leave on screen. */
function reportClipboardRect() {
  if (clipboardDialogEl) setOverlay('clipboard', clipboardDialogEl);
}
