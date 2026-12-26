/* SPDX-License-Identifier: MIT
 *
 * Remembering the layout, restoring slots, and workspace transitions.
 *
 * The saved blob is this file's own format; the compositor stores and returns it
 * without interpreting it. Slots are how a restored layout waits for the
 * applications that will fill it.
 *
 * One of the ordered scripts that make up the shell; see index.html for the
 * load order and shell.md for what the whole is meant to do.
 */
/* ------------------------------------------------------------------------
 * Saving and restoring the layout
 * --------------------------------------------------------------------- */

/* Serialise a subtree, replacing each window with the application that was in
 * it. A leaf whose application is unknown — a slot that was never claimed — is
 * dropped rather than written back out, or an application that never returns
 * would haunt the layout across every future restart.
 *
 * Like reviveNode, the walk is iterative on an explicit stack: depth is
 * derived from the node budget (MAX_SESSION_DEPTH), so a restored chain can
 * be thousands of levels deep and recursing here would overflow the call
 * stack. */
function serialiseNode(root) {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null;

  let serialisedRoot = null;
  const rootFrame = { node: root, split: null, children: null,
    entered: false, next: 0 };
  const stack = [rootFrame];

  const attach = (todo, serialised) => {
    if (!serialised) return;
    if (!todo) {
      serialisedRoot = serialised;
      return;
    }
    todo.split.children.push(serialised);
  };

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const { node } = frame;

    if (!frame.entered) {
      frame.entered = true;
      if (node.type === 'leaf') {
        const view = views.get(node.id);
        const swallowed = view?.swallowParent != null
          ? views.get(view.swallowParent) : null;
        const identity = swallowed ?? view;
        const app = swallowed
          ? (swallowed.app_id || swallowed.title || swallowed.tag)
          : (view ? (view.app_id || view.title || view.tag) : node.app);
        stack.pop();
        if (app) {
          attach(stack[stack.length - 1] ?? null, {
            type: 'leaf', app,
            ...(identity?.tag ? { tag: identity.tag } : (node.tag ? { tag: node.tag } : {})),
            weight: node.weight ?? 1,
            ...(node.width !== undefined ? { width: node.width } : {}),
            ...(identity?.pseudotile ? { pseudotile: identity.pseudotile }
              : (node.pseudotile ? { pseudotile: node.pseudotile } : {})),
          });
        }
        continue;
      }

      /* Anything neither leaf nor split was not written by this shell; drop
         it rather than inventing an empty split. */
      if (node.type !== 'split') {
        stack.pop();
        continue;
      }

      frame.split = {
        type: 'split', dir: node.dir, layout: 'split',
        weight: node.weight ?? 1, active: node.active ?? 0, children: [],
        ...(node.width !== undefined ? { width: node.width } : {}),
      };
      frame.children = Array.isArray(node.children) ? node.children : [];
      frame.next = 0;
    }

    if (frame.next < frame.children.length) {
      const child = frame.children[frame.next++];
      if (child && typeof child === 'object' && !Array.isArray(child)) {
        stack.push({ node: child, split: null, children: null,
          entered: false, next: 0 });
      }
      continue;
    }

    const split = frame.split;
    stack.pop();
    attach(stack[stack.length - 1] ?? null,
      split.children.length > 0 ? split : null);
  }

  return serialisedRoot;
}

function serialiseSession() {
  const saved = {
    version: 1, layout: layoutMode, workspaces: {}, outputs: {}, floating: [],
    workspace_catalog: sortedWorkspaceIds().map((id) => ({
      id, name: workspaceCatalog.get(id) ?? String(id),
    })),
    workspace_homes: Object.fromEntries(workspaceHomes),
    workspace_state: Object.fromEntries(workspaceRuntime),
    notification_dnd: notificationDndManual,
  };

  for (const [n, root] of workspaces) {
    const tree = serialiseNode(root);
    if (tree !== null) saved.workspaces[n] = tree;
  }

  /* Floating windows live outside the tree, so walking it misses them
     entirely — they came back tiled, in whatever order they happened to open.
     Their rect is the whole of their layout, so it is what gets written. */
  for (const [id, view] of views) {
    const floating = view.floating;
    if (!floating) continue;
    const app = view.app_id || view.title || view.tag;
    if (!app) continue;
    saved.floating.push({
      app,
      ...(view.tag ? { tag: view.tag } : {}),
      workspace: floating.workspace,
      x: floating.x, y: floating.y,
      width: floating.width, height: floating.height,
      ...(view.pseudotile ? { pseudotile: view.pseudotile } : {}),
      ...(view.special ? { special: view.special } : {}),
      ...(view.specialOutput ? { output: view.specialOutput } : {}),
      ...(view.special && view.special !== 'pinned'
        ? { hidden: view.specialHidden !== false } : {}),
    });
  }
  for (const [name, output] of outputs) {
    /* defineProperty rather than assignment: an output named "__proto__"
       would otherwise invoke Object.prototype's setter and silently write
       nothing (or replace the map's prototype). */
    Object.defineProperty(saved.outputs, name, {
      value: {
        workspace: output.workspace,
        ...(output.previous != null ? { previous: output.previous } : {}),
      },
      enumerable: true, configurable: true, writable: true,
    });
  }
  return saved;
}

let saveTimer = null;
/* Pending timeout that gives up on restored slots, tracked so a re-restore or
 * an explicit drop can cancel the old handle instead of leaking it. */
let slotTimeoutId = null;

/* The control socket's line cap: `MAX_PENDING` in `crates/viewport/src/framing.rs`.
 * A client that crosses it is disconnected — the whole shell connection, not
 * the one message — so a save that cannot be framed must not be sent at all.
 *
 * The saved layout is JSON inside a JSON field, so every quote in it is
 * escaped a second time on the way out: a layout well under the compositor's
 * own state-file cap (`MAX_SESSION_BYTES`, also 1 MiB) can be nearly twice that
 * on the wire. The frame is what gets measured, not the state.
 *
 * One read's worth is held back. The accumulator is checked before a chunk is
 * split into lines, so the message has to leave room for its newline and for
 * whatever line follows it inside the same read.
 */
const MAX_SAVE_FRAME_BYTES = (1 << 20) - (4 << 10);

/* A session file is state on disk: hand-editable, written by whichever version
 * ran last, and handed back by the compositor unread. Restoring it is
 * therefore a parser for untrusted data — a tree deeper than any layout this
 * shell makes or wider than any desktop has is malformed or hostile, and
 * recursing into it until the page dies is the failure this file must not
 * have.
 *
 * Depth is not a second, independent cap: it is derived from the node
 * budget. A nest of any shape holds depth <= nodes - 1, because every level
 * on the path to a leaf is a node — so the deepest tree the budget allows
 * is 9999 levels, and `MAX_SESSION_DEPTH = MAX_SESSION_NODES - 1` is
 * exactly that bound. It has to be: a chain of N windows can form a nest
 * whose depth is N-1, so an
 * independent depth cap of 64 truncated every such workspace past 64
 * windows on restore, silently losing the tail. The node budget alone is
 * what keeps the walk finite — a chain deeper than the budget spends it
 * on the way down and comes back as nothing — and `reviveNode` walks with
 * an explicit stack rather than recursion, so a tree the budget allows
 * cannot overflow the call stack on the way back up either. (What stops a
 * hostile file at the door is unchanged: a document nested past the
 * engine's JSON.parse stack throws there, where `restoreSessionImpl`
 * already catches it.) */
const MAX_SESSION_NODES = 10000;
const MAX_SESSION_DEPTH = MAX_SESSION_NODES - 1;
const MAX_SESSION_WEIGHT = 1000000;

/* Entry budget for every top-level restore loop — the map loops below, not
 * just the node budget for trees. A hand-edited file with a million
 * `workspace_homes` entries would otherwise iterate them all through
 * `ensureWorkspace` before the workspace cap stopped it creating anything:
 * the cap bounds what exists, not what is walked. This is the same order of
 * magnitude as the node budget; a desktop with more entries than this in any
 * one map is not a layout this shell wrote. */
const MAX_SESSION_ENTRIES = 4096;

/* Visit at most MAX_SESSION_ENTRIES own enumerable entries of a session map
 * without materialising `Object.entries` first. A hand-edited or corrupt file
 * can give a map an enormous key count; building every `[key, value]` pair
 * before `slice()` drops the tail would defeat this cap and could stall or OOM
 * startup, since `session.restore` arrives before the initial Config. */
function forEachSessionEntry(map, visit) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return;
  let count = 0;
  for (const key in map) {
    if (!Object.hasOwn(map, key)) continue;
    if (count >= MAX_SESSION_ENTRIES) return;
    count += 1;
    if (visit(key, map[key]) === false) return;
  }
}

/* Shape this restore needs from a parsed session document: an object with
 * `version: 1` and a `workspaces` map to read trees from. Standard JSON.parse
 * rules apply to the text itself — syntax errors throw, duplicate keys are
 * last-wins, and `1.0`/`1e0` parse to the number 1.
 * Returns the refusal reason, or null when the document can be used. */
function sessionSchemaRefusal(saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    return 'not an object';
  }
  if (saved.version !== 1) {
    return `version ${JSON.stringify(saved.version)}`;
  }
  if (!saved.workspaces || typeof saved.workspaces !== 'object'
      || Array.isArray(saved.workspaces)) {
    return 'workspaces is not an object';
  }
  return null;
}

/* A saved number only becomes layout state if it is a finite number; NaN and
 * Infinity parse (1e400 parses to Infinity) and reach the DOM style as a
 * string no layout can recover from. */
const SESSION_MIN_WEIGHT = 0.15;

function safeSessionWeight(value) {
  if (!Number.isFinite(value) || value <= 0) return 1;
  /* Restored weights stay above a small floor so a stacked column never
     serialises a zero flex-grow share back into the session file. */
  return Math.max(SESSION_MIN_WEIGHT, Math.min(value, MAX_SESSION_WEIGHT));
}

/* Column widths in the scrolling strip are shares of the output, clamped the
 * way a drag clamps them. null means "do not restore a width". */
function safeSessionColumnWidth(value) {
  if (!Number.isFinite(value)) return null;
  return Math.max(0.1, Math.min(value, 1));
}

/* A saved workspace ID arrives as a JSON value. Boolean is rejected rather
 * than coerced: Number(true) is workspace 1, which is not a workspace anyone
 * named. */
function sessionWorkspaceId(value) {
  if (typeof value === 'boolean') return null;
  return Number(value);
}

/* One floating slot, with every drawn field checked. Fields that do not pass
 * are left off entirely rather than defaulted here, so setFloating's existing
 * centring and natural-size fallbacks decide what a missing one means. */
function sanitizeFloatingSlot(slot) {
  const clean = {
    app: slot.app,
    workspace: Number(slot.workspace),
  };
  if (typeof slot.tag === 'string' && slot.tag) clean.tag = slot.tag;
  if (Number.isFinite(slot.x)) clean.x = slot.x;
  if (Number.isFinite(slot.y)) clean.y = slot.y;
  if (Number.isFinite(slot.width) && slot.width > 0) clean.width = slot.width;
  if (Number.isFinite(slot.height) && slot.height > 0) clean.height = slot.height;
  if (typeof slot.output === 'string') clean.output = slot.output;
  if (typeof slot.special === 'string' && slot.special) clean.special = slot.special;
  if (typeof slot.hidden === 'boolean') clean.hidden = slot.hidden;
  const pseudo = safePseudoDimensions(slot.pseudotile);
  if (pseudo) clean.pseudotile = pseudo;
  return clean;
}

/* The bytes the socket will count for this frame. A title or application name
 * need not be ASCII, and the control socket counts UTF-8. */
function sessionFrameBytes(text) {
  return new TextEncoder().encode(text).length;
}

/* Send the arrangement, or keep the previous one.
 *
 * Refusing is the recoverable failure: the compositor keeps the layout it
 * already has, and nothing is lost but this save. Sending it instead costs the
 * shell connection, and with it every window's placement the next time the
 * page comes back. */
function sendSessionSave() {
  const state = JSON.stringify(serialiseSession());
  const bytes = sessionFrameBytes(JSON.stringify({ type: 'session.save', state }));
  if (bytes > MAX_SAVE_FRAME_BYTES) {
    console.warn(`viewport: the layout is too large to save (${bytes} bytes on `
      + `the wire, the socket takes ${MAX_SAVE_FRAME_BYTES}); keeping the previous one`);
    return;
  }
  send({ type: 'session.save', state });
}

/* Debounced: the layout changes many times a second while dragging, and the
 * state only has to be right by the time the compositor next dies. */
function saveSession() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    sendSessionSave();
  }, 1000);
}

/* Write the pending arrangement now, cancelling the debounce.
 *
 * The debounce is right for a drag, which changes the layout many times a
 * second, but it is a second of state that only exists in this page. A quit
 * sends its message and the compositor exits without ever asking for the file,
 * and a page being torn down is the same loss: whatever was arranged in that
 * second is not saved, so a window closed in it comes back as an unclaimed
 * slot and one opened comes back unplaced. Called on the way out of both. */
function flushSessionSave() {
  if (saveTimer === null) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  sendSessionSave();
}

/* Rebuild the tree from a saved one, as slots waiting to be claimed.
 *
 * What comes in is data from a file, not a tree this shell just made.
 * `budget` bounds the walk so a hostile or corrupt file cannot build a tree
 * no renderer can finish, and every number is checked before it becomes
 * layout state.
 *
 * The walk is iterative, on an explicit stack, rather than recursive. Depth
 * is derived from the node budget (see `MAX_SESSION_DEPTH` above), so a
 * nest the budget allows can run to 9999 levels — past the call stack a
 * recursive walk would need to come back up. Each stack frame carries the
 * incoming node, the split being built for it, and the split frame it
 * belongs to, so children are revived in file order and attached to their
 * parent exactly as the recursion attached them: a child that comes back
 * null, or as a split left empty, is dropped, and `active` is clamped once
 * the real children are known.
 *
 * Counting is the recursion's, moved to the visit: a node is charged when
 * it is first seen, a node the budget refuses (or one past the derived
 * depth) is never descended into, and a split's remaining children are
 * skipped once the budget is spent, exactly as the `break` in the loop
 * did. */
function reviveNode(root, budget = { nodes: 0 }) {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null;

  let revivedRoot = null;
  /* One frame per node on the current path. `split` is the node being
   * built for a split (null until the visit creates it, and for leaves);
   * `todo` is the parent frame holding the list this subtree's result
   * belongs in, or null for the root. */
  const rootFrame = { node: root, depth: 0, split: null, todo: null,
    entered: false, active: 0, next: 0 };
  const stack = [rootFrame];

  /* A finished subtree joins its parent's children — or, at the root,
   * becomes the result. An empty split joins nothing: a split with no
   * children is a tree nothing can walk, it has no leaf to focus, so a
   * hand-edited or truncated session file that contains one crashed the
   * scrolling layout's firstOf/gestureSettle. */
  const attach = (todo, revived) => {
    if (!todo) {
      /* An empty root earns no workspace: the caller leaves the workspace
       * unset and `workspaceRoot` builds the usual empty one. */
      if (revived.type === 'split' && revived.children.length === 0) return;
      revivedRoot = revived;
      return;
    }
    if (revived.type === 'split' && revived.children.length === 0) return;
    todo.split.children.push(revived);
  };

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const { node } = frame;

    if (frame.split === null && !frame.entered) {
      frame.entered = true;
      if (frame.depth > MAX_SESSION_DEPTH || budget.nodes >= MAX_SESSION_NODES) {
        stack.pop();
        continue;
      }
      budget.nodes += 1;

      const weight = safeSessionWeight(node.weight);

      if (node.type === 'leaf') {
        const hasApp = typeof node.app === 'string' && node.app !== '';
        const hasTag = typeof node.tag === 'string' && node.tag !== '';
        /* A slot with neither an application nor a tag can never be claimed
           by claimSlot/claimFloatSlot, so it would sit as a phantom leaf until
           the timeout; drop it now. The visit's budget has been charged. */
        if (!hasApp && !hasTag) {
          stack.pop();
          continue;
        }
        const leaf = newLeaf(nextSlotId--);
        if (hasApp) leaf.app = node.app;
        if (hasTag) leaf.tag = node.tag;
        leaf.weight = weight;
        const width = safeSessionColumnWidth(node.width);
        if (width !== null) leaf.width = width;
        const pseudo = safePseudoDimensions(node.pseudotile);
        if (pseudo) leaf.pseudotile = pseudo;
        slotsPending++;
        stack.pop();
        attach(frame.todo, leaf);
        continue;
      }

      /* Anything that is neither a leaf nor a split was not written by this
         shell; it is dropped instead of being read as a split by default. */
      if (node.type !== 'split') {
        stack.pop();
        continue;
      }

      const split = newSplit(node.dir === 'vertical' ? 'vertical' : 'horizontal');
      split.layout = 'split';
      split.weight = weight;
      frame.split = split;
      frame.active = Number.isInteger(node.active) && node.active >= 0 ? node.active : 0;
      frame.next = 0;
    }

    /* Descend into children in file order, one frame at a time. A split
     * with no children array has none to descend into and finishes empty;
     * its parent drops it. */
    const children = Array.isArray(frame.node.children) ? frame.node.children : [];
    if (frame.next < children.length && budget.nodes < MAX_SESSION_NODES) {
      const child = children[frame.next++];
      if (child && typeof child === 'object' && !Array.isArray(child)) {
        stack.push({ node: child, depth: frame.depth + 1, split: null,
          todo: frame, entered: false, active: 0, next: 0 });
      } else {
        /* A non-object child is skipped, but still spends the budget: an
           array of primitives must not be walked for free. */
        budget.nodes += 1;
      }
      continue;
    }

    /* `active` is an index into the children; a stale one is clamped rather
     * than left to make whichever child is picked undefined. */
    const split = frame.split;
    split.active = Math.min(frame.active, Math.max(0, split.children.length - 1));
    stack.pop();
    attach(frame.todo, split);
  }

  return revivedRoot;
}

function restoreSession(text) {
  const previous = restoringSession;
  restoringSession = true;
  try {
    restoreSessionImpl(text);
  } finally {
    restoringSession = previous;
  }
}

function restoreSessionImpl(text) {
  if (!text) return;

  let saved;
  try {
    saved = JSON.parse(text);
  } catch (error) {
    console.error('viewport: saved layout is not valid JSON, ignoring');
    return;
  }
  /* Both refusals below are silent returns in a function the compositor has
     already announced as "restoring layout", so a desktop that came back
     empty used to have that announcement as its last line and nothing saying
     why nothing was restored. Each one names itself and its reason. */
  /* A bare version header with no `workspaces` map restores nothing here, so
     the schema check refuses it before any state (including DND) is touched. */
  const refusal = sessionSchemaRefusal(saved);
  if (refusal !== null) {
    console.warn('viewport: not restoring the saved layout: the document '
      + `does not match the session schema (${refusal}, this shell reads `
      + 'version 1)');
    return;
  }

  /* Only into an empty session. Restoring over windows that are already open
     would move them somewhere they were never asked to be. */
  if (views.size > 0) {
    console.warn(`viewport: not restoring the saved layout: ${views.size} `
      + `window${views.size === 1 ? ' is' : 's are'} already open`);
    return;
  }

  /* Below the refusal, not above it: the saved DND is part of
     the layout being restored, and a restore refused because windows are
     already open must not flip the toggle — it changes nothing else it
     refused to touch, and neither should this. Through `setNotificationDnd`
     rather than a bare assignment, so the adoption does what every other
     change does: popups already on screen leave and the bar toggles redraw.
     `fromConfig`, because the compositor already holds this answer (it is
     what wrote the file) — echoing a setter back would answer every
     `session.restore` with a `config.notifications` of its own, and a
     startup adoption must not announce a state nobody asked for this
     session. Guarded like the cross-file lookups elsewhere: session.js
     loads before notifications.js, so the lookup is at call time, and a
     shell drawn without it keeps the session's own answer unapplied
     rather than throwing out of the restore. */
  if (typeof setNotificationDnd === 'function') {
    setNotificationDnd(saved.notification_dnd === true, { fromConfig: true });
  }

  for (const entry of Array.isArray(saved.workspace_catalog)
    ? saved.workspace_catalog.slice(0, MAX_WORKSPACES) : []) {
    ensureWorkspace(sessionWorkspaceId(entry?.id), entry?.name);
  }

  const budget = { nodes: 0 };
  forEachSessionEntry(saved.workspaces, (n, tree) => {
    if (budget.nodes >= MAX_SESSION_NODES) return false;
    const workspace = ensureWorkspace(sessionWorkspaceId(n));
    if (workspace === null || !tree || typeof tree !== 'object') return;

    /* A workspace root is always a split — every function that touches the
       tree reads root.children without checking, because workspaceRoot() only
       ever creates splits. This file does not: session.json is state on disk,
       editable by hand and written by whichever version ran last, and a
       workspace that holds one window is a plausible thing to write as a bare
       leaf. Restoring that put a leaf where a split was assumed, and the shell
       threw on the next window opened there — a crash on startup, which is
       when nothing is left to recover it. */
    let revived = reviveNode(tree, budget);
    if (revived && revived.type !== 'split') {
      const root = newSplit('horizontal');
      root.children = [revived];
      revived = root;
    }
    /* A root with nothing under it is a workspace nothing can be placed in;
       leaving it unset lets workspaceRoot build the usual empty one. */
    if (revived && revived.type === 'split' && revived.children.length === 0) {
      revived = null;
    }
    if (revived) {
      workspaces.set(workspace, revived);
      normaliseForLayout(workspace);
      treeGeneration++;
    }
  });
  floatSlots = (Array.isArray(saved.floating) ? saved.floating : [])
    .slice(0, MAX_SESSION_NODES)
    .filter((slot) => slot && typeof slot === 'object' && !Array.isArray(slot)
      && ((typeof slot.app === 'string' && slot.app !== '')
        || (typeof slot.tag === 'string' && slot.tag !== ''))
      && ensureWorkspace(sessionWorkspaceId(slot.workspace)) !== null)
    .map(sanitizeFloatingSlot);
  forEachSessionEntry(saved.workspace_homes, (n, name) => {
    const workspace = sessionWorkspaceId(n);
    if (ensureWorkspace(workspace) !== null
        && typeof name === 'string') workspaceHomes.set(workspace, name);
  });
  forEachSessionEntry(saved.workspace_state, (n, state) => {
    const workspace = sessionWorkspaceId(n);
    if (ensureWorkspace(workspace) === null || !state || typeof state !== 'object') return;
    const restored = {};
    if (LAYOUT_MODES.includes(state.layout)) restored.layout = state.layout;
    if (Object.keys(restored).length > 0) workspaceRuntime.set(workspace, restored);
  });

  forEachSessionEntry(saved.outputs, (name, state) => {
    if (!state || typeof state !== 'object') return;
    const output = outputs.get(name);
    const workspace = ensureWorkspace(sessionWorkspaceId(state.workspace));
    if (workspace === null) return;
    /* Remembered even when the monitor is not attached right now — the file
       is read on a page that may have been reloaded while a DisplayPort
       screen was between drops, and the entry is what puts it back on its
       desk when the compositor announces it again. */
    rememberedOutputWorkspaces.set(name, workspace);
    if (output) {
      output.workspace = workspace;
      const previous = ensureWorkspace(sessionWorkspaceId(state.previous));
      /* Going back to where the output already is would make previous a
         no-op destination; set it only when it names another workspace. */
      if (previous !== null && previous !== workspace) output.previous = previous;
    }
  });

  if (slotTimeoutId !== null) {
    clearTimeout(slotTimeoutId);
    slotTimeoutId = null;
  }
  /* Nothing is showing yet — every leaf is a slot — but the workspace
     assignment and the shape are in place for the windows to arrive into. */
  if (slotsPending > 0 || floatSlots.length > 0) {
    slotTimeoutId = setTimeout(() => {
      slotTimeoutId = null;
      dropUnclaimedSlots();
    }, SLOT_TIMEOUT_MS);
  }
  relayoutAll();
}

/* Give up on slots nothing came back for. */
function dropUnclaimedSlots() {
  if (slotTimeoutId !== null) {
    clearTimeout(slotTimeoutId);
    slotTimeoutId = null;
  }
  floatSlots = [];
  if (slotsPending === 0) return;
  slotsPending = 0;

  /* Prune every negative-id leaf in one iterative pass per tree, then
     collapse once per changed tree. The old removeLeaf-per-slot walk rebuilt
     the whole leaf index for each slot (O(N^2) on a restore with many slots). */
  for (const [, root] of workspaces) {
    let pruned = false;
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || node.type !== 'split') continue;
      const kept = [];
      for (const child of node.children) {
        if (child && child.type === 'leaf') {
          if (child.id < 0) {
            pruned = true;
            continue;
          }
          kept.push(child);
        } else if (child && typeof child === 'object') {
          kept.push(child);
          stack.push(child);
        }
      }
      node.children = kept;
    }
    if (pruned) collapse(root, true);
  }
  treeGeneration++;
  relayoutAll();
}

/* The slot a newly opened window belongs in, if it left one behind.
 *
 * Matched on application, first one in tree order, and each is taken only
 * once — so three terminals reopening land in the three places three
 * terminals were, and which of them goes where is not something the layout
 * can know or needs to.
 *
 * Which is also why there is no preference here for a workspace that has no
 * instance on it yet. Every slot gets filled either way; a preference would
 * only change which of three identical terminals ends up on which screen,
 * and the saved layout is a better answer to that than the order the
 * applications happened to start in. */
function claimSlot(id, app, tag = null) {
  if (slotsPending === 0 || (!app && !tag)) return false;

  for (const [n, root] of workspaces) {
    for (const [leaf] of walk(root)) {
      const identityMatches = leaf.tag ? tag === leaf.tag : leaf.app === app;
      if (leaf.id < 0 && identityMatches) {
        leaf.id = id;
        const view = views.get(id);
        if (view && leaf.pseudotile) view.pseudotile = leaf.pseudotile;
        delete leaf.app;
        delete leaf.tag;
        delete leaf.pseudotile;
        slotsPending--;
        return true;
      }
    }
  }
  return false;
}

/* The place a floating window left behind, if it had one. Returns the rect to
 * reopen it at, or null. */
function claimFloatSlot(id, app, tag = null) {
  if (floatSlots.length === 0 || (!app && !tag)) return null;

  const at = floatSlots.findIndex((slot) => slot.tag ? slot.tag === tag : slot.app === app);
  if (at < 0) return null;

  const [slot] = floatSlots.splice(at, 1);
  clampRestoredFloatingRect(slot);
  return slot;
}

/* A restored floating rect is clamped to the output it is about to be drawn
 * on. setFloating clamps the size but not the corner, so a saved x of 1e300
 * (or a value that JSON parsed to Infinity) would otherwise reach the DOM
 * style; and the bounds here are the same ones a drag allows. Fields that were
 * not valid are simply absent, and setFloating's own centring applies. */
function clampRestoredFloatingRect(slot) {
  // The output the workspace is on, or the same fallback setFloating will
  // use for a workspace no output hosts yet.
  const output = outputs.get(
    hostOfWorkspace(slot.workspace) ?? activeOutputName());
  const area = output?.windowsEl?.getBoundingClientRect?.();
  if (!area) return;
  const width = Number.isFinite(area.width) && area.width > 0 ? area.width : null;
  const height = Number.isFinite(area.height) && area.height > 0 ? area.height : null;

  if (width !== null && Number.isFinite(slot.width)) {
    slot.width = Math.max(1, Math.min(slot.width, width));
  }
  if (height !== null && Number.isFinite(slot.height)) {
    slot.height = Math.max(1, Math.min(slot.height, height));
  }
  if (width !== null && Number.isFinite(slot.x)) {
    const frame = Number.isFinite(slot.width) ? slot.width : width;
    const minX = Math.min(0, 40 - frame);
    const maxX = Math.max(0, width - 40);
    slot.x = Math.max(minX, Math.min(slot.x, maxX));
  }
  if (height !== null && Number.isFinite(slot.y)) {
    slot.y = Math.max(0, Math.min(slot.y, height - 40));
  }
}

/* Move one window to a workspace, without it having to be focused first. */
function moveViewToWorkspace(id, n) {
  if (!views.has(id)) return false;
  n = ensureWorkspace(Number(n));
  if (n === null) return false;
  const from = workspaceOf(id);
  if (from === n) return false;
  dissolveSwallow(id);

  const floating = floatingOf(id);
  if (floating) {
    floating.workspace = n;
  } else {
    removeLeaf(id);
    /* Arriving on a workspace lands as a new column at the end of its strip. */
    const root = workspaceRoot(n);
    root.dir = 'horizontal';
    const leaf = newLeaf(id);
    leaf.width = COLUMN_WIDTHS[1];
    root.children.push(leaf);
  }

  /* Fullscreen is recorded per workspace, so it has to travel with the window.
     Left behind, the workspace it came from goes on claiming a fullscreen
     window that is no longer there — bar hidden, and a layout drawn around a
     view it cannot find — while the window arrives on the new workspace as an
     ordinary one. */
  if (from !== null && fullscreens.get(from) === id) {
    fullscreens.delete(from);
    fullscreens.set(n, id);
  }
  if (from !== null && maximized.get(from) === id) {
    maximized.delete(from);
    maximized.set(n, id);
  }

  treeGeneration++;
  return true;
}

/* Move the strip under the fingers. Live input supplies a cumulative screen
 * distance and the legacy command supplies one delta; the shell owns limits. */
function gestureScroll(dx, capturedWorkspace = null, startOffset = null) {
  if (!Number.isFinite(dx)) return;
  if (startOffset !== null && !Number.isFinite(startOffset)) return;
  const output = capturedWorkspace === null
    ? outputs.get(activeOutputName())
    : outputs.get(hostOfWorkspace(capturedWorkspace));
  if (!output) return;
  const workspace = capturedWorkspace ?? output.workspace;
  if (capturedWorkspace === null && layoutModeOf(workspace) !== 'scrolling') return;

  const at = startOffset ?? (scrollOffsets.get(workspace) ?? 0);
  const next = at + dx;
  /* Clamped in renderStrip against the real strip length, which is only known
     once the columns have been measured. Never store a non-finite offset: an
     overflowing delta would otherwise poison every later scroll position. */
  if (!Number.isFinite(next)) return;
  gestureWorkspace = workspace;
  scrollOffsets.set(workspace, Math.max(0, next));
  gestureRelayout();
}

/* The gesture ended. Focus whichever column the strip was left on, so the
 * ordinary follow logic agrees with where the user put it — otherwise the next
 * relayout would scroll back to wherever focus happened to be. */
function gestureSettle() {
  const workspace = gestureWorkspace;
  gestureWorkspace = null;
  if (workspace === null) return;

  const root = workspaceRoot(workspace);
  const columns = root.children.filter(hasLayoutView);
  if (columns.length === 0) return;
  const area = windowsContentAreaOf(workspace);
  if (!area) return;

  const contentWidth = Math.max(0, area.right - area.left);
  const gap = gapPx(workspace);
  const scroll = scrollOffsets.get(workspace) ?? 0;
  const centre = scroll + contentWidth / 2;

  /* Whichever live column contains (or sits nearest to, when `centre` lands on
     the divider gap between two columns) the middle of the content area,
     measured with the exact column widths and gaps `renderStrip` builds. */
  let offset = 0;
  let landed = columns[columns.length - 1];
  for (let i = 0; i < columns.length; i++) {
    const column = columns[i];
    const share = Number.isFinite(column.width)
      ? column.width : COLUMN_WIDTHS[1];
    const width = Math.max(1,
      Math.round((contentWidth + gap) * share - gap));
    const cutoff = i + 1 < columns.length
      ? offset + width + gap / 2
      : Infinity;
    if (centre < cutoff) {
      landed = column;
      break;
    }
    offset += width + gap;
  }

  /* An empty column has no leaf to focus. Reviving prunes those, but a tree
     can still be emptied by a live command between renders. */
  const first = landed.type === 'leaf' ? null : walk(landed).next().value;
  if (landed.type !== 'leaf' && !first) return;
  const id = landed.type === 'leaf' ? landed.id : first[0].id;
  /* A negative id is still an unclaimed slot, and a removed view has no
     window to focus; neither belongs on the compositor's focus channel. */
  if (id >= 0 && views.has(id)) send({ type: 'view.focus', id });
  relayoutAll();
}

/* Step to the next or previous workspace on the active output, for a vertical
 * three-finger swipe.
 *
 * Named apart from outputs.js's stepWorkspace(name, delta): the shell is a set
 * of classic scripts sharing one scope, so two functions of the same name are
 * one function — whichever loaded last — and the caller of the other one is
 * then passing arguments nobody reads. */
function stepWorkspaceOnActive(delta) {
  const name = activeOutputName();
  const output = outputs.get(name);
  if (!output) return;

  stepWorkspace(name, delta);
}
