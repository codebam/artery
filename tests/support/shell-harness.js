/* SPDX-License-Identifier: MIT
 *
 * Shared fake-DOM harness for the shell tests.
 *
 * The shell is a set of ordered classic scripts that expect a browser. This
 * module builds just enough of one for Node to evaluate the real shell
 * unmodified: a tiny element stub, a document with the roots index.html
 * provides, and a window message pump. Nothing here renders pixels; the tests
 * use it to inspect the structure and messages the shell produces.
 *
 * createShellHarness() installs the browser globals and returns the handles
 * and helpers a test drives it with.
 */
'use strict';

/* Assertion helper shared by shell test files. */
function check(label, cond) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${label}`);
  if (!cond) process.exitCode = 1;
}

function createShellHarness() {
  let idSeq = 0;
  /* The element the shell last asked to focus. One global because a real
     document has one focus, and the pickers hand it back and forth. */
  let focusedEl = null;

  /* Whether a stub node descends from one of the page's top-level elements.
     Kept as a free function rather than a property on `El`: tests override
     `el.isConnected` directly on a node to model a detached view, and a
     prototype getter would swallow those assignments. */
  function isInDocument(el) {
    for (let node = el; node; node = node.parentElement) {
      if (node._connected) return true;
    }
    return false;
  }

  class El {
    constructor(tag, namespaceURI = 'http://www.w3.org/1999/xhtml') {
      this.tagName = tag;
      this.namespaceURI = namespaceURI;
      this.children = [];
      this.parentElement = null;
      const props = {};
      this.style = new Proxy(props, {
        set: (t, k, v) => { t[k] = v; return true; },
        get: (t, k) => {
          if (k === 'setProperty') return (n, v) => { t[n] = v; };
          if (k === 'getPropertyValue') return (n) => t[n] ?? '';
          if (k === 'removeProperty') return (n) => { delete t[n]; };
          return t[k] ?? '';
        },
      });
      this.dataset = {};
      this._classes = new Set();
      this.hidden = false;
      this.textContent = '';
      this._id = ++idSeq;
      this.listeners = {};
      /* Attributes, which until the shell started writing ARIA onto its rows
         nothing here needed: a class list and a `hidden` flag were the whole of
         what the shell set. They are a plain object rather than a Map because
         the assertions read them by name and `attrs['aria-selected']` is what a
         test wants to write. */
      this.attrs = {};
      /* Where the keyboard is. `focus()` records it rather than moving anything,
         because there is no engine here to move it in — what a test needs to
         know is which element the shell *asked* for, which is exactly the
         question a lost focus ring turns into. */
      this._focused = false;
      /* Top-level elements from index.html are marked as being in the document
         below; a node is connected when it is one of those or descends from
         one. A real browser silently ignores focus() on a detached node, and a
         stub that accepted it hid the lock box's call-before-append bug. */
      this._connected = false;
    }
    setAttribute(name, value) {
      this.attrs[name] = String(value);
      if (name === 'class') this.className = value;
    }
    getAttribute(name) { return this.attrs[name] ?? null; }
    removeAttribute(name) { delete this.attrs[name]; }
    focus() {
      if (!isInDocument(this)) return;
      if (focusedEl && focusedEl !== this) focusedEl._focused = false;
      focusedEl = this;
      this._focused = true;
    }
    blur() { this._focused = false; if (focusedEl === this) focusedEl = null; }
    /* A real click, invented. The shell's keyboard navigation activates a row by
       clicking it — one path from "chosen" to "sent", whether a pointer or an
       arrow key chose it — so a stub with no `click()` would make every keyboard
       test silently assert nothing at all. */
    click() { this.dispatch('click', {}); }
    scrollIntoView(...args) { this._scrollIntoView = args; }
    dispatch(type, event = {}) {
      for (const fn of this.listeners[type] ?? []) {
        fn({ target: this, preventDefault() {}, stopPropagation() {}, ...event });
      }
    }
    get className() { return [...this._classes].join(' '); }
    set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
    /* Whether this element matches a simple selector (a tag, `.class` or `*`),
       or any of a comma-separated list. Enough for the wallpaper sampler's
       strip list and its canvas search. */
    matches(sel) {
      return String(sel).split(',').some((part) => {
        const want = part.trim();
        if (!want) return false;
        if (want === '*') return true;
        if (want.startsWith('.')) return this._classes.has(want.slice(1));
        return this.tagName === want;
      });
    }
    closest(sel) {
      for (let el = this; el; el = el.parentElement) {
        if (el.matches?.(sel)) return el;
      }
      return null;
    }
    get classList() {
      const self = this;
      return {
        add: (...c) => c.forEach((x) => self._classes.add(x)),
        remove: (...c) => c.forEach((x) => self._classes.delete(x)),
        toggle: (c, on) => { on ? self._classes.add(c) : self._classes.delete(c); },
        contains: (c) => self._classes.has(c),
      };
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n === undefined || n === null) continue;
        if (n.parentElement) n.parentElement.remove_child(n);
        n.parentElement = this;
        this.children.push(n);
      }
    }
    /* The neighbouring node in the parent, for the shell surfaces that place a
       sibling node after another one. `null` at
       the end of a parent and for a node that is not attached, as in a real
       document. */
    get nextSibling() {
      const siblings = this.parentElement?.children ?? [];
      const at = siblings.indexOf(this);
      return at === -1 ? null : (siblings[at + 1] ?? null);
    }
    insertBefore(node, reference) {
      if (node.parentElement) node.parentElement.remove_child(node);
      node.parentElement = this;
      const at = reference ? this.children.indexOf(reference) : -1;
      if (at === -1) this.children.push(node);
      else this.children.splice(at, 0, node);
    }
    /* Detaching clears the child's own pointer back, the way a real DOM node's
       `parentNode` goes null when it is taken out: code that removes an element
       and later puts it back asks whether it is attached, and a stub that left
       the old parent in place would answer yes for a node nothing can see. */
    remove_child(n) {
      this.children = this.children.filter((c) => c !== n);
      if (n.parentElement === this) n.parentElement = null;
      if (focusedEl && (focusedEl === n || !isInDocument(focusedEl))) {
        focusedEl._focused = false;
        focusedEl = null;
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentElement = null;
      this.children = [];
      if (focusedEl && !isInDocument(focusedEl)) {
        focusedEl._focused = false;
        focusedEl = null;
      }
      this.append(...nodes);
    }
    remove() { if (this.parentElement) this.parentElement.remove_child(this); }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
    /* Taken off again, which until the shell started rebinding a surface's keys
       on a page-level element nothing here needed. A stub that accepted the
       removal and did not perform it would let exactly the bug this exists to
       catch — a handler per opening, on an element that outlives them all —
       pass silently. */
    removeEventListener(type, fn) {
      this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
    }
    /* First match in document order: a real `querySelector` walks the tree
       depth-first, and a stub that walked it breadth-first would answer
       differently — the shallower of two matches wins here. Order is part of
       what the shell relies on, so it is part of what this stub has to
       reproduce. */
    querySelector(sel) {
      const want = sel.replace(/^\./, '');
      const hit = (el) => el._classes.has(want) || el.tagName === want;
      const walk = (el) => {
        for (const c of el.children) {
          if (hit(c)) return c;
          const found = walk(c);
          if (found) return found;
        }
        return null;
      };
      return walk(this);
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (el) => {
        for (const c of el.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    getBoundingClientRect() {
      /* Overridable per element, so a test can place a window off the edge of
       * its output and check what gets clipped. */
      const r = this.__rect ??
        { left: 0, top: 0, width: 1920, height: 1050 };
      return { ...r, x: r.left, y: r.top };
    }
    cloneNode(deep = false) {
      const copy = new El(this.tagName, this.namespaceURI);
      copy._classes = new Set(this._classes);
      copy.hidden = this.hidden;
      copy.textContent = this.textContent;
      copy.attrs = { ...this.attrs };
      copy.dataset = { ...this.dataset };
      if (deep) {
        for (const child of this.children) copy.append(child.cloneNode(true));
      }
      return copy;
    }
  }

  function buildDesktop() {
    const root = new El('div');
    const main = new El('main');
    main.className = 'desktop';
    for (const c of ['windows', 'empty', 'notifications', 'status-osd']) {
      const el = new El('div');
      el.className = `${c} module`;
      if (c === 'status-osd') {
        el.hidden = true;
        for (const childClass of ['status-osd-icon', 'status-osd-meter',
          'status-osd-value']) {
          const child = new El('span');
          child.className = childClass;
          if (childClass === 'status-osd-meter') {
            const level = new El('span');
            level.className = 'status-osd-level';
            child.append(level);
          }
          el.append(child);
        }
      }
      main.append(el);
    }
    /* The bar, nested as index.html nests it rather than flattened alongside
       everything else. The shell finds all of these with querySelector either
       way, but its entrance animation walks the two halves for the modules to
       deal out — so a flat desktop would leave that code running against nothing
       here and against real markup on a real screen. */
    const bar = new El('div');
    bar.className = 'bar';
    const barLeft = new El('div');
    barLeft.className = 'bar-left';
    for (const c of ['workspaces', 'taskbar']) {
      const child = new El('div');
      child.className = `${c} module`;
      barLeft.append(child);
    }
    bar.append(barLeft);

    const barCenter = new El('div');
    barCenter.className = 'bar-center';
    bar.append(barCenter);

    const barEnd = new El('div');
    barEnd.className = 'bar-end';
    const barRight = new El('div');
    barRight.className = 'bar-right';
    for (const c of ['mode', 'tray', 'clock', 'cpu', 'memory', 'load',
      'disk', 'net']) {
      const child = new El('div');
      child.className = `${c} module`;
      barRight.append(child);
    }
    const notificationsEntry = new El('button');
    notificationsEntry.className = 'notifications-entry module';
    notificationsEntry.setAttribute('type', 'button');
    notificationsEntry.setAttribute('aria-label', 'Notifications');
    notificationsEntry.setAttribute('aria-expanded', 'false');
    notificationsEntry.textContent = '󰂚';
    barRight.append(notificationsEntry);
    barEnd.append(barRight);
    bar.append(barEnd);

    main.append(bar);
    root.append(main);
    return root;
  }

  function buildWindow() {
    const root = new El('div');
    const section = new El('section');
    section.className = 'window';
    const viewport = new El('div');
    viewport.className = 'viewport';
    section.append(viewport);
    root.append(section);
    return root;
  }

  const sent = [];
  /* The compositor answers a view.focus request with a view.focused event. The
   * shell relies on that round trip — its own focusedId only moves when the
   * event comes back — so the stub has to close the loop or every test runs with
   * a stale focus. */
  const pendingFocus = [];
  /* A focus echo a test wants *not* to arrive yet. The real compositor answers
   * promptly and a test that always drains hides the window in which the shell
   * has asked for focus but not been told: that is exactly the window in which a
   * newly opened window used to be placed off screen, so it has to be reachable
   * here too. See the scrolling test for what is asserted while it is held. */
  let holdFocusEcho = false;
  const outputsEl = new El('div');
  /* Held rather than made inline, so a test can look at what the chooser drew. */
  const screencastEl = new El('div');
  /* And the same for the notification strip, which additionally has to be one
     element rather than a fresh one per lookup: what a dismissal leaves behind
     is only visible if the container is the one the shell appended to. */
  const notificationsEl = new El('div');
  /* And the tray menu, for the same reason: what a click on a row leaves behind
     is only visible if the element is the one the shell drew into. */
  const trayMenuEl = new El('div');
  /* And the clipboard picker. */
  const clipboardEl = new El('div');
  /* And the launcher, on the same terms: what a launch leaves behind is only
     visible if the element the shell drew into is the one the test reads back. */
  const launcherEl = new El('div');
  /* And the notification centre, for the same reason: what a forget leaves
     behind is only visible if the element the shell drew into is the one the
     test reads back. */
  const notificationCentreEl = new El('div');
  /* And the lock screen, on the same terms: whether it is up, what it says and
     what it sends are only visible if the element the shell drew into is the one
     the test reads back. */
  const lockEl = new El('div');
  const headEl = new El('head');
  /* And the moving wallpaper's video element, on the same terms: which URL it
     was given, whether it is hidden and whether it is playing are only visible
     if the element the shell drives is the one the test reads back. The media
     methods are not in the generic stub because nothing else in the shell is a
     media element; they record what they were asked to do, which is the part
     this harness can check. */
  const wallpaperMediaEl = new El('video');
  wallpaperMediaEl.id = 'wallpaper-media';
  wallpaperMediaEl._playing = false;
  wallpaperMediaEl._loads = 0;
  wallpaperMediaEl.play = function () {
    this._playing = true;
    return { catch() {} };
  };
  wallpaperMediaEl.pause = function () { this._playing = false; };
  wallpaperMediaEl.load = function () { this._loads++; };
  const desktopTemplate = { content: { cloneNode: () => buildDesktop() } };
  const windowTemplate = { content: { cloneNode: () => buildWindow() } };

  /* The FLIP inverts positions, forces a reflow, then releases — all in one
   * synchronous batch, so by the time relayout returns every transform is back
   * to ''. The reflow is the only moment the inverted state exists, and reading
   * documentElement.offsetWidth is what triggers it, so that read is where the
   * state gets sampled. */
  let flipSnapshot = null;
  const documentElement = new El('html');
  Object.defineProperty(documentElement, 'offsetWidth', {
    get() {
      flipSnapshot = new Map();
      for (const [id, view] of globalThis.__shell?.views ?? []) {
        flipSnapshot.set(id, view.el.style.transform);
      }
      return 0;
    },
  });

  /* The roots index.html puts in the document. A real DOM also has <body>
     above these; marking each top-level element connected is enough to make
     `El.focus()` refuse a node that has not been appended to one of them. */
  for (const root of [
    documentElement, headEl, outputsEl, screencastEl, notificationsEl,
    trayMenuEl, clipboardEl, launcherEl, notificationCentreEl,
    lockEl, wallpaperMediaEl,
  ]) {
    root._connected = true;
  }

  const documentListeners = {};
  global.document = {
    documentElement,
    head: headEl,
    get activeElement() {
      return focusedEl && isInDocument(focusedEl) ? focusedEl : null;
    },
    getElementById: (id) => ({
      outputs: outputsEl,
      notifications: notificationsEl,
      screencast: screencastEl,
      'tray-menu': trayMenuEl,
      clipboard: clipboardEl,
      launcher: launcherEl,
      'notification-centre': notificationCentreEl,
      lock: lockEl,
      'wallpaper-media': wallpaperMediaEl,
      'desktop-template': desktopTemplate,
      'window-template': windowTemplate,
    }[id]),
    createElement: (tag) => new El(tag),
    createElementNS: (ns, tag) => new El(tag, ns),
    /* Listeners on the document itself, which the shell uses for the things
       that hold for the whole desktop rather than for one element — the
       right-click menu it turns off. Recorded so a test can fire one. */
    addEventListener: (type, fn) => { (documentListeners[type] ??= []).push(fn); },
    removeEventListener: (type, fn) => {
      documentListeners[type] = (documentListeners[type] ?? [])
        .filter((f) => f !== fn);
    },
  };

  const windowListeners = {};
  /* What the shell re-dispatches queued messages with: the replay in
   * finishLayoutConfig hands each pending one back to the window as a
   * CustomEvent, so the stub needs both halves of that or the replay path is
   * untestable — and it is the path a wedged desktop is wedged behind. */
  global.CustomEvent = class {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  global.window = {
    webkit: { messageHandlers: { viewport: { postMessage: (m) => {
      const msg = JSON.parse(m);
      sent.push(msg);
      if (msg.type === 'view.focus') pendingFocus.push(msg.id);
    } } } },
    addEventListener: (type, fn) => { (windowListeners[type] ??= []).push(fn); },
    removeEventListener: (type, fn) => {
      windowListeners[type] = (windowListeners[type] ?? []).filter((f) => f !== fn);
    },
    dispatchEvent: (event) => {
      for (const fn of windowListeners[event.type] ?? []) fn(event);
      return true;
    },
  };
  global.ResizeObserver = class { observe() {} unobserve() {} };
  /* Frame callbacks run inline, and a timestamp is supplied because the fade
   * tween is driven by elapsed time. It advances by a frame each call so the
   * tween terminates instead of spinning at t=0. */
  let fakeClock = 0;
  global.requestAnimationFrame = (fn) => { fakeClock += 16; fn(fakeClock); };
  global.performance = { now: () => fakeClock };
  /* The reduced-motion query, as a test can drive it. One shared
     MediaQueryList stands in for every query the shell asks about — the
     shell only ever asks this one — so a test can flip `matches` and fire
     `change` at the listeners the shell registered, exactly as an engine
     does when the system setting moves under a running page. `media`
     answers the query it was asked; `matches` is set before firing. */
  const reducedMotionQuery = {
    media: '(prefers-reduced-motion: reduce)',
    matches: false,
    listeners: [],
    addEventListener(type, fn) { if (type === 'change') this.listeners.push(fn); },
    removeEventListener(type, fn) {
      if (type === 'change') {
        this.listeners = this.listeners.filter((f) => f !== fn);
      }
    },
  };
  global.matchMedia = (query) => ({
    ...reducedMotionQuery,
    media: query,
    get matches() { return reducedMotionQuery.matches; },
    /* Spread copies addEventListener by value; these close over the shared
       list instead, or registering on the copy would register nowhere. */
    addEventListener: (type, fn) => reducedMotionQuery.addEventListener(type, fn),
    removeEventListener: (type, fn) =>
      reducedMotionQuery.removeEventListener(type, fn),
  });
  /* Flip the system setting and tell the shell its query changed, the way
     an engine does. */
  function setReducedMotion(matches) {
    reducedMotionQuery.matches = matches;
    for (const fn of [...reducedMotionQuery.listeners]) {
      fn({ matches, media: reducedMotionQuery.media });
    }
  }

  /* The headless DOM deliberately has no Element.animate: motion.js must treat
   * that as a no-op fallback (an entrance simply appears, an exit removes its
   * element at once). Tests that need a hung animation install a temporary
   * animate stub of their own. */

  /* --- event pump ----------------------------------------------------- */
  function emit(message) {
    /* Before the message and again after it. The compositor answers a
       view.focus before it sends whatever happens next, so a round trip the
       shell asked for outside an emit — a picker closing on a click, which
       hands the keyboard back — has to have completed by the time the next
       message is delivered. Draining only afterwards made that answer arrive
       *after* the next event instead of before it, which showed up as a tray
       menu that opened and was immediately closed again by the view.focused
       belonging to the picker that closed before it. */
    drainFocus();
    for (const fn of windowListeners.viewport ?? []) fn({ detail: message });
    drainFocus();
  }

  /* Bounded, because a shell bug that focuses in a loop should fail the test
     rather than hang it. */
  function drainFocus() {
    if (holdFocusEcho) return;
    for (let guard = 0; pendingFocus.length > 0 && guard < 20; guard++) {
      const id = pendingFocus.shift();
      for (const fn of windowListeners.viewport ?? []) {
        fn({ detail: { type: 'view.focused', id } });
      }
    }
  }
  return {
    El,
    isInDocument,
    buildDesktop,
    buildWindow,
    sent,
    pendingFocus,
    windowListeners,
    documentListeners,
    document: global.document,
    window: global.window,
    documentElement,
    headEl,
    outputsEl,
    screencastEl,
    notificationsEl,
    trayMenuEl,
    clipboardEl,
    launcherEl,
    notificationCentreEl,
    lockEl,
    wallpaperMediaEl,
    desktopTemplate,
    windowTemplate,
    reducedMotionQuery,
    setReducedMotion,
    emit,
    drainFocus,
    check,
    /* Mutable harness state. Property access keeps the test file and the
       harness looking at the same live values. */
    get holdFocusEcho() { return holdFocusEcho; },
    set holdFocusEcho(v) { holdFocusEcho = v; },
    get flipSnapshot() { return flipSnapshot; },
    set flipSnapshot(v) { flipSnapshot = v; },
    get focusedEl() { return focusedEl; },
    get clock() { return fakeClock; },
    set clock(v) { fakeClock = v; },
  };
}

module.exports = { createShellHarness, check };
