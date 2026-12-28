/* SPDX-License-Identifier: MIT
 *
 * The notification centre.
 *
 * A notification is a popup and then it is nothing: one that arrived over a
 * fullscreen window, or while the screens were blanked, was never seen and
 * cannot be gone back to. This is where it can be — the list of what has been
 * notified, drawn from the copy the compositor keeps.
 *
 * The copy is the compositor's rather than this page's, and deliberately: the
 * shell is restarted when it crashes and reloaded when its stylesheet changes,
 * and a history kept here would be lost by both. So this file draws a list it
 * is given and sends back two verbs — forget one, forget all. See
 * `notification.list` in docs/ipc.md.
 *
 * The popups themselves are session.js. They are the same notifications and a
 * different job: one is a thing on screen with a timer, this is a record with
 * no timer at all.
 *
 * One of the ordered scripts that make up the shell; see index.html for the
 * load order and shell.md for what the whole is meant to do.
 */

/* The centre's open/close lifecycle — closing the competing clipboard and
 * launcher first, taking the keyboard on the way up, handing it back on the
 * way down and clearing the overlay rectangle. */
const notificationCentrePicker = createPicker({
  name: 'notifications-centre',
  host: notificationCentreEl,
  isOpen: () => notificationCentreOpen,
  setOpen: (open) => { notificationCentreOpen = open; },
  onOpen: () => {
    /* Asked for on open rather than kept up to date: the compositor sends the
       history whenever it changes anyway, and a centre that is not on screen
       has no use for it. */
    send({ type: 'notification.list' });
    renderNotificationCentre();
    renderNotificationEntries();
  },
  onClose: () => renderNotificationEntries(),
});

/* Open it, or take it down. Bound to Mod4+Shift+m by default, which arrives
 * here as a shell command — the compositor routes the chord, so opening is
 * never a key handler. The bar's bell entry calls the same toggle, so the
 * centre is reachable by pointer as well as by chord. Steering inside it is:
 * the centre takes the keyboard on the way up so that the arrow keys reach the
 * rows rather than the window underneath, and hands it back on the way down.
 * See keys.js. */
function toggleNotificationCentre() {
  notificationCentrePicker.toggle();
}

function closeNotificationCentre() {
  notificationCentrePicker.close();
}

/* Install the entry's click once, wherever the default bar or a `bar_items`
 * override built it; the element can be reused across config changes, so the
 * marker lives on it rather than in a list. Called from bar.js when the entry
 * is built and again from every render so an element that existed before the
 * wiring ran still answers the pointer. */
function installNotificationEntry(el) {
  if (!el || el._notificationsEntryWired) return;
  el._notificationsEntryWired = true;
  if (!el.textContent) el.textContent = '󰂚';
  if (el.type === undefined && el.setAttribute) el.setAttribute('type', 'button');
  el.addEventListener('click', (event) => {
    /* The document's click listener closes pickers that were missed. This
       click asked for the centre, so it must not reach that listener or the
       centre would open and close in one gesture. */
    event?.stopPropagation?.();
    toggleNotificationCentre();
  });
}

function wireNotificationEntry(el) {
  if (!el) return;
  installNotificationEntry(el);
  renderNotificationEntries();
}

function notificationEntryElements() {
  const found = [];
  for (const output of outputs.values()) {
    const el = output?.barEl?.querySelector?.('.notifications-entry');
    if (el && !found.includes(el)) found.push(el);
  }
  return found;
}

/* Draw the entry's label and count from the history the compositor gave us,
 * and mark it while the centre is up. */
function renderNotificationEntries() {
  const count = notificationHistory.length;
  const text = count > 0 ? `󰂚 ${count}` : '󰂚';
  const label = count > 0
    ? `Notifications, ${count} waiting`
    : 'Notifications';
  for (const el of notificationEntryElements()) {
    installNotificationEntry(el);
    if (el.textContent !== text) el.textContent = text;
    if (el.getAttribute?.('aria-label') !== label) el.setAttribute?.('aria-label', label);
    if (el.getAttribute?.('aria-expanded') !== (notificationCentreOpen ? 'true' : 'false')) {
      el.setAttribute?.('aria-expanded', notificationCentreOpen ? 'true' : 'false');
    }
    el.classList?.toggle?.('open', notificationCentreOpen);
  }
}

/* What the compositor last sent. Drawn only if the centre is open — the
 * message arrives on every notification, and redrawing a hidden element would
 * be a composited frame of the whole desktop per message. The bar entry's
 * count is cheap and always kept current. */
function applyNotificationHistory(entries) {
  notificationHistory = Array.isArray(entries) ? entries : [];
  renderNotificationEntries();
  if (notificationCentreOpen) renderNotificationCentre();
}

/* How long ago, in the shortest form that is still true.
 *
 * Seconds are not drawn: a message from eleven seconds ago and one from
 * forty are both "just now" to somebody reading a list. Anything older than a
 * day is a date, because "37h" is arithmetic and "Tue 09:14" is a memory.
 *
 * Zero means the notification carries no stamp — an older compositor, or a
 * test that built one by hand — and draws as nothing rather than as 1970. */
function notificationAge(at, now = Date.now()) {
  if (!at) return '';
  const seconds = Math.max(0, Math.floor(now / 1000) - at);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const when = new Date(at * 1000);
  return when.toLocaleString(undefined, {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/* One row per notification, newest first, which is the order the compositor
 * keeps them in. Rebuilt rather than synced: this is drawn when it opens and
 * when the history changes under it, not on a timer, and fifty rows is nothing
 * to build. */
function renderNotificationCentre() {
  notificationCentreEl.replaceChildren();
  notificationCentreEl.hidden = false;

  /* Over the output being looked at, for the reason renderClipboard gives:
     the shell is one page spanning the whole layout, so a dialog centred in it
     lands between the monitors rather than on one. */
  dockToOutput(notificationCentreEl);

  /* A click inside the dialog stays inside it. A centre is mostly text, so a
     click that missed the dialog is what closes it, and createPickerDialog
     supplies both the modal frame and the stopper. */
  const dialog = createPickerDialog('notification-centre-dialog', 'Notifications');

  const list = document.createElement('div');
  list.className = 'notification-centre-list';
  list.setAttribute('role', 'listbox');
  /* Announced as it changes, because it does so on its own: a notification
     arriving while the centre is open adds a row nobody asked for, and a
     reader that is not told about it goes on reading a list that has moved
     under it. `polite` and not `assertive` — the popup is the interruption,
     this is the record of one. */
  list.setAttribute('aria-live', 'polite');

  if (notificationHistory.length === 0) {
    /* Two reasons for an empty list — nothing has notified, or the record is
       turned off by `notifications.history: 0` — and the shell is not told
       which, so it says the one that is true either way. */
    list.append(createPickerEmpty('notification-centre-empty', 'No notifications.'));
  }

  for (const entry of notificationHistory) {
    list.append(notificationRow(entry));
  }
  dialog.append(list);

  const footer = document.createElement('div');
  footer.className = 'notification-centre-footer';
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.setAttribute('type', 'button');
  clear.className = 'notification-centre-clear';
  clear.textContent = 'Clear all';
  keyNavRowEl(clear);
  clear.addEventListener('click', (e) => {
    e.stopPropagation?.();
    /* No id is "forget everything", the same shape `clipboard.forget` has.
       Nothing is closed by it: the senders were told when their popups went,
       and being tidied out of a list they cannot see is not their business. */
    send({ type: 'notification.forget' });
  });
  footer.append(clear);
  dialog.append(footer);

  notificationCentreEl.append(dialog);

  /* Arrows to choose, Enter for the row's default action where it has one,
     Delete to forget the row, Escape to go. A row's own action buttons are
     not stops of their own: they are a second axis, and a list where Down
     sometimes moves to the next notification and sometimes to the second
     button of this one is a list nobody can predict. Enter takes the default
     action, which is what clicking the row does. */
  bindKeyNav('notifications-centre', dialog, {
    dismiss: closeNotificationCentre,
    remove: (row) => row._keyRemove?.(),
  });

  /* Tell the compositor where the dialog is, so it draws that piece of the
     shell above the windows — see setOverlay's own comment in state.js. The
     dialog alone, not the docking box that spans the output. */
  setOverlay('notifications-centre', dialog);
}

function notificationRow(entry) {
  const row = document.createElement('div');
  row.className = 'notification-centre-row urgency-' + (entry.urgency ?? 1);
  /* Read out as one thing rather than as four fragments. The visible row is
     an application name, an age, a summary and a body in that order, which is
     the order somebody scanning wants; read aloud, the summary is the part
     that says whether the rest is worth hearing, so it comes first. */
  keyNavRowEl(row, [entry.summary, entry.body, entry.app_name,
    notificationAge(entry.at)].filter(Boolean).join(', '));
  /* What Delete does here, written on the element for the reason the
     clipboard's rows give: the list is rebuilt on every message. */
  row._keyRemove = () => send({ type: 'notification.forget', id: entry.id });

  const head = document.createElement('div');
  head.className = 'notification-centre-head';

  const app = document.createElement('span');
  app.className = 'notification-centre-app';
  app.textContent = entry.app_name || 'notification';
  head.append(app);

  const age = document.createElement('span');
  age.className = 'notification-centre-age';
  age.textContent = notificationAge(entry.at);
  head.append(age);

  const forget = document.createElement('button');
  forget.type = 'button';
  forget.setAttribute('type', 'button');
  forget.setAttribute('aria-label', 'Forget notification');
  forget.className = 'notification-centre-forget';
  forget.textContent = '✕';
  forget.addEventListener('click', (e) => {
    e.stopPropagation?.();
    send({ type: 'notification.forget', id: entry.id });
  });
  head.append(forget);
  row.append(head);

  if (entry.summary) {
    const summary = document.createElement('div');
    summary.className = 'notification-centre-summary';
    summary.textContent = entry.summary;
    row.append(summary);
  }
  if (entry.body) {
    const body = document.createElement('div');
    body.className = 'notification-centre-body';
    /* textContent, not innerHTML, for the reason showNotification gives: a
       body is text from an arbitrary program and this is a web page. The
       centre is the worse place to get this wrong, because what is in it was
       written by something that has already stopped running. */
    body.textContent = entry.body;
    row.append(body);
  }

  const actions = (entry.actions ?? []).filter((a) => a.key !== 'default');
  const fallback = (entry.actions ?? []).find((a) => a.key === 'default');

  if (actions.length > 0) {
    const buttons = document.createElement('div');
    buttons.className = 'notification-centre-actions';
    for (const action of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('type', 'button');
      button.textContent = action.label || action.key;
      button.addEventListener('click', (e) => {
        e.stopPropagation?.();
        /* The same message the popup sends. The application is told its
           action was invoked whether the button pressed was on a popup or on
           a row here — from the sender's side there is no difference, and the
           compositor drops an acted-on notification from the history, so the
           row goes with the next `notification.history`. */
        send({ type: 'notification.action', id: entry.id, action: action.key });
      });
      buttons.append(button);
    }
    row.append(buttons);
  }

  /* Clicking the row invokes the default action where there is one, which is
     what clicking the popup does. Where there is none the row does nothing:
     a click that silently threw the message away would be a way to lose the
     thing the centre exists to keep. The dialog stops the event from reaching
     the document click handler that closes pickers, and stopping it here too
     keeps a click on a row from looking like a click that missed the dialog. */
  row.addEventListener('click', (e) => {
    e.stopPropagation?.();
    if (fallback) {
      send({ type: 'notification.action', id: entry.id, action: 'default' });
    }
  });
  if (fallback) row.classList.add('notification-centre-clickable');

  return row;
}

/* ------------------------------------------------------------------------
 * Notification popups
 * --------------------------------------------------------------------- */

/* How long a notification stays when the sender does not say.
 *
 * The specification lets an application pass -1 for "you decide" and 0 for
 * "never expire". Critical notifications are the case that matters: the
 * specification says they must not expire on their own, and an application
 * marking something critical has usually decided it needs an answer. */
const NOTIFICATION_TIMEOUT_MS = 5000;

/* How many popups may be on screen at once.
 *
 * A sender can make one permanent with `urgency: 2` or `timeout: 0`, and
 * nothing else bounds how many it sends, so a spamming client would grow the
 * page's heap and the shell's overlay rectangles without limit. Past this the
 * oldest goes, which is what the notification daemons do. */
const MAX_NOTIFICATION_POPUPS = 8;

/* Which output a notification belongs to — the one showing the window of the
 * app that sent it.
 *
 * The notification names its app, and the shell knows where every window of
 * that app is (an app is a wayland `app_id`, its windows are the `views` that
 * carry it). Its output is the one hosting the workspace that window is on. An
 * app with no window — a daemon, a background service, a notifier run headless
 * — has no output to claim, so the notification lands on the output being
 * looked at, which is where a fallback ought to sit. */
function notificationOutputName(message) {
  const app = String(message.app_name || '').toLowerCase();
  for (const [id, view] of views) {
    if (String(view.app_id || '').toLowerCase() !== app) continue;
    const root = hostOfWorkspace(workspaceOf(id));
    if (root) return root;
  }
  /* The app has no window on screen — a daemon, a headless notifier — so it
     claims no output; the fallback is the one being looked at. */
  return activeOutputName();
}

/* Whether every output is kept quiet at once: the desktop is being recorded.
 * A property of the session, so it cannot be answered per screen. */
function notificationPopupsSuppressedEverywhere() {
  return screencastActive;
}

/* Whether a popup is kept off *one* output.
 *
 * A fullscreen window covers the output showing it and says nothing about the
 * others, which is the scoping every other reader of `fullscreens` uses — the
 * bar hides through `fullscreenOn(output.workspace)`, in the same breath as it
 * asks what that output is showing. Asking the map's size instead made it a
 * session-wide question, so a video taken fullscreen on the second monitor
 * silenced every notification on the first, and the same thing happened to a
 * stale entry left on a workspace nobody was looking at. */
function notificationPopupsSuppressed(output) {
  if (notificationPopupsSuppressedEverywhere()) return true;
  return output ? fullscreenOn(output.workspace) !== null : false;
}

/* Existing popups leave without becoming dismissed or expired. They remain in
 * compositor history, and lifting suppression never has anything to replay.
 *
 * Given an output, only that one's: a fullscreen window covers the corner it is
 * drawn in, and the popups on every other monitor are none of its business.
 * Answering whether anything left is what lets the layout pass call this on
 * every relayout of a covered screen without walking the rectangles for a
 * stack that was already empty. */
function suppressNotificationPopups(output = null) {
  let removed = false;
  for (const group of [...notificationGroups]) {
    if (output && group.output !== output.name) continue;
    for (const record of group.messages) {
      const entry = notifications.get(record.id);
      if (entry) clearTimeout(entry.timer);
      notifications.delete(record.id);
      /* A suppressed toast is forgotten, not dropped: its id leaves the map
         here rather than through `dropNotification`, so the low-battery
         bookkeeping follows it out. */
      if (typeof forgetLowBatteryToast === 'function') forgetLowBatteryToast(record.id);
    }
    group.messages.length = 0;
    clearTimeout(group.fallback);
    group.el.remove();
    notificationGroups.splice(notificationGroups.indexOf(group), 1);
    removed = true;
  }
  if (removed) reportNotificationRect();
  return removed;
}

function setScreencastActive(value) {
  screencastActive = value;
  if (notificationPopupsSuppressedEverywhere()) suppressNotificationPopups();
}

/* ------------------------------------------------------------------------
 * Popup cards
 * --------------------------------------------------------------------- */

/* The cards on screen, oldest first.
 *
 * A card holds one notification, or several repeats of it. A program that
 * fires the same message every few seconds should not cover the corner of the
 * screen once per message, so consecutive notifications from the same app with
 * the same title collapse into one counted card. Nothing else is merged: the
 * compositor's history keeps one entry per notification, and the centre draws
 * one row each.
 *
 * The group is the card; `notifications` maps each message id to the card it is
 * drawn in and to its own expiry timer. "Consecutive" is per output and literal
 * — the card a message joins is the last one drawn on that output — so an
 * unrelated notification in between starts a new card rather than joining a
 * stale one. */
const notificationGroups = [];

/* What makes two notifications the same message for grouping: one app and one
 * title. The app name is compared without case, the same way the output a
 * popup belongs to is resolved. */
function notificationGroupKey(message) {
  return `${String(message.app_name || '').toLowerCase()}\u0000${message.summary || ''}`;
}

function lastNotificationGroupOn(outputName) {
  for (let i = notificationGroups.length - 1; i >= 0; i -= 1) {
    if (notificationGroups[i].output === outputName) return notificationGroups[i];
  }
  return null;
}

/* How long one message stays, from what the sender said. See
 * NOTIFICATION_TIMEOUT_MS for the spec's -1 and 0 and the critical rule. */
function notificationTimeoutMs(message) {
  const timeout = message.timeout;
  const critical = (message.urgency ?? 1) >= 2;
  return timeout > 0 ? timeout
    : (timeout === 0 || critical ? 0 : NOTIFICATION_TIMEOUT_MS);
}

/* Invoke one action on a popup message, at most once. Removing the record
 * locally is not a dismissal or expiry the sender hears about: the action
 * message itself is what tells it, and the compositor broadcasts the close. */
function invokeNotificationAction(record, actionKey) {
  if (!record || record.actionInvoked || !notifications.has(record.id)) return;
  record.actionInvoked = true;
  send({ type: 'notification.action', id: record.id, action: actionKey });
  dropNotification(record.id, false);
}

/* One message inside a card: its body and its own action buttons. */
function notificationItem(record) {
  const item = document.createElement('div');
  item.className = 'notification-item';

  if (record.message.body) {
    const body = document.createElement('div');
    body.className = 'notification-body';
    /* textContent, not innerHTML: a notification body is text from an arbitrary
       program, and the shell is a web page. Rendering it as markup would let
       any application that can send a notification run script in the desktop. */
    body.textContent = record.message.body;
    item.append(body);
  }

  const actions = (record.message.actions ?? []).filter((a) => a.key !== 'default');
  if (actions.length > 0) {
    const row = document.createElement('div');
    row.className = 'notification-actions';
    for (const action of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('type', 'button');
      button.textContent = action.label || action.key;
      button.addEventListener('mousedown', (event) => {
        event.stopPropagation?.();
        invokeNotificationAction(record, action.key);
      });
      /* Swallow the synthesised click too: the press already acted, and the
         click must not reach the document handler that closes open pickers or
         fall through to whatever is behind the popup. */
      button.addEventListener('click', (event) => {
        event.stopPropagation?.();
      });
      row.append(button);
    }
    item.append(row);
  }

  return item;
}

/* Count, toggle and bodies, from the group's messages.
 *
 * Collapsed shows the newest body only: the repeat is what is new, and the
 * older messages are still one row each in the centre. Expanded shows every
 * body with its own message's actions. A card that has fallen back to a single
 * message draws exactly like an ordinary popup. */
function syncNotificationGroup(group) {
  const many = group.messages.length > 1;
  group.countEl.hidden = !many;
  group.countEl.textContent = many ? `${group.messages.length}` : '';
  group.expandEl.hidden = !many;
  group.expandEl.textContent = group.expanded ? 'Show less' : 'Show all';
  group.expandEl.setAttribute('aria-expanded', group.expanded ? 'true' : 'false');

  group.bodies.replaceChildren();
  const records = group.expanded ? group.messages : group.messages.slice(-1);
  for (const record of records) group.bodies.append(notificationItem(record));
}

/* The card itself, built once.
 *
 * A repeat only rewrites the count and the bodies, never the head: an
 * extension's render hook decorates this element, and replacing it would throw
 * that decoration away each time another message joined. */
function buildNotificationGroup(output, message) {
  const el = document.createElement('div');
  el.className = 'notification urgency-' + (message.urgency ?? 1);

  const head = document.createElement('div');
  head.className = 'notification-head';

  const app = document.createElement('span');
  app.className = 'notification-app';
  app.textContent = message.app_name || 'notification';
  head.append(app);

  const countEl = document.createElement('span');
  countEl.className = 'notification-count';
  countEl.hidden = true;
  head.append(countEl);

  const expandEl = document.createElement('button');
  expandEl.type = 'button';
  expandEl.setAttribute('type', 'button');
  expandEl.className = 'notification-close notification-expand';
  expandEl.hidden = true;
  head.append(expandEl);

  const close = document.createElement('button');
  close.type = 'button';
  close.setAttribute('type', 'button');
  close.setAttribute('aria-label', 'Dismiss notification');
  close.className = 'notification-close notification-dismiss';
  close.textContent = '×';
  head.append(close);
  el.append(head);

  if (message.summary) {
    const summary = document.createElement('div');
    summary.className = 'notification-summary';
    summary.textContent = message.summary;
    el.append(summary);
  }

  /* Every body the group holds, one after another. The container is what a
     repeat rewrites; the summary above it is the title all of them share. */
  const bodies = document.createElement('div');
  bodies.className = 'notification-bodies';
  el.append(bodies);

  const group = {
    key: notificationGroupKey(message),
    output: output.name,
    el,
    countEl,
    expandEl,
    bodies,
    messages: [],
    expanded: false,
    fallback: null,
    leaving: false,
  };

  expandEl.addEventListener('mousedown', (event) => {
    event.stopPropagation?.();
    group.expanded = !group.expanded;
    syncNotificationGroup(group);
    reportNotificationRect();
  });
  expandEl.addEventListener('click', (event) => {
    event.stopPropagation?.();
  });

  close.addEventListener('mousedown', (event) => {
    event.stopPropagation?.();
    dismissNotificationGroup(group);
  });
  close.addEventListener('click', (event) => {
    event.stopPropagation?.();
  });

  /* Clicking the card does what clicking a popup always did: the newest
     message's default action, or dismiss. Dismiss here means the whole group —
     a count is a claim that these are one thing, and closing one of five from
     the card would leave the other four with no way off the screen but the
     close button. The click is swallowed so a press on a popup never reaches
     the document handler that closes open pickers underneath it. */
  el.addEventListener('mousedown', (event) => {
    event.stopPropagation?.();
    const latest = group.messages[group.messages.length - 1];
    if (!latest) return;
    const fallback = (latest.message.actions ?? [])
      .find((a) => a.key === 'default');
    if (fallback) {
      invokeNotificationAction(latest, 'default');
    } else {
      dismissNotificationGroup(group);
    }
  });
  el.addEventListener('click', (event) => {
    event.stopPropagation?.();
  });

  return group;
}

/* Register a message in a card, with its own expiry timer. */
function addNotificationToGroup(group, message) {
  const existing = notifications.get(message.id);
  if (existing) clearTimeout(existing.timer);
  group.messages.push({ id: message.id, message });
  const ms = notificationTimeoutMs(message);
  notifications.set(message.id, {
    group,
    timer: ms > 0
      ? setTimeout(() => dropNotification(message.id, true), ms)
      : null,
  });
  syncNotificationGroup(group);
  reportNotificationRect();
}

/* Take a card off the screen for good, once.
 *
 * `immediate` skips the exit tween for the reason a cap eviction always has:
 * a sender can arrive faster than an exit tween finishes, and the element and
 * its timer must not outlive the account that justified them. */
function retireNotificationGroup(group, immediate = false) {
  if (group.leaving) return;
  group.leaving = true;
  const at = notificationGroups.indexOf(group);
  if (at >= 0) notificationGroups.splice(at, 1);

  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    clearTimeout(group.fallback);
    group.el.remove();
    reportNotificationRect();
  };
  if (immediate) {
    remove();
  } else {
    /* The exit is a tween, and a tween runs on animation frames — which stop
       while the screens are off, because a client that is not being invited to
       draw is not drawing. A notification dismissed as the monitor goes to
       sleep has its removal frozen part way through, and what comes back with
       the screen is an element nothing on it accounts for: the strip still has
       a child, so the compositor is still told to draw that rectangle of shell
       over the windows, and no click and no timer will ever take it away.
       setTimeout is not on the animation clock, so this is the one that
       lands. */
    clearTimeout(group.fallback);
    group.fallback = setTimeout(remove, NOTIFICATION_EXIT_FALLBACK_MS);
    animateNotificationOut(group.el, remove);
  }
  reportNotificationRect();
}

/* Whether an id names a notification the compositor owns, as opposed to a
 * shell-local toast (bar.js counts the low-battery warnings down from -1).
 * The wire fields are `u32` (`notification.dismiss`/`notification.expire` in
 * request.rs), so a negative id cannot be sent back at all — serde refuses
 * it rather than delivering it to nobody. A shell toast is dropped locally
 * only: it was never the compositor's to close, and there is no sender to
 * tell. The local removal happens either way, before this is asked. */
function isCompositorNotificationId(id) {
  return typeof id === 'number' && Number.isInteger(id) && id >= 0;
}

/* Close every message in a card, telling each sender it was dismissed. The
 * card itself leaves once. */
function dismissNotificationGroup(group) {
  const ids = group.messages.map((record) => record.id);
  for (const record of group.messages) {
    const entry = notifications.get(record.id);
    if (entry) clearTimeout(entry.timer);
    notifications.delete(record.id);
    /* The same bookkeeping as `dropNotification`: a low-battery toast
       dismissed by hand leaves its card whole here, not message by message,
       so its remembered id is forgotten here too. */
    if (typeof forgetLowBatteryToast === 'function') forgetLowBatteryToast(record.id);
  }
  group.messages.length = 0;
  retireNotificationGroup(group);
  for (const id of ids) {
    if (isCompositorNotificationId(id)) send({ type: 'notification.dismiss', id });
  }
}

function showNotification(message) {
  dropNotification(message.id, false);

  /* A notification is drawn over the output its source window is on, not over
     some global one — a message from an app sitting on the left monitor
     belongs in that monitor's corner, not the right one's. Resolved by the
     app that sent it; a notification from an app with no window (a daemon,
     a background service) falls back to the output being looked at.

     Resolved before the gate is asked, because which screen this lands on is
     what decides whether anything covers it. */
  const output = outputs.get(notificationOutputName(message))
    ?? [...outputs.values()][0];
  if (notificationPopupsSuppressed(output)) return;

  const hostEl = output?.notificationsEl;
  if (!hostEl) return; // no outputs yet; a later layout will not replay this

  /* A notification extension may keep this popup off screen. The notification
     still reaches the centre and the history — only the popup is filtered. A
     throw is contained and the popup shows, so a bad filter cannot silence the
     desktop. A filtered repeat never joins a card: the filter answered about
     this message, and a count that included a message nobody was shown would
     be a lie. */
  const notifExt = typeof activeNotificationDescriptor === 'function'
    ? activeNotificationDescriptor() : null;
  if (notifExt && typeof notifExt.filter === 'function') {
    let show = true;
    try {
      show = notifExt.filter(message) !== false;
    } catch (error) {
      console.error(`notification extension filter: ${error?.message ?? error}`);
    }
    if (!show) return;
  }

  /* The cap counts messages, not cards, and eviction runs before this one
     joins a card: an eviction can empty a card and take it off the screen, and
     joining a card that is no longer there would draw a message nobody can
     see. */
  while (notifications.size >= MAX_NOTIFICATION_POPUPS) {
    const oldest = notifications.keys().next().value;
    if (oldest === undefined) break;
    dropNotification(oldest, true, true);
  }

  const key = notificationGroupKey(message);
  let group = lastNotificationGroupOn(output.name);
  if (!group || group.key !== key) {
    group = buildNotificationGroup(output, message);
    notificationGroups.push(group);
    hostEl.append(group.el);
    animateNotificationIn(group.el);
  }
  addNotificationToGroup(group, message);

  /* A notification extension may decorate the popup the shell built — add a
     badge, recolour it, attach its own controls. It is handed the element and
     the notification; a throw leaves the default popup intact rather than
     taking the notification down with it. A grouped notification is handed the
     card it joined: every message is offered to the hook, and what it added on
     an earlier one is still on the element because a repeat only rewrites the
     bodies. */
  if (notifExt && typeof notifExt.render === 'function') {
    try {
      notifExt.render({ notification: message, el: group.el });
    } catch (error) {
      console.error(`notification extension render: ${error?.message ?? error}`);
    }
  }
}

/* Remove one message. `expired` distinguishes a timer running out from a user
 * acting, because the sending application is told which happened.
 *
 * A grouped message leaves its card, not the screen: the count drops by one and
 * the card goes when the last message in it has. Only then is the card's exit
 * animated, and only once. */
function dropNotification(id, expired, immediate = false) {
  const entry = notifications.get(id);
  if (!entry) return;

  clearTimeout(entry.timer);
  /* Dropped from the map now, so a second dismissal, a late expiry and a
     replacement arriving under the same id all find this message already
     gone. */
  notifications.delete(id);

  /* The low-battery toast is bar.js's own card in this same map (see
     `lowBatteryToastIds` there): when it leaves by any route other than
     recovery — the user dismissing it, suppression, or the popup cap — its
     remembered id goes too, so a later recovery does not drop a ghost.
     Guarded like the cross-file lookups in bar.js: notifications.js loads
     after it, so the lookup is at call time and a shell drawn without it
     still shows notifications. */
  if (typeof forgetLowBatteryToast === 'function') forgetLowBatteryToast(id);

  const group = entry.group;
  const at = group ? group.messages.findIndex((record) => record.id === id) : -1;
  if (group && at >= 0) group.messages.splice(at, 1);

  if (group && group.messages.length === 0) {
    retireNotificationGroup(group, immediate);
  } else if (group) {
    syncNotificationGroup(group);
    reportNotificationRect();
  }

  if (expired && isCompositorNotificationId(id)) {
    send({ type: 'notification.expire', id });
  }
}

/* How long an exit animation is given before it is finished by hand. Well past
 * the two tweens it is made of (`--anim` twice, so under half a second), and
 * short enough that a stuck notification is a blink rather than something the
 * user has to live with. */
const NOTIFICATION_EXIT_FALLBACK_MS = 2000;

/* A monitor went away with notifications still on it.
 *
 * Their elements went with its half of the desktop, and the rectangle the
 * compositor was given for that strip is cleared by dropOverlaysForOutput —
 * but the notifications themselves are still open as far as the applications
 * that sent them are concerned, and a message does not stop mattering because
 * a screen went to sleep. So they move to a screen that is still there, timers
 * and all, rather than being thrown away.
 *
 * With no screen left there is nowhere to move them to. They end as dismissed,
 * which is what the sender is told, because the alternative is a notification
 * this shell will never draw again and never close. */
function rehomeNotifications(gone) {
  const host = [...outputs.values()][0] ?? null;

  for (const group of [...notificationGroups]) {
    if (group.output !== gone) continue;
    if (!host) {
      for (const record of group.messages) {
        const entry = notifications.get(record.id);
        if (entry) clearTimeout(entry.timer);
        notifications.delete(record.id);
        /* As in `dismissNotificationGroup`: this removal feeds no
           `dropNotification`, so the low-battery id is forgotten here too. */
        if (typeof forgetLowBatteryToast === 'function') forgetLowBatteryToast(record.id);
        if (isCompositorNotificationId(record.id)) {
          send({ type: 'notification.dismiss', id: record.id });
        }
      }
      group.messages.length = 0;
      clearTimeout(group.fallback);
      group.el.remove();
      notificationGroups.splice(notificationGroups.indexOf(group), 1);
      continue;
    }
    group.output = host.name;
    host.notificationsEl.append(group.el);
  }
  reportNotificationRect();
}

/* Where the notifications are, so the compositor can draw them above the
   windows. One rectangle per popup rather than one around the column: the
   column has a gap between cards and no background of its own, so its
   rectangle includes the gaps — and the page's pixels there are the desktop's
   wallpaper, which the compositor would then draw in front of the window the
   column is over. That is the band of wallpaper seen between notifications.
   Nothing when a container is empty: the element is still there, and a
   rectangle of empty shell drawn over a window would be a hole in it.
   Reported per output, because a notification now lives in the corner of the
   output it came from — a single rectangle would put every one of them over
   one screen.
   One that is animating away still counts as being there: it is still a child
   of the container until removal, which is what keeps its card composited for
   the length of its own exit, and its collapse is what its rectangle follows. */
function reportNotificationRect() {
  for (const [name, output] of outputs) {
    setOverlay(`notifications:${name}`, [...output.notificationsEl.children]);
  }
}
