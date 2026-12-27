/* SPDX-License-Identifier: MIT
 *
 * Commands from the compositor, and the inbound message loop.
 *
 * Loaded last: the bottom of this file asks the compositor for the state the
 * shell starts from, and everything that handles the answer has to exist by
 * then.
 *
 * One of the ordered scripts that make up the shell; see index.html for the
 * load order and shell.md for what the whole is meant to do.
 */
/* ------------------------------------------------------------------------
 * Commands forwarded from the compositor
 * --------------------------------------------------------------------- */

/* One word quoted for /bin/sh.
 *
 * A URL interpolated into a shell line has to be quoted for the shell and not
 * for JSON: JSON.stringify leaves `$`, backticks and backslashes alone, and
 * `$(...)` is expanded inside double quotes. Single quotes are the one quoting
 * the shell cannot misread; a quote inside is closed, escaped and reopened.
 * Embedded NUL bytes are stripped first: `/bin/sh -c` truncates its command at
 * the first NUL, which could cut off the closing quote. */
function shQuote(word) {
  return `'${String(word).replace(/\u0000/g, '').replace(/'/g, "'\\''")}'`;
}

/* Strict numeric coercion for compositor arguments.
 *
 * Number('') is 0, Number(null) is 0, Number(false) is 0 and Number(true) is
 * 1, so bare Number() lets a malformed or omitted argument masquerade as
 * workspace 0 or a zero delta, and it also accepts fractional IDs. A string
 * must be a non-empty decimal number; a number must already be finite.
 * Anything else yields null. */
function parseStrictNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length === 0) return null;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function parseStrictInt(value) {
  const n = parseStrictNumber(value);
  return n !== null && Number.isInteger(n) ? n : null;
}

function handleShellCommand(command, args) {
  const arg = args[0];

  switch (command) {
    case 'workspace.switch': {
      const workspace = parseStrictInt(arg);
      clearSelection();
      if (workspace !== null) switchWorkspace(activeOutputName(), workspace);
      break;
    }
    case 'workspace.back':
      clearSelection();
      workspaceBack(activeOutputName());
      break;
    case 'workspace.next':
      clearSelection();
      stepWorkspace(activeOutputName(), 1);
      break;
    case 'workspace.prev':
      clearSelection();
      stepWorkspace(activeOutputName(), -1);
      break;
    case 'workspace.move': {
      const workspace = parseStrictInt(arg);
      if (workspace !== null) moveToWorkspace(workspace);
      break;
    }
    case 'window.fullscreen':
      toggleFullscreen();
      break;
    case 'window.maximized':
      toggleMaximized();
      break;
    case 'window.minimized':
      toggleMinimized();
      break;
    case 'window.pseudotile.toggle':
      togglePseudotile(focusedId);
      break;
    /* The default special, by the name every config and chord already uses. */
    case 'scratchpad.toggle':
      toggleSpecial('scratchpad', arg || null);
      break;
    case 'scratchpad.move':
      moveToSpecial('scratchpad');
      break;
    /* A named special — Hyprland's `special:NAME`. `toggle` shows it as an
       overlay on the active output or hides it again; `move` sends the focused
       window there, where it starts hidden like the scratchpad. */
    case 'special.toggle':
      if (arg) toggleSpecial(arg, null);
      break;
    case 'special.move':
      if (arg) moveToSpecial(arg);
      break;
    case 'window.pin.toggle':
      togglePinned();
      break;
    case 'window.focus_parent':
      focusParent();
      break;
    case 'rule.toggle': {
      const name = arg;
      if (!name) break;
      if (disabledRuleNames.has(name)) {
        disabledRuleNames.delete(name);
      } else {
        disabledRuleNames.add(name);
      }
      reapplyWindowRules();
      break;
    }
    case 'rule.enable': {
      const name = arg;
      if (!name) break;
      disabledRuleNames.delete(name);
      reapplyWindowRules();
      break;
    }
    case 'rule.disable': {
      const name = arg;
      if (!name) break;
      disabledRuleNames.add(name);
      reapplyWindowRules();
      break;
    }
    case 'window.move': {
      if (focusedId == null && selectedIds.size === 0) break;

      if (selectedIds.size > 0) {
        if (!scrollMoveSelected(arg) && focusedId != null) {
          moveViewToOutput(focusedId, arg);
        }
      } else if (focusedId != null) {
        if (!scrollMove(arg, focusedId)) {
          moveViewToOutput(focusedId, arg);
        }
      }
      break;
    }
    /* Switch to or cycle layout presentation (built-in scrolling or a
       registered layout extension). */
    case 'layout.model': {
      const workspace = activeWorkspace();
      const current = layoutModeOf(workspace);
      const next = LAYOUT_MODES.includes(arg)
        ? arg
        : LAYOUT_MODES[(LAYOUT_MODES.indexOf(current) + 1) % LAYOUT_MODES.length];
      if (next !== current) {
        setWorkspaceRuntime(workspace, 'layout', next);
        clearSelection();
        normaliseForLayout(workspace);
        relayoutAll();
      }
      break;
    }
    case 'clipboard':
      toggleClipboard();
      break;
    /* The launcher. Bound to Mod4+d by default — the shell verb rather than
       an exec, for the reason the clipboard picker is one: the compositor
       keeps the list and the page draws it. */
    case 'launcher':
      toggleLauncher();
      break;
    /* The notification centre — what was notified while nobody was looking.
       A shell verb rather than a compositor action for the same reason the
       clipboard picker is one: the compositor keeps the list, the page draws
       it. */
    case 'notifications':
      toggleNotificationCentre();
      break;

    case 'bar.toggle':
      toggleBar();
      break;
    case 'window.fullscreen.set': {
      /* A client asked to go fullscreen itself, e.g. a video player. */
      const id = parseStrictInt(args[0]);
      const on = args[1] === '1';
      if (id !== null && views.has(id)) {
        if (isFullscreen(id) === on) break;
        /* The client asked for this itself, so it already knows — just lay it
         * out, without echoing the state back and starting a loop. */
        const workspace = workspaceOf(id);
        if (on) {
          const previous = workspace !== null ? (fullscreens.get(workspace) ?? null) : null;
          if (workspace !== null) fullscreens.set(workspace, id);
          if (previous !== null && previous !== id) {
            send({ type: 'view.fullscreen', id: previous, fullscreen: false });
          }
          /* The window may still be mid-flip — a moment-old window sliding to
           * its place. Its transform would keep the pump feeding the client a
           * moving rectangle while the fullscreen handshake is in progress,
           * which wine reads as the request being refused. Clear the transform
           * now without reporting the pre-fullscreen rectangle; relayoutAll()
           * applies `.fullscreen` and `.has-fullscreen`, and reportGeometry()
           * right after sends the settled output rectangle immediately. */
          cancelFlip(id, false);
        } else {
          /* By id rather than by the workspace asked for here: a player that
           * exits fullscreen after moving is recorded against the workspace it
           * went fullscreen on, and looking only where it is now leaves the
           * claim behind on the screen that has to stop honouring it. What the
           * cover does to the popups is the layout pass's to answer, below. */
          forgetFullscreen(id);
        }
        relayoutAll();
        if (on) reportGeometry(id);
      }
      break;
    }
    case 'window.maximized.set': {
      const id = parseStrictInt(args[0]);
      if (id !== null) setMaximized(id, args[1] === '1', false);
      break;
    }
    case 'window.minimized.set': {
      const id = parseStrictInt(args[0]);
      if (id !== null) setMinimized(id, args[1] === '1', false);
      break;
    }
    case 'window.floating.set': {
      const id = parseStrictInt(args[0]);
      const on = args[1] === '1';
      if (id !== null && views.has(id) && !isFullscreen(id) && !isMaximized(id)
          && isFloating(id) !== on) {
        setFloating(id, on);
        reapplyWindowRule(id);
      }
      break;
    }
    case 'layout.resize.delta': {
      const id = parseStrictInt(args[0]);
      const dx = parseStrictNumber(args[1]);
      const dy = parseStrictNumber(args[2]);
      if (id !== null && dx !== null && dy !== null) {
        resizeByDelta(id, dx, dy, args[3]);
      }
      break;
    }
    case 'layout.move.delta': {
      const id = parseStrictInt(args[0]);
      const dx = parseStrictNumber(args[1]);
      const dy = parseStrictNumber(args[2]);
      if (id !== null && dx !== null && dy !== null) {
        moveByDelta(id, dx, dy);
      }
      break;
    }

    /* The button that was driving an active drag came up. Nothing moves;
       what ends is the gesture, and with it the coalescing and the suppressed
       animations. */
    case 'layout.drag.end':
      endGesture();
      break;
    case 'layout.float.toggle':
      toggleFloating(focusedId);
      break;

    /* A column scrolled off the strip is reported as not on screen, so the
       shell walks the strip's focus order rather than only what is visible. */
    case 'layout.focus':
      clearSelection();
      scrollFocus(arg);
      break;
    case 'layout.consume':
      consumeWindow();
      break;
    case 'layout.expel':
      expelWindow();
      break;
    case 'layout.column.width':
      cycleColumnWidth();
      break;
    case 'layout.column.height':
      cycleWindowHeight();
      break;

    case 'output.hdr':
      /* No state of its own: the compositor owns whether an output is in HDR,
         and toggling is asking it to flip whatever it currently has. */
      send({ type: 'output.hdr', name: activeOutputName() });
      break;
    case 'workspace.step': {
      const step = parseStrictInt(arg);
      clearSelection();
      if (step !== null) stepWorkspaceOnActive(step);
      break;
    }
    case 'mode.changed':
      currentMode = typeof arg === 'string' && arg.length > 0 ? arg : 'default';
      renderBars();
      break;
    case 'output.focus':
      focusOutputDirection(arg);
      break;
    default:
      console.warn('unknown shell command:', command, args);
  }
}

/* ------------------------------------------------------------------------
 * Inbound message checks
 *
 * The compositor is a peer on the other end of a socket, not this page: a
 * message can arrive that the shell's protocol model never described. None of
 * it may take the desktop down with it.
 *
 *  - A type the shell does not handle is ignored; `sanitizeInbound` passes it
 *    straight through and `dispatchViewport` drops what it does not know.
 *  - A handled type whose members are missing or of the wrong JSON type is
 *    dropped, before dispatch and before the queue, so a bad message cannot
 *    be replayed later either.
 *  - A number is snapped into the range it can mean. Identities are the
 *    exception: rounding 7.4 onto window 7 would address a different window,
 *    so an id that is not whole is refused rather than rounded.
 * --------------------------------------------------------------------- */

/* 1 MiB is two 8K-wide screens: the bound for every coordinate off the wire. */
const MAX_INBOUND_PX = 1 << 20;

/* Cap for `session.restore.state`, matching the compositor's own state-file
   cap. A restore is parsed as JSON here, so an unbounded string is a way for
   a peer to make the page allocate and parse arbitrarily much data. */
const MAX_SESSION_BYTES = 1 << 20;

/* Length caps for fields of a notification, matching the notification
   service (apps/artery/services/notification.blood). */
const MAX_INBOUND_NOTIFICATION_APP_NAME = 256;
const MAX_INBOUND_NOTIFICATION_SUMMARY = 1024;
const MAX_INBOUND_NOTIFICATION_BODY = 16384;
const MAX_INBOUND_NOTIFICATION_ICON = 2048;
const MAX_INBOUND_NOTIFICATION_TIMEOUT_MS = 0x7fffffff;

/* Caps for status mounts and the tray, matching services/tray.blood. */
const MAX_INBOUND_STATUS_MOUNTS = 256;
const MAX_INBOUND_MOUNT_PATH = 4096;
const MAX_INBOUND_TRAY_ITEMS = 256;
const MAX_INBOUND_TRAY_ID = 1024;
const MAX_INBOUND_TRAY_TITLE = 1024;
const MAX_INBOUND_TRAY_TOOLTIP = 4096;
const MAX_INBOUND_TRAY_ICON_BYTES = 4 * 1024 * 1024;
const MAX_INBOUND_TRAY_MENU_DEPTH = 16;
const MAX_INBOUND_TRAY_MENU_ITEMS = 512;
const TRAY_ITEM_STATUSES = new Set(['active', 'passive', 'needs-attention']);

/* A finite number test shared by the telemetry and tray sanitizers. */
function inboundFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/* A wire string for a text field: wrong types read as absent rather than
   reaching textContent / keyNavRowEl as something they did not expect, and
   overlong values are truncated to the field's documented cap. */
function inboundBoundedText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

/* UTF-8 byte length with an early exit once the cap is crossed. */
function inboundUtf8BytesWithin(str, maxBytes) {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length
        && str.charCodeAt(i + 1) >= 0xdc00 && str.charCodeAt(i + 1) <= 0xdfff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return false;
  }
  return true;
}

/* A u32 identity, or null. Never rounded; see above. */
function inboundId(value) {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= 0 && value <= 0xffffffff ? value : null;
}

/* A signed identity the shell's own maps can hold: the same whole-number
   rule, bounded at a u32's magnitude. The shell's own toasts use negative ids
   so they never collide with compositor ids, which start at 1. */
function inboundSignedId(value) {
  return typeof value === 'number' && Number.isInteger(value)
    && Math.abs(value) <= 0xffffffff ? value : null;
}

/* A whole number in [min, max], or null when it is not a number at all. */
function inboundAmount(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/* One notification's `actions`: a non-array reads as none; rows without a
   string `key` are dropped and `label` is typed. A notification's `urgency`
   is snapped into 0..2 (only those have styling; >= 2 never expires, so 255
   was a permanent, unstyled popup). Non-objects are refused. */
function inboundNotificationActions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((action) => action && typeof action === 'object'
      && !Array.isArray(action) && typeof action.key === 'string')
    .map((action) => ({
      ...action,
      label: typeof action.label === 'string' ? action.label : '',
    }));
}

/* One notification as its readers may see it: `urgency` snapped into the
   three values that mean something (0 low, 1 normal, 2 critical — the only
   ones with styling, and anything at or above 2 never expires, so 255 was a
   permanent, unstyled popup), `actions` rebuilt row by row, text fields
   bounded to the notification service's own caps, and `timeout` accepted only
   as a finite non-negative number in the signed-i32 range. A notification
   that is not an object at all is not one the page can draw. */
function inboundNotification(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const urgency = inboundAmount(value.urgency, 0, 2);
  const out = {
    ...value,
    urgency: urgency === null ? 1 : urgency,
    actions: inboundNotificationActions(value.actions),
  };
  if (Object.hasOwn(value, 'app_name')) {
    out.app_name = inboundBoundedText(value.app_name,
      MAX_INBOUND_NOTIFICATION_APP_NAME);
  }
  if (Object.hasOwn(value, 'summary')) {
    out.summary = inboundBoundedText(value.summary,
      MAX_INBOUND_NOTIFICATION_SUMMARY);
  }
  if (Object.hasOwn(value, 'body')) {
    out.body = inboundBoundedText(value.body, MAX_INBOUND_NOTIFICATION_BODY);
  }
  if (Object.hasOwn(value, 'icon')) {
    out.icon = inboundBoundedText(value.icon, MAX_INBOUND_NOTIFICATION_ICON);
  }
  if (Object.hasOwn(value, 'timeout')) {
    if (typeof value.timeout === 'number' && Number.isFinite(value.timeout)
        && value.timeout >= 0) {
      out.timeout = Math.min(MAX_INBOUND_NOTIFICATION_TIMEOUT_MS,
        Math.round(value.timeout));
    } else {
      delete out.timeout;
    }
  }
  return out;
}

/* One tray item from `tray.update`, rebuilt to the fields the bar reads. Every
   string is bounded and `status` is restricted to the three StatusNotifier
   values, so an item cannot inject classes or carry an unbounded payload. */
function inboundTrayItem(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.id !== 'string' || value.id.length === 0
      || value.id.length > MAX_INBOUND_TRAY_ID) return null;
  if (typeof value.icon !== 'string'
      || value.icon.length > MAX_INBOUND_TRAY_ICON_BYTES) return null;
  if (typeof value.title !== 'string'
      || value.title.length > MAX_INBOUND_TRAY_TITLE) return null;
  if (typeof value.tooltip !== 'string'
      || value.tooltip.length > MAX_INBOUND_TRAY_TOOLTIP) return null;
  if (typeof value.status !== 'string' || !TRAY_ITEM_STATUSES.has(value.status)) {
    return null;
  }
  return {
    id: value.id,
    title: value.title,
    status: value.status,
    icon: value.icon,
    tooltip: value.tooltip,
    is_menu: value.is_menu === true,
    has_menu: value.has_menu === true,
  };
}

/* One tray menu row and its subtree, with the same depth/node bounds the
   compositor's dbusmenu parser enforces. Malformed rows are dropped; a
   non-array `children` is not a subtree. */
function inboundTrayMenuRow(value, depth, budget) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (budget.nodes >= MAX_INBOUND_TRAY_MENU_ITEMS) return null;
  const idValid = (inboundFiniteNumber(value.id) && Number.isInteger(value.id))
    || (typeof value.id === 'string' && value.id.length > 0
      && value.id.length <= MAX_INBOUND_TRAY_ID);
  if (!idValid) return null;
  budget.nodes += 1;
  const row = {
    id: value.id,
    label: inboundBoundedText(value.label, MAX_INBOUND_TRAY_TITLE),
    kind: value.kind === 'separator' ? 'separator' : 'standard',
    enabled: value.enabled === true,
    toggle: value.toggle === 'checkmark' || value.toggle === 'radio'
      ? value.toggle : null,
    checked: value.checked === true,
    icon: typeof value.icon === 'string'
      ? value.icon.slice(0, MAX_INBOUND_TRAY_ICON_BYTES) : '',
  };
  if (Array.isArray(value.children) && value.children.length > 0
      && depth < MAX_INBOUND_TRAY_MENU_DEPTH) {
    const children = [];
    for (const child of value.children) {
      if (budget.nodes >= MAX_INBOUND_TRAY_MENU_ITEMS) break;
      const clean = inboundTrayMenuRow(child, depth + 1, budget);
      if (clean !== null) children.push(clean);
    }
    if (children.length > 0) row.children = children;
  }
  return row;
}

/* Field cleaners: return the stored value, or null when unusable. Optional
   members skip null/undefined before the cleaner; required ones must pass. */
const INBOUND_STR = (v) => (typeof v === 'string' ? v : null);
const INBOUND_NONEMPTY = (v) => (typeof v === 'string' && v !== '' ? v : null);
const INBOUND_ARR = (v) => (Array.isArray(v) ? v : null);
const INBOUND_OBJ = (v) => (v !== null && typeof v === 'object'
  && !Array.isArray(v) ? v : null);
const INBOUND_AMOUNT = (lo, hi) => (v) => inboundAmount(v, lo, hi);
const INBOUND_PX = INBOUND_AMOUNT(0, MAX_INBOUND_PX);
const INBOUND_POS = INBOUND_AMOUNT(-MAX_INBOUND_PX, MAX_INBOUND_PX);
const INBOUND_GEN = INBOUND_AMOUNT(0, Number.MAX_SAFE_INTEGER);
/* Numeric workspace references must be real workspace ids (state.js
   `validWorkspaceId`: 1..0xffffffff, never 0 or a fraction), and string
   references bounded so a peer cannot hand the parser an unbounded id. */
const INBOUND_WS_REF = (v) => {
  if (typeof v === 'string') return v.length > 0 && v.length <= 128 ? v : null;
  return typeof v === 'number' && Number.isInteger(v) && v >= 1
    && v <= 0xffffffff ? v : null;
};
const INBOUND_ARGS = (v) => {
  if (!Array.isArray(v)) return null;
  const args = v.filter((a) => typeof a === 'string'
    || (typeof a === 'number' && Number.isFinite(a))
    || typeof a === 'boolean');
  return args.length === v.length ? args : null;
};
const INBOUND_SESSION_STATE = (v) => (typeof v === 'string'
  && v.length <= MAX_SESSION_BYTES
  && inboundUtf8BytesWithin(v, MAX_SESSION_BYTES) ? v : null);
const INBOUND_TRAY_ID = (v) => (typeof v === 'string' && v.length > 0
  && v.length <= MAX_INBOUND_TRAY_ID ? v : null);

/* Whole-message post-cleaners for composite payloads whose members are
   bounded together (telemetry rows, tray snapshots, menu trees). They run
   after the per-field passes and return the cleaned message or null. */
function cleanStatusUpdate(out) {
  for (const field of ['cpu', 'memory', 'load', 'disk_free', 'disk_total',
    'net_rx', 'net_tx', 'volume', 'mic_volume', 'brightness']) {
    if (!Object.hasOwn(out, field)) continue;
    if (!inboundFiniteNumber(out[field])) delete out[field];
  }
  if (out.mounts === undefined || out.mounts === null) {
    delete out.mounts;
  } else if (!Array.isArray(out.mounts)
      || out.mounts.length > MAX_INBOUND_STATUS_MOUNTS) {
    return null;
  } else {
    out.mounts = out.mounts
      .filter((mount) => mount && typeof mount === 'object'
        && !Array.isArray(mount)
        && typeof mount.path === 'string'
        && mount.path.length > 0
        && mount.path.length <= MAX_INBOUND_MOUNT_PATH
        && inboundFiniteNumber(mount.total)
        && inboundFiniteNumber(mount.free))
      .map((mount) => ({ ...mount }));
  }
  return out;
}

function cleanTrayUpdate(out) {
  const rawItems = Array.isArray(out.items) ? out.items : [];
  const items = [];
  for (const item of rawItems.slice(0, MAX_INBOUND_TRAY_ITEMS)) {
    const clean = inboundTrayItem(item);
    if (clean !== null) items.push(clean);
  }
  out.items = items;
  return out;
}

function cleanTrayMenu(out) {
  const budget = { nodes: 0 };
  const rawItems = Array.isArray(out.items) ? out.items : [];
  const items = [];
  for (const raw of rawItems) {
    if (budget.nodes >= MAX_INBOUND_TRAY_MENU_ITEMS) break;
    const row = inboundTrayMenuRow(raw, 0, budget);
    if (row !== null) items.push(row);
  }
  out.items = items;
  return out;
}

/* Per-type field schema. `id` is 'u32' or 'signed'; `idNullable` lets an
   absent id through (`view.focused`). `default` fills missing members with a
   fresh value; `required`/`optional`/`clamp` act on one member each; `drop`
   snaps or removes size members; `ref`/`ids` check id references; `rows`
   rebuilds list entries; `notification` cleans the whole message; `post`
   runs a final whole-message cleaner. */
const INBOUND_SCHEMA = {
  'view.added': { id: 'u32', optional: { title: INBOUND_STR, app_id: INBOUND_STR, output: INBOUND_STR, tag: INBOUND_STR, content: INBOUND_STR }, drop: ['width', 'height', 'min_width', 'min_height'], ref: ['parent'], ids: ['ancestors'] },
  'view.removed': { id: 'u32' },
  'notification.close': { id: 'signed' },
  'view.focused': { id: 'u32', idNullable: true },
  'view.props': { id: 'u32', optional: { title: INBOUND_STR, app_id: INBOUND_STR, tag: INBOUND_STR, icon: INBOUND_STR, content: INBOUND_STR } },
  'view.parent': { id: 'u32', ref: ['parent'] },
  'view.configured': { id: 'u32', required: { width: INBOUND_PX, height: INBOUND_PX } },
  'notification.add': { id: 'u32', notification: true },
  'output.layout': { required: { outputs: INBOUND_ARR } },
  'workspace.request': { required: { action: INBOUND_NONEMPTY }, optional: { id: INBOUND_WS_REF, name: INBOUND_STR, output: INBOUND_STR } },
  'status.update': { optional: { osd: INBOUND_STR }, post: cleanStatusUpdate },
  'clipboard.history': { optional: { entries: INBOUND_ARR } },
  'notification.history': { optional: { entries: INBOUND_ARR }, rows: { entries: inboundNotification } },
  'launcher.list': { optional: { apps: INBOUND_ARR }, clamp: { generation: INBOUND_GEN } },
  'tray.update': { optional: { items: INBOUND_ARR }, post: cleanTrayUpdate },
  'tray.menu': { required: { id: INBOUND_TRAY_ID }, optional: { items: INBOUND_ARR }, clamp: { x: INBOUND_POS, y: INBOUND_POS }, post: cleanTrayMenu },
  'session.restore': { required: { state: INBOUND_SESSION_STATE } },
  'session.lock': { required: { generation: INBOUND_GEN }, optional: { message: INBOUND_STR } },
  'session.lock.error': { required: { generation: INBOUND_GEN }, optional: { message: INBOUND_STR } },
  'shell.command': { required: { command: INBOUND_NONEMPTY }, default: { args: () => [] }, optional: { args: INBOUND_ARGS } },
  /* `typeof [] === 'object'`, so player needs INBOUND_OBJ rather than a bare type check. */
  'mpris.update': { optional: { player: INBOUND_OBJ } },
};

/* The message as the handlers may see it, or null when it is not one the page
 * can act on. A type this does not name is passed straight through: whether
 * the shell handles it is the dispatch's question, and the dispatch ignores
 * what it does not know. */
function sanitizeInbound(message) {
  const schema = INBOUND_SCHEMA[message.type];
  if (!schema) return message;
  if (schema.idNullable && (message.id === undefined || message.id === null)) {
    return message;
  }
  let id = null;
  if (schema.id) {
    id = schema.id === 'signed' ? inboundSignedId(message.id) : inboundId(message.id);
    if (id === null) return null;
  }
  const out = { ...message };
  if (schema.id) out.id = id;
  for (const [field, make] of Object.entries(schema.default ?? {})) {
    if (out[field] === undefined || out[field] === null) out[field] = make();
  }
  for (const [field, clean] of Object.entries(schema.required ?? {})) {
    const value = clean(out[field]);
    if (value === null) return null;
    out[field] = value;
  }
  for (const [field, clean] of Object.entries(schema.optional ?? {})) {
    if (out[field] === undefined || out[field] === null) continue;
    const value = clean(out[field]);
    if (value === null) return null;
    out[field] = value;
  }
  for (const [field, clean] of Object.entries(schema.clamp ?? {})) {
    if (out[field] === undefined) continue;
    const value = clean(out[field]);
    if (value === null) return null;
    out[field] = value;
  }
  for (const field of schema.drop ?? []) {
    if (out[field] === undefined) continue;
    const value = inboundAmount(out[field], 0, MAX_INBOUND_PX);
    if (value === null) delete out[field];
    else out[field] = value;
  }
  for (const field of schema.ref ?? []) {
    if (out[field] === undefined || out[field] === null) continue;
    const value = inboundId(out[field]);
    if (value === null) return null;
    out[field] = value;
  }
  for (const field of schema.ids ?? []) {
    if (out[field] === undefined || out[field] === null) continue;
    if (!Array.isArray(out[field])) return null;
    const ids = out[field].map(inboundId);
    if (ids.includes(null)) return null;
    out[field] = ids;
  }
  for (const [field, clean] of Object.entries(schema.rows ?? {})) {
    if (Array.isArray(out[field])) {
      out[field] = out[field].map(clean).filter((row) => row !== null);
    }
  }
  if (schema.post) return schema.post(out);
  return schema.notification ? inboundNotification(out) : out;
}

/* ------------------------------------------------------------------------
 * Inbound
 * --------------------------------------------------------------------- */

let initialConfigReady = false;
/* Whether this page has been given the session to restore. Until it has, a
   Config message is the page's only source of layout policy and may still
   reset a runtime command made since it started. Once `session.restore` has
   arrived — it precedes the initial Config on the wire — a later Config must
   not drop what the restore put in place or the runtime choices made after
   it: the compositor re-announces the whole Config for a runtime setter and
   for the `view.query` that follows an output.layout. See the config case. */
let sessionRestored = false;
let layoutLoadGeneration = 0;
/* state.js's registerWidget / registerNotification still read these two
   generations for in-page registration validation; config no longer loads
   widget or notification extension scripts. */
let widgetLoadGeneration = 0;
let wallpaperLoadGeneration = 0;
let notificationLoadGeneration = 0;
const pendingViewReplay = [];
/* Front-of-first-config queue bound: a config that never arrives (or a peer
   that sends a flood of view messages before it) must not be able to grow this
   array without limit. Oldest entries are dropped on overflow, with a single
   warning per queueing episode. */
const MAX_PENDING_VIEW_REPLAY = 2048;
let pendingViewReplayWarned = false;

/* Set by `output.layout` when its own sync already ran relayoutAll() and a
 * `view.query` was sent. The immediate Config reply can skip its duplicate
 * relayout when it is identical to the previous Config; any intervening
 * message clears it, and a changed Config always runs the pass. */
let pendingOutputLayoutConfigSkip = false;
let lastConfigSignature = null;
/* Per-block signatures so an identical (or mostly identical) Config does not
 * re-run the expensive apply pipeline: writing every theme/motion property on
 * the root, clearing the clock cache, or restarting layout/wallpaper
 * pipelines. `shellConfig` is still replaced on every
 * Config, and async extension callbacks already in flight are left alone by
 * not bumping their generations when their manifest has not changed. */
let lastThemeSignature = null;
let lastGapsSignature = null;
let lastMotionSignature = null;
let lastWorkspaceRulesSignature = null;
let lastBorderSignature = null;
let lastClockSignature = null;
let lastDocumentFlagsSignature = null;
let lastWallpaperExtensionsSignature = null;

/* A stable signature for one Config block. Undefined is its own value rather
 * than the string "undefined" a JSON.stringify would already produce for the
 * string itself; absent blocks are a common shape on the wire. */
function configSignatureOf(value) {
  return value === undefined ? 'undefined' : JSON.stringify(value);
}

const EXTENSION_SPECS = {
  layout: {
    kind: 'layout',
    registry: layoutRegistry,
    sources: layoutSources,
    getGeneration: () => layoutLoadGeneration,
    bumpGeneration: () => ++layoutLoadGeneration,
  },
  wallpaper: {
    kind: 'wallpaper',
    registry: wallpaperRegistry,
    sources: wallpaperSources,
    getGeneration: () => wallpaperLoadGeneration,
    bumpGeneration: () => ++wallpaperLoadGeneration,
  },
};

/* Whether a URL may be loaded as a shell extension script. This mirrors
 * `is_local_shell_url` / the bridge's `bridgeOriginAllowed` on the Rust side:
 * `file:` with an empty or loopback authority, plus loopback `http(s):`.
 * The compositor already resolves extensions to local `file://` URLs, but
 * the shell is the last boundary before script execution in a page that owns
 * `session.unlock` passwords and `shell.exec` — a compromised or
 * misconfigured IPC peer must not get arbitrary script execution here.
 * `VIEWPORT_ALLOW_REMOTE_SHELL=1` is honored only through the bridge's own
 * `ALLOW_REMOTE` flag (injected by the compositor; `window.ALLOW_REMOTE` /
 * `globalThis.ALLOW_REMOTE` when present), never inferred from the page's
 * own origin. The remote flag is captured once when this file loads
 * (`LOADED_ALLOW_REMOTE`); reading it live would let any script that can
 * assign `window.ALLOW_REMOTE` / `globalThis.ALLOW_REMOTE` after load turn
 * the gate off. */
const LOADED_ALLOW_REMOTE = (() => {
  try {
    if (typeof ALLOW_REMOTE !== 'undefined') return ALLOW_REMOTE === true;
    if (typeof window !== 'undefined' && window
        && Object.hasOwn(window, 'ALLOW_REMOTE')) {
      return window.ALLOW_REMOTE === true;
    }
    if (typeof globalThis !== 'undefined' && globalThis
        && Object.hasOwn(globalThis, 'ALLOW_REMOTE')) {
      return globalThis.ALLOW_REMOTE === true;
    }
  } catch (_) {
    return false;
  }
  return false;
})();

/* The normalized URL when the gate allows it, or null. Returning the parsed
 * `url.href` keeps the loader and the gate looking at the exact same URL. */
function extensionScriptUrlNormalized(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null;
  let url;
  try {
    const base = typeof location !== 'undefined' && location.href
      ? location.href : 'file:///';
    url = new URL(rawUrl, base);
  } catch (_) {
    return null;
  }
  const protocol = url.protocol.toLowerCase();
  const host = (url.hostname || '').toLowerCase();
  const isLoopbackHost = host === '' || host === 'localhost'
    || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (protocol === 'file:') {
    if (!isLoopbackHost) return null;
    if (url.username || url.password) return null;
    return url.href;
  }
  if (protocol !== 'http:' && protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (host === 'localhost' || host === '127.0.0.1'
      || host === '::1' || host === '[::1]') {
    return url.href;
  }
  return LOADED_ALLOW_REMOTE === true ? url.href : null;
}

function extensionScriptUrlAllowed(rawUrl) {
  return extensionScriptUrlNormalized(rawUrl) !== null;
}

const MAX_EXTENSION_SCRIPT_TIMEOUT_MS = 10000;

function loadExtensionScript(spec, entry, generation) {
  const { kind, registry, sources, getGeneration } = spec;
  return new Promise((resolve, reject) => {
    if (!entry || typeof entry.name !== 'string' || typeof entry.url !== 'string') {
      reject(new Error(`invalid ${kind} extension manifest entry`));
      return;
    }
    /* Gate and assignment both use the parsed `url.href`, so the string the
       browser fetches is exactly the one that was validated. */
    const scriptUrl = extensionScriptUrlNormalized(entry.url);
    if (scriptUrl === null) {
      reject(new Error(`${kind} extension script URL is not local: ${entry.url}`));
      return;
    }
    if (sources.get(entry.name) === scriptUrl) {
      resolve();
      return;
    }
    if (registry.has(entry.name)) {
      reject(new Error(`${kind} ${entry.name} was already registered by another script`));
      return;
    }
    const script = document.createElement('script');
    script.src = scriptUrl;
    script.async = false;
    script.dataset[`${kind}Name`] = entry.name;
    script.dataset[`${kind}Generation`] = String(generation);
    let settled = false;
    let loadTimer = null;
    const clearLoadTimer = () => {
      if (loadTimer !== null) {
        clearTimeout(loadTimer);
        loadTimer = null;
      }
    };
    /* A script element that never fires onload/onerror would otherwise hold
       the manifest promise and the config gate open forever. */
    loadTimer = setTimeout(() => {
      loadTimer = null;
      if (settled) return;
      settled = true;
      script.remove?.();
      reject(new Error(`${kind} extension script timed out: ${scriptUrl}`));
    }, MAX_EXTENSION_SCRIPT_TIMEOUT_MS);
    if (loadTimer && typeof loadTimer.unref === 'function') loadTimer.unref();
    script.onload = () => {
      if (settled) return;
      settled = true;
      clearLoadTimer();
      if (generation !== getGeneration()) {
        reject(new Error(`stale load of ${entry.url}`));
        return;
      }
      if (!registry.has(entry.name)) {
        reject(new Error(`${entry.url} did not register ${kind} ${entry.name}`));
        return;
      }
      sources.set(entry.name, scriptUrl);
      resolve();
    };
    script.onerror = () => {
      if (settled) return;
      settled = true;
      clearLoadTimer();
      reject(new Error(`could not load ${entry.url}`));
    };
    document.head.append(script);
  });
}

function loadExtensionManifest(spec, entries, generation) {
  const manifest = Array.isArray(entries) ? entries : [];
  const pending = manifest.filter((entry) => {
    const scriptUrl = typeof entry?.url === 'string'
      ? extensionScriptUrlNormalized(entry.url) : null;
    if (scriptUrl !== null && spec.sources.get(entry?.name) === scriptUrl) {
      return false;
    }
    /* An extension already registered directly in-page without a script URL
       (custom shell markup or test harnesses) needs no fetch; one registered
       by a different script URL still runs through loadExtensionScript so the
       duplicate-source conflict is logged and rejected. */
    if (!spec.sources.has(entry?.name) && spec.registry.has(entry?.name)) {
      return false;
    }
    return true;
  });
  if (pending.length === 0) return null;
  return (async () => {
    let ok = true;
    for (const entry of pending) {
      try {
        await loadExtensionScript(spec, entry, generation);
      } catch (error) {
        ok = false;
        console.error(`${spec.kind} extension: ${error.message}`);
      }
    }
    return ok;
  })();
}

/* Bump the load generation for `spec`, fetch any pending manifest scripts,
 * and run `applyFn(ok)` once ready (synchronously when nothing needs to be
 * fetched, or after the manifest resolves if still the latest generation).
 * When `applyNow` is true (layouts), `applyFn(true)` also runs immediately so
 * the built-in layout applies while custom scripts are in flight. */
function runExtensionConfig(spec, entries, applyFn, errorContext, { applyNow = false } = {}) {
  const generation = spec.bumpGeneration();
  const loading = loadExtensionManifest(spec, entries, generation);
  const run = (ok, afterLoad = false) => {
    if (generation !== spec.getGeneration()) return;
    /* Contained: async completions run after the config case has moved on, and
       a throw here would otherwise be an unhandled rejection nobody sees. */
    try {
      applyFn(ok, afterLoad);
    } catch (error) {
      console.error(`viewport: ${errorContext}: ${error?.message ?? error}`);
    }
  };
  if (applyNow) {
    applyFn(true, false);
    if (loading) loading.then((ok) => run(ok, true));
    return;
  }
  if (loading) {
    loading.then((ok) => run(ok, true));
  } else {
    run(true, false);
  }
}

/* Game mode: strip shell animations, hide the bar and pause the wallpaper
 * drift while gaming, cutting compositing overhead and distraction. One toggle,
 * restored on the way out. The shell does the work; the compositor carries the
 * flag (config.game_mode) and the keybinding. The motion pace is applied by the
 * config handler (which owns applyMotion); this owns the class, the wallpaper
 * pause/resume and the bar relayout. */
let gameMode = false;
let lastMotionConfig = null;

/* Whether the built-in lock screen draws as a translucent scrim over the
 * wallpaper (config.lock_transparent). lock.js reads it when the lock goes up;
 * the desktop furniture is hidden while locked so only the wallpaper shows
 * through. Off is the opaque, fail-closed cover. */
let lockTransparent = false;

function applyGameMode(on) {
  on = on === true;
  if (gameMode === on) return;
  gameMode = on;
  document.documentElement.classList.toggle('game-mode', on);
  /* Tell the active wallpaper extensions to pause or resume their drift. The
     game-mode class also pauses CSS animations as a fallback for extensions
     that declare no hook (and for ones re-applied while game mode is on). */
  for (const output of outputs.values()) {
    const name = activeWallpaperExtensions.get(output.name);
    if (name === undefined) continue;
    const desc = wallpaperRegistry.get(name);
    const hook = on ? desc?.pause : desc?.resume;
    if (typeof hook === 'function') {
      try {
        hook.call(desc, { root: output.el });
      } catch (error) {
        console.error(`wallpaper extension ${name}: ${error?.message ?? error}`);
      }
    }
  }
  /* The bar hides/shows through the relayout, which reads gameMode. */
  if (typeof relayoutAll === 'function') relayoutAll();
}

function finishLayoutConfig(message, skipDuplicateConfig = false) {
  /* The gate at the bottom lives in a `finally`, deliberately: it must open
     even when the pass above throws. A layout extension's render, a rule's
     re-apply — anything that runs here is one more piece of code a throw can
     come out of, and a gate left shut is worse than any of them failing: every
     later view message queues in pendingViewReplay forever and the desktop
     never draws a window. */
  try {
    const declared = new Set((message.layout_extensions ?? []).map((entry) => entry.name));
    const availableModes = [
      ...BUILTIN_LAYOUT_MODES,
      ...[...declared].filter((name) => layoutRegistry.has(name)),
    ];
    LAYOUT_MODES.splice(0, LAYOUT_MODES.length, ...availableModes);
    const available = BUILTIN_LAYOUT_MODES.includes(message.layout) || declared.has(message.layout);
    const next = available && layoutRegistry.has(message.layout)
      ? message.layout : 'scrolling';
    if (next !== layoutMode) {
      layoutMode = next;
      normaliseForLayout();
    }
    reapplyWindowRules();
    if (!skipDuplicateConfig) {
      relayoutAll();
    }
  } finally {
    if (!initialConfigReady) {
      initialConfigReady = true;
      /* view.query sends Config and then mapped windows in one reply. Async script
         loads hold those following view.added events here until registration has
         completed, without adding a second config request to the protocol. */
      for (const pending of pendingViewReplay.splice(0)) {
        /* Each one runs the whole dispatch, which contains its own throws —
           but this loop is the last thing between the desktop and a wedged
           replay, so a dispatch that somehow throws anyway costs one queued
           message and not the rest of them. */
        try {
          window.dispatchEvent(new CustomEvent('viewport', { detail: pending }));
        } catch (error) {
          console.error(`viewport: replay: ${error?.message ?? error}`);
        }
      }
      pendingViewReplayWarned = false;
    }
  }
}

function applyConfigMessage(message, outputLayoutDuplicateAllowed = false) {
  /* The whole message, kept as it arrived. */
  const configSignature = JSON.stringify(message);
  const configDuplicate = configSignature === lastConfigSignature;
  lastConfigSignature = configSignature;
  const skipConfigReply = outputLayoutDuplicateAllowed && configDuplicate;
  shellConfig = message;
  /* Config is the base layer, but it is only a reset until the session has
     been restored. `session.restore` (which restores the persisted
     per-workspace layout choices) arrives before the initial Config on a
     real load, and a Config also arrives for every runtime setter and for
     the `view.query` that follows an output.layout. Clearing after a
     restore dropped both those choices and the ones made this session;
     before any restore there is nothing to lose, which is the one case a
     plain config message may still reset a runtime command. */
  if (!sessionRestored) workspaceRuntime.clear();
  /* Which layout model to run. Sent on connect and on reload, so switching
     it in the config file and reloading takes effect without a restart —
     the tree survives, it is only presented differently. */
  windowRules = Array.isArray(message.rules) ? message.rules : [];
  const themeSignature = configSignatureOf(message.theme);
  if (themeSignature !== lastThemeSignature) {
    lastThemeSignature = themeSignature;
    applyTheme(message.theme);
  }
  const gapsSignature = configSignatureOf(message.gaps);
  if (gapsSignature !== lastGapsSignature) {
    lastGapsSignature = gapsSignature;
    applyGaps(message.gaps);
  }
  /* Game mode first, so the motion pace below already knows whether the
     desk is gaming. The configured pace is kept so toggling game mode off
     restores it rather than the stylesheet default. */
  lastMotionConfig = message.motion;
  applyGameMode(message.game_mode);
  lockTransparent = message.lock_transparent === true;
  /* How the desktop moves: the pace and the curve, landed on `--anim`,
     `--anim-slow` and `--ease`, plus the switch the system's
     reduced-motion setting also throws. Absent leaves the stylesheet.
     Game mode zeroes the pace whatever the config says. Guarded by the
     effective block: the same Config reply that arrives after every
     output.layout would otherwise rewrite every root custom property. */
  const effectiveMotion = gameMode ? { enabled: false } : message.motion;
  const motionSignature = configSignatureOf(effectiveMotion);
  if (motionSignature !== lastMotionSignature) {
    lastMotionSignature = motionSignature;
    applyMotion(effectiveMotion);
  }
  const workspaceRulesSignature = configSignatureOf(message.workspaces);
  if (workspaceRulesSignature !== lastWorkspaceRulesSignature) {
    lastWorkspaceRulesSignature = workspaceRulesSignature;
    applyWorkspaceRules(message.workspaces);
  }
  const borderSignature = configSignatureOf(message.border);
  if (borderSignature !== lastBorderSignature) {
    lastBorderSignature = borderSignature;
    applyBorder(message.border);
  }
  /* Whether the floating bar is glass or flat, before the mode that decides
     whether there is a floating bar to apply it to. Absent is glass, which
     is what a config file that says nothing has always got. */
  applyBarBlur(message.bar_blur);
  applyBarMode(message.bar);
  /* Bar widgets and items render from built-ins alone. */
  applyBarConfig(message.bar_widgets, message.bar_items);
  /* The OLED drive-budget guard mode, read before the wallpaper extension is
     applied so the first sample already honours it. */
  applyWallpaperOledGuard(message.wallpaper_oled_guard);
  /* Live wallpaper scripts load through the generation-guarded manifest
     loader and apply once ready. Skipped when unchanged so a duplicate Config
     does not remount the running wallpaper. */
  const wallpaperExtensionsSignature = configSignatureOf([
    message.wallpaper_extensions,
    message.wallpaper_extension,
    message.wallpaper_options,
    message.output_wallpapers,
    message.wallpaper_oled_guard,
  ]);
  if (wallpaperExtensionsSignature !== lastWallpaperExtensionsSignature) {
    lastWallpaperExtensionsSignature = wallpaperExtensionsSignature;
    runExtensionConfig(
      EXTENSION_SPECS.wallpaper,
      message.wallpaper_extensions,
      () => refreshWallpaperExtensions(message),
      'wallpaper',
    );
  }
  /* How the clock is written: the locale and the twelve-or-twenty-four-hour
     choice. Absent is not en-US and not any other tag written down here — it
     is the locale the engine is running under, which is what the session
     already said with LANG. Guarded so a duplicate Config does not clear the
     formatter cache. */
  const clockSignature = configSignatureOf(message.clock);
  if (clockSignature !== lastClockSignature) {
    lastClockSignature = clockSignature;
    applyClock(message.clock);
  }
  const documentFlagsSignature = configSignatureOf([
    message.logo,
    message.background_terminal,
  ]);
  if (documentFlagsSignature !== lastDocumentFlagsSignature) {
    lastDocumentFlagsSignature = documentFlagsSignature;
    /* Absent means on: a config file that says nothing should get the mark,
       and only someone who has read it once turns it off. */
    document.documentElement.classList.toggle('no-logo',
      message.logo === false);
    /* Something is being drawn behind the page — a terminal, as the
       wallpaper — so the gradient in `body` has to go, or it is painted over
       the thing it is meant to reveal. Absent means nothing is back there,
       which is every desktop that has not asked for one. */
    document.documentElement.classList.toggle('behind',
      message.background_terminal === true);
  }
  applyWallpaperConfig(message);
  /* Absent means on, matching the compositor's own default: only an
     explicit false keeps focus on the monitor it is on. */
  focusCrossesOutputs = message.focus_crosses_outputs !== false;
  /* Whether a repeated switch to the workspace an output already shows goes
     back to the previous one. Absent means on, as it has always been; only a
     boolean false turns the gesture off. The hyphenated spelling is sway's own
     and is accepted directly as well as the canonical underscore key. */
  const autoBack = message.workspace_auto_back_and_forth !== undefined
    ? message.workspace_auto_back_and_forth
    : message['workspace-auto-back-and-forth'];
  workspaceAutoBackAndForth = autoBack !== false;
  /* Load every explicitly declared extension before selecting one. The
   * initial session/view replay is gated in finishLayoutConfig above.
   *
   * The layout pass runs whatever changed: everything above is either a style
   * the browser reflows for or a value the geometry pass reads — the gaps, the
   * border's width, whether a lone window is drawn square — and the compositor
   * is told about all of it through `view.layout`, which is only sent when a
   * measurement differs from the last one that was sent. */
  if (!skipConfigReply) {
    runExtensionConfig(
      EXTENSION_SPECS.layout,
      message.layout_extensions,
      () => finishLayoutConfig(message, skipConfigReply),
      'config',
      { applyNow: initialConfigReady },
    );
  }
}

/* Every inbound message, dispatched on its own type.
 *
 * Called from the single 'viewport' listener below under a try/catch, so this
 * whole switch may assume its throw is contained and logged — a throw in any
 * one case costs that message and nothing else. The listener is what keeps a
 * throw from skipping finishLayoutConfig or the replay gate; see it. */
function dispatchViewport(message) {
  const outputLayoutConfigSkip = pendingOutputLayoutConfigSkip;
  pendingOutputLayoutConfigSkip = false;
  switch (message.type) {
    case 'config':
      applyConfigMessage(message, outputLayoutConfigSkip);
      break;

    case 'modifiers':
      /* Only sent while the bar is on 'auto'. */
      if (logoHeld !== !!message.logo) {
        logoHeld = !!message.logo;
        relayoutAll();
      }
      break;

    case 'output.layout': {
      syncOutputs(message.outputs);
      /* A lock screen is built from the outputs that exist when it goes up,
         and nothing re-sends the lock when one comes or goes: Rust
         re-announces it only from a session query, while a monitor unplugged,
         a mode applied or a layer surface arriving announces this and nothing
         else. Without the redraw the password box can be stranded on a screen
         nobody can see. It is keyed, so a layout that changed nothing leaves
         the caret where it is. */
      refreshLockScreenForLayout();
      if (initialConfigReady) {
        /* `syncOutputs` has already relaid out; an identical Config reply to
           the view.query below skips a second full pass. */
        pendingOutputLayoutConfigSkip = true;
        send({ type: 'view.query' });
      } else {
        pendingOutputLayoutConfigSkip = false;
      }
      break;
    }

    case 'view.added':
      addView(message);
      break;

    /* A client outside the shell — an external bar, over `ext-workspace-v1` —
       asked for something to happen to a workspace. Nothing has happened in
       the compositor yet; see workspaceRequested(). */
    case 'workspace.request':
      workspaceRequested(message);
      break;

    case 'view.props': {
      const view = views.get(message.id);
      if (view) {
        if (message.title !== undefined) view.title = message.title;
        if (message.app_id !== undefined) view.app_id = message.app_id;
        if (message.tag !== undefined) view.tag = message.tag;
        /* `wp_content_type_v1` can change while a window is open — a video
           starts playing — and a rule that matches it is resolved again. */
        if (typeof message.content === 'string') view.content = message.content;
        syncWindowTitle(view);
        reapplyWindowRule(message.id);
        renderBars();
      }
      break;
    }

    /* Whose dialog this is, said after the fact. A dialog an application opens
       itself arrives with its parent on `view.added`; one that comes from the
       portal — a file chooser, in another process — is parented over
       xdg-foreign well after it has mapped, and until this message the shell
       has a window belonging to nothing. */
    case 'view.parent': {
      const view = views.get(message.id);
      if (view) {
        view.parent = Number.isFinite(message.parent) ? message.parent : null;
        /* A dialog parented after map (xdg-foreign file picker or late set_parent)
           was initially inserted into the scrolling strip at full column height;
           float it at its natural size once its parent is known. */
        if (view.parent !== null && !isFloating(message.id)
            && !isFullscreen(message.id) && !isMaximized(message.id)) {
          setFloating(message.id, true);
          reapplyWindowRule(message.id);
          saveSession();
        }
      }
      break;
    }

    case 'view.configured': {
      const configuredWidth = Number(message.width);
      const configuredHeight = Number(message.height);
      if (typeof handleViewConfigured === 'function'
          && handleViewConfigured(message.id, configuredWidth, configuredHeight)) {
        relayoutAll();
      }
      break;
    }

    case 'view.removed':
      selectedIds.delete(message.id);
      removeView(message.id);
      break;

    case 'view.focused': {
      /* View ids start at 1 (`NO_VIEW` is 0); a `view.focused` of 0 means the
       * shell itself holds the keyboard, so it clears the focused window. */
      const nextId = message.id || null;
      if (nextId != null && !selectedIds.has(nextId)) {
        clearSelection();
      }
      /* A click on a window is given to the client, so the document listener
         at the bottom of this file never sees it. The focus moving is what
         that click looks like from here, and an open menu has to go with it. */
      closeTrayMenu();
      focusedId = nextId;
      const found = focusedId != null ? findLeaf(focusedId) : null;
      /* A floating window is not a tree leaf, but focusing it is still the
         user moving to the monitor hosting its workspace. Without this a
         floating window (or a pinned/special one) never updated activeOutput,
         so the next lock could open on the monitor the pointer last crossed
         instead of the one with the focused window. */
      const workspace = found
        ? found.workspace
        : (focusedId != null ? workspaceOf(focusedId) : null);
      if (workspace !== null && workspace !== undefined) {
        /* Focusing a window on a hidden workspace brings that workspace to a
         * monitor rather than leaving the user looking at nothing. */
        let host = hostOfWorkspace(workspace);
        if (host === null) {
          host = activeOutputName();
          if (found || !views.get(focusedId)?.special) {
            const output = outputs.get(host);
            if (output) output.workspace = workspace;
          }
        }
        setActiveOutput(host);
      }
      relayoutAll();
      break;
    }

    case 'status.update':
      /* Nothing in a status sample can change the workspace set, the window
         list or the focus, so the chrome is left exactly as it is. */
      lastStatus = message;
      renderBarsModules();
      if (message.osd) showStatusOsd(message);
      break;

    case 'screencast.pick':
      /* Sent whole every time the highlight moves: the compositor owns the
         selection because it owns the keyboard. */
      showScreencastPicker(message);
      break;

    case 'screencast.pick.done':
      hideScreencastPicker(message.id);
      break;

    case 'screencast.active':
      setScreencastActive(message.active === true);
      break;

    case 'shortcuts.pick':
      /* Sent once rather than per keypress: there is no highlight to move,
         because the answer is yes or no to the whole list. */
      showShortcutsPicker(message);
      break;

    case 'shortcuts.pick.done':
      hideShortcutsPicker(message.id);
      break;

    case 'clipboard.history':
      /* Sent on every copy and in answer to clipboard.query. Drawn only while
         the picker is open; see applyClipboard. */
      applyClipboard(message.entries ?? []);
      break;

    case 'launcher.list':
      /* Sent in answer to launcher.query — on open and on every keystroke of
         the filter. The generation is the list's, and a launch carries it
         back. Drawn only while the picker is open; see applyLauncher. */
      applyLauncher(message.apps ?? [], message.generation);
      break;

    case 'notification.history':
      /* Sent whenever the compositor's record changes and in answer to
         notification.list. Drawn only while the centre is open; see
         applyNotificationHistory. */
      applyNotificationHistory(message.entries ?? []);
      break;

    case 'mpris.update':
      /* Sent when it changes rather than on the status tick, so this redraws
         the widgets and nothing else: a track starting cannot move a window. */
      mprisPlayer = message.player ?? null;
      renderBarsWidgets();
      break;

    case 'power.update':
      applyPower(message);
      break;

    /* The lock screen. Nothing here decides any of it: whether the session is
       locked, whether a password was right and when it is over are all the
       compositor's, and this page's whole part is drawing what it is told to
       and saying when it has. See lock.js. */
    case 'session.lock':
      applySessionLock(message.generation, message.can_authenticate !== false);
      break;

    case 'session.lock.error':
      applySessionLockError(message.generation, message.message);
      break;

    case 'session.unlock':
      applySessionUnlock();
      break;

    case 'tray.menu':
      /* The compositor fetched the menu; the shell draws exactly what it was
         handed. Only items whose menu this compositor can read send one —
         the rest draw their own window and nothing arrives here. */
      showTrayMenu(message);
      break;

    case 'tray.menu.closed':
      /* Enter or Escape reached the compositor over the control socket rather
         than through this page, and it has already told the application.
         Nothing goes back. */
      closeTrayMenu(false);
      break;

    case 'tray.update':
      /* The whole tray, every time any part of it changes; see the event's own
         note. Nothing else in a tray message can move a window, so this does
         not relayout. Closing a menu whose own item went away is
         `applyTray`'s job, against the snapshot it replaces. */
      applyTray(message.items ?? []);
      break;

    case 'notification.add':
      showNotification(message);
      break;
    case 'notification.close':
      /* The application withdrew it, so nothing is sent back. */
      dropNotification(message.id, false);
      break;

    case 'session.restore':
      sessionRestored = true;
      restoreSession(message.state);
      break;

    case 'shell.command':
      handleShellCommand(message.command, message.args ?? []);
      /* Most commands rearrange something; saving is debounced, so asking on
         every one of them costs a timer reset. */
      saveSession();
      break;


    case 'error':
      console.error(`viewport: ${message.context}: ${message.message}`);
      break;

    default:
      /* A type this page has never heard of, from a newer compositor or a peer
         that got the wire wrong. Ignoring it is the whole of the contract: the
         desktop keeps working, and the message costs nothing. */
      break;
  }
}

/* One message, from the wire to whatever handles it.
 *
 * Called by the single 'viewport' listener below, and by the replay loop in
 * finishLayoutConfig through the same event, so every message the page acts on
 * has been through sanitizeInbound first — including the ones that waited for
 * the first config and are only now being replayed.
 *
 * Returns true when the message was taken (dispatched or queued) and false
 * when it was refused. Nothing here throws: a handler's own throw is caught
 * and logged, and the caller — the listener, or the loop that replays a batch
 * — may go straight on to the next message.
 *
 * The config case is the one where containment is not enough. It runs
 * extension or apply code inline, and if it throws before
 * finishLayoutConfig then the initial-config gate never opens — every later
 * view message would queue in pendingViewReplay forever, the desktop would
 * come up with no windows, and the next config would throw at the same place.
 * So a config that fails part-way is finished anyway: the gate opens and the
 * queued windows come through, however the rest of the config went. */
function deliverViewportMessage(message) {
  if (!message || typeof message.type !== 'string') {
    console.error('viewport: dropping a message with no string type');
    return false;
  }

  const clean = sanitizeInbound(message);
  if (clean === null) {
    /* Only a type the page handles reaches here: an unknown one is passed
       through by sanitizeInbound and ignored by the dispatch, which is the
       quieter half of the same rule. One line, naming the type, because a
       message refused this way is a message somebody has to be able to find. */
    console.warn(`viewport: ignoring a malformed ${message.type}`);
    return false;
  }

  if (!initialConfigReady && clean.type.startsWith('view.')) {
    if (pendingViewReplay.length >= MAX_PENDING_VIEW_REPLAY) {
      pendingViewReplay.shift();
      if (!pendingViewReplayWarned) {
        pendingViewReplayWarned = true;
        console.warn(`viewport: pending view replay cap ${MAX_PENDING_VIEW_REPLAY} reached; dropping oldest messages`);
      }
    }
    pendingViewReplay.push(clean);
    return true;
  }

  try {
    dispatchViewport(clean);
  } catch (error) {
    console.error(`viewport: ${clean.type}: ${error?.message ?? error}`);
    if (clean.type === 'config' && !initialConfigReady) {
      try {
        /* Loaded as if the extensions were all in: the ones that did load are
           registered, and finishLayoutConfig falls back to scrolling for a layout
           that never got as far as registering itself. */
        finishLayoutConfig(clean);
      } catch (recoveryError) {
        console.error(`viewport: config recovery: ${recoveryError?.message ?? recoveryError}`);
      }
    }
  }
  return true;
}

/* The one listener for every message the compositor sends the page.
 *
 * Nothing about a message can be assumed: `detail` may be missing entirely and
 * `type` may not be a string, so the delivery is entered only after both are
 * checked — `message.type.startsWith` on a message with no type is a TypeError
 * that silently drops the message and spams uncaught errors. Everything after
 * that is deliverViewportMessage's: the shape check, the queue in front of the
 * first config, and the containment that keeps one bad message to one
 * message. */
window.addEventListener('viewport', (event) => {
  deliverViewportMessage(event?.detail);
});

window.addEventListener('resize', relayoutAll);

/* The page is going away — a reload, or the compositor taking the window down.
 * This is the last moment the pending arrangement can be written; the debounce
 * has not fired and will never fire, because timers do not run after this. */
window.addEventListener('pagehide', flushSessionSave);

/* The desktop is not a web page, whatever it is made of.
 *
 * The shell is drawn by a browser engine, and a browser engine offers its own
 * menu on a right-click — back, reload, view source, save image. On a desktop
 * background that menu is nonsense: there is no page to go back to and nothing
 * to save, and it appears over the windows because it is the engine's own
 * surface rather than anything the compositor placed. Servo's is the one that
 * was noticed, but every backend has one.
 *
 * The right button is the compositor's here — Mod4 and it resize a window —
 * and where it is not, it belongs to whatever the pointer is over. Neither of
 * those is served by a menu about the document.
 *
 * On the document rather than on any element, so it holds for the whole of the
 * shell including anything drawn later, and in the capture phase so that a
 * handler of its own is not required to know about it. */
document.addEventListener('contextmenu', (event) => {
  event.preventDefault();
}, true);

/* A click anywhere else takes an open tray menu down, which is what a menu
 * does everywhere. Rows stop the event themselves, so this only ever sees the
 * clicks that missed.
 *
 * A click on a *window* never reaches here — the compositor gives it to the
 * client — so the menu is also closed when the focus moves, which is what a
 * click on a window causes. Between the two there is no way to leave one
 * stranded. */
document.addEventListener('click', () => {
  closeTrayMenu();
  /* And the clipboard picker, which is a menu in every way that matters: rows
     stop the event themselves, so this only sees the clicks that missed. */
  closeClipboard();
  /* And the launcher, on the same terms: the dialog stops the clicks that act
     — a row chosen, the field clicked for the caret — so what reaches here is
     a click on the desktop beyond it. Closing it also gives the keyboard back
     to the window that had it. */
  closeLauncher();
  /* And the notification centre, on the same terms. Its rows stop the clicks
     that act — forget, and an action button — so what reaches here is a click
     on the list's own background or beyond it. */
  closeNotificationCentre();
});

/* Escape closes the topmost open surface.
 *
 * The only global key handler in the shell, and it is here rather than in
 * keys.js for the reason the click above is here: it is a rule about the
 * document, not about one dialog, and a keydown that lands on the body reaches
 * no element's own listener. The topmost key-nav surface goes first — its
 * binding is on its dialog, which this press never reaches. One press, one
 * surface, always: a held Escape's repeats close nothing, and a press while
 * another surface sits over the topmost one takes only the topmost down.
 *
 * Every picker is also dismissed by pressing its own chord again,
 * which works because the compositor routes bound chords before the page
 * sees them. */
document.addEventListener('keydown', (event) => {
  if (!isKeyChord(event, 'Escape')) return;
  /* A held Escape repeats; the first press already took the topmost
     surface down, and the repeat must not take the next one with it. */
  if (isRepeatKeydown(event)) return;
  /* The topmost key-nav surface first: its own binding is on its dialog,
     which a keydown that landed on the body never reaches. One press, one
     surface. */
  const top = typeof keyNavTop === 'function' ? keyNavTop() : null;
  const dismiss = top ? keyNavState.get(top)?.on?.dismiss : null;
  if (typeof dismiss === 'function') {
    event.preventDefault?.();
    dismiss();
    return;
  }
});

send({ type: 'output.query' });
/* view.query answers with Config before any view.added replay. Session slots
   are requested first; an extension load may delay only the view half. */
send({ type: 'session.query' });
send({ type: 'view.query' });