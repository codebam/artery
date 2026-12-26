'use strict';

/*
 * Unit tests for the bar's formatting, clock, chrome/widget, battery and
 * weather helpers in data/shell/bar.js. Runs the real script inside isolated
 * vm contexts with a deterministic clock/timer queue and stubbed fetch.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BAR_PATH = path.resolve(__dirname, '..', 'data', 'shell', 'bar.js');
const BAR_SOURCE = fs.readFileSync(BAR_PATH, 'utf8');
const WEATHER_REFRESH = 15 * 60 * 1000;
const WEATHER_FAILURE_RETRY = 5 * 60 * 1000;
const WEATHER_TIMEOUT = 10 * 1000;

function matchesSelector(el, selector) {
  if (!el || el.nodeType === 3) return false;
  const parts = selector.trim().split(/\s+/);
  const last = parts[parts.length - 1];
  if (last.startsWith('.')) return el.classList.contains(last.slice(1));
  if (last.startsWith('#')) return el.getAttribute('id') === last.slice(1);
  return el.tagName === last.toUpperCase();
}

class FakeElement {
  constructor(tag = 'span') {
    this.tagName = String(tag).toUpperCase();
    this._classSet = new Set();
    this.dataset = {};
    this.style = {};
    this.textContent = '';
    this.title = '';
    this.hidden = false;
    this.children = [];
    this.parentElement = null;
    this.attrs = {};
    this._listeners = Object.create(null);
    const self = this;
    this.classList = {
      add(...cs) { for (const c of cs) self._classSet.add(c); },
      remove(...cs) { for (const c of cs) self._classSet.delete(c); },
      contains(c) { return self._classSet.has(c); },
      toggle(c, force) {
        const on = force === undefined ? !self._classSet.has(c) : Boolean(force);
        if (on) self._classSet.add(c);
        else self._classSet.delete(c);
        return on;
      },
    };
  }

  get className() { return [...this._classSet].join(' '); }
  set className(value) {
    this._classSet = new Set(String(value).split(/\s+/).filter(Boolean));
  }

  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }

  appendChild(node) { this.append(node); return node; }

  remove() {
    if (this.parentElement) {
      const p = this.parentElement;
      p.children = p.children.filter((c) => c !== this);
      this.parentElement = null;
    }
  }

  replaceChildren(...nodes) {
    for (const child of [...this.children]) child.remove();
    this.append(...nodes);
  }

  _matchesDeep(selector) {
    const out = [];
    for (const child of this.children) {
      if (matchesSelector(child, selector)) out.push(child);
      out.push(...child._matchesDeep(selector));
    }
    return out;
  }

  querySelector(selector) {
    return this._matchesDeep(selector)[0] ?? null;
  }

  querySelectorAll(selector) {
    return this._matchesDeep(selector);
  }

  setAttribute(k, value) {
    const v = String(value);
    if (k === 'class') this.className = v;
    else this.attrs[k] = v;
  }

  getAttribute(k) {
    if (k === 'class') return this.className || null;
    return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null;
  }

  removeAttribute(k) { delete this.attrs[k]; }
  hasAttribute(k) { return Object.hasOwn(this.attrs, k); }

  addEventListener(type, fn) {
    (this._listeners[type] ||= []).push(fn);
  }

  removeEventListener(type, fn) {
    this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn);
  }

  dispatch(type, event = {}) {
    const e = {
      type,
      stopPropagation() {},
      preventDefault() {},
      ...event,
    };
    for (const fn of [...(this._listeners[type] || [])]) fn(e);
  }

  click() { this.dispatch('click'); }
}

function createFakeClock(startMs) {
  let now = startMs;
  let nextId = 1;
  const timers = new Map();

  function setTimeoutFake(fn, ms = 0, ...args) {
    const id = nextId++;
    const delay = Math.max(0, Number(ms) || 0);
    timers.set(id, { id, fn, ms: delay, due: now + delay, args });
    return id;
  }

  function clearTimeoutFake(id) {
    timers.delete(id);
  }

  function nextDue(upto) {
    let best = null;
    for (const t of timers.values()) {
      if (t.due > upto) continue;
      if (!best || t.due < best.due || (t.due === best.due && t.id < best.id)) best = t;
    }
    return best;
  }

  return {
    now: () => now,
    setNow(ms) { now = ms; },
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    pending: () => [...timers.values()].sort((a, b) => a.due - b.due || a.id - b.id),
    runNext() {
      const t = nextDue(Infinity);
      if (!t) return false;
      timers.delete(t.id);
      now = Math.max(now, t.due);
      t.fn(...t.args);
      return true;
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const t = nextDue(target);
        if (!t) break;
        timers.delete(t.id);
        now = Math.max(now, t.due);
        t.fn(...t.args);
      }
      now = target;
    },
  };
}

function createElement(tag) { return new FakeElement(tag); }

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 40) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

const API_EXPORTS = `
({
  formatBytes, showStatusOsd, syncButtons, renderBarModules, syncBarWidgets,
  syncBarRight, renderBarWidgets, barOnScreen, anyBarClockOnScreen,
  nextClockBoundary, earliestBoundary, nextClockTickAt, renderClocks,
  nextCalendarMidnight, batteryText, checkLowBattery, batteryTimeRemaining,
  forgetLowBatteryToast, weatherText, weatherDefsOnScreen, weatherKeyActive,
  refreshWeather, armWeatherRefresh, fetchWeather, geocode, weatherLine,
  condition, widgetTitle,
  lowBatteryWarned, lowBatteryToastIds, weatherCache,
  getBarItems: () => barItems,
  setBarItems: (v) => { barItems = v; },
  getBarWidgets: () => barWidgets,
  setBarWidgets: (v) => { barWidgets = v; },
  getWeatherTimer: () => weatherTimer,
  getLowBatteryToastIds: () => [...lowBatteryToastIds.entries()],
});`;

function createBarSandbox(options = {}) {
  const startMs = options.now ?? Date.UTC(2026, 11, 25, 12, 0, 0, 0);
  const clock = createFakeClock(startMs);
  const overlays = [];
  const documentObj = {
    createElement: (tag) => new FakeElement(tag),
    getElementById: () => null,
  };
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(clock.now());
      else super(...args);
    }
    static now() { return clock.now(); }
  }

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    Date: FakeDate,
    AbortController,
    AbortSignal,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    document: documentObj,
    outputs: new Map(),
    lastStatus: {},
    currentMode: 'default',
    powerState: null,
    networkState: null,
    trayItems: [],
    trayMenuOpen: null,
    notificationDndManual: false,
    calendarOpen: false,
    statusOsdTimer: null,
    statusOsdOutput: null,
    mprisPlayer: null,
    aiUsage: new Map(),
    aiAuth: new Map(),
    widgetRegistry: new Map(),
    setOverlay: (...args) => { overlays.push(args); },
    clockTextCached: () => '12:00',
    animateModeIn: () => {},
    displaySsid: (s) => s,
  };
  // Optional host overrides (showNotification / dropNotification / fetch / clock helpers).
  for (const [k, v] of Object.entries(options.globals || {})) sandbox[k] = v;

  vm.createContext(sandbox);
  vm.runInContext(BAR_SOURCE, sandbox, { filename: 'bar.js' });
  const api = vm.runInContext(API_EXPORTS, sandbox);

  return { sandbox, api, clock, overlays, document: documentObj };
}

function makeBarOutput(name, { barHidden = false, fullscreen = false, withModules = true } = {}) {
  const el = createElement('div');
  if (barHidden) el.classList.add('bar-hidden');
  if (fullscreen) el.classList.add('has-fullscreen');
  const barEl = createElement('div');
  const right = createElement('div');
  right.className = 'bar-right';
  barEl.append(right);
  const output = { name, el, barEl, barRight: right };
  if (withModules) {
    output.modules = {};
    for (const key of ['clock', 'cpu', 'memory', 'load', 'disk', 'net']) {
      const m = createElement('span');
      m.className = `module ${key}`;
      output.modules[key] = m;
    }
    output.modeEl = createElement('span');
    output.modeEl.className = 'mode';
  }
  return output;
}

function makeDefaultBarOutput(name) {
  const output = makeBarOutput(name);
  const container = output.barRight;
  const defaults = {};
  for (const cls of ['mode', 'tray', 'dnd', 'clock', 'cpu', 'memory', 'load', 'disk', 'net']) {
    const node = createElement(cls === 'dnd' ? 'button' : 'span');
    node.className = cls === 'mode' ? 'mode' : `module ${cls}`;
    defaults[cls] = node;
    container.append(node);
  }
  output.modules = {
    tray: defaults.tray, dnd: defaults.dnd, clock: defaults.clock,
    cpu: defaults.cpu, memory: defaults.memory, load: defaults.load,
    disk: defaults.disk, net: defaults.net,
  };
  output.modeEl = defaults.mode;
  return { output, defaults, container };
}

/* ------------------------------------------------------------------------ */

describe('formatBytes', () => {
  it('formats zero, negative and non-finite values as 0B', () => {
    const { api, clock } = createBarSandbox();
    assert.equal(api.formatBytes(0), '0B');
    assert.equal(api.formatBytes(-5), '0B');
    assert.equal(api.formatBytes(-0.001), '0B');
    assert.equal(api.formatBytes(NaN), '0B');
    assert.equal(api.formatBytes(Infinity), '0B');
    assert.equal(api.formatBytes(-Infinity), '0B');
    assert.equal(api.formatBytes(undefined), '0B');
    assert.equal(api.formatBytes('1024'), '0B');
    assert.equal(clock.pending().length, 0);
  });

  it('carries rounding across unit boundaries and formats small decimals', () => {
    const { api } = createBarSandbox();
    assert.equal(api.formatBytes(9.94), '9.9B');
    assert.equal(api.formatBytes(9.95), '10B');
    assert.equal(api.formatBytes(9.96), '10B');
    assert.equal(api.formatBytes(1023.4), '1023B');
    assert.equal(api.formatBytes(1023.96), '1.0K');
    assert.equal(api.formatBytes(1024), '1.0K');
    assert.equal(api.formatBytes(1024 ** 2), '1.0M');
    assert.equal(api.formatBytes(1536), '1.5K');
  });

  it('formats TB and clamps at the T unit', () => {
    const { api } = createBarSandbox();
    assert.equal(api.formatBytes(1024 ** 4), '1.0T');
    assert.equal(api.formatBytes(2.5 * 1024 ** 4), '2.5T');
    assert.equal(api.formatBytes(12 * 1024 ** 4), '12T');
    assert.equal(api.formatBytes(1023.96 * 1024 ** 3), '1.0T');
    assert.equal(api.formatBytes(1024 ** 5), '1024T');
  });
});

/* ------------------------------------------------------------------------ */

describe('clock helpers and rendering', () => {
  it('nextClockBoundary floors to the next unit boundary', () => {
    const { api } = createBarSandbox();
    assert.equal(api.nextClockBoundary(100000, 60000), 120000);
    assert.equal(api.nextClockBoundary(60000, 60000), 120000);
    assert.equal(api.nextClockBoundary(0, 1000), 1000);
    assert.equal(api.nextClockBoundary(12345, 1000), 13000);
    assert.equal(api.nextClockBoundary(999, 1000), 1000);
  });

  it('earliestBoundary handles null and picks the smaller deadline', () => {
    const { api } = createBarSandbox();
    assert.equal(api.earliestBoundary(null, 500), 500);
    assert.equal(api.earliestBoundary(300, 500), 300);
    assert.equal(api.earliestBoundary(800, 500), 500);
    assert.equal(api.earliestBoundary(500, 500), 500);
  });

  it('barOnScreen checks element presence, bar-hidden and has-fullscreen', () => {
    const { api } = createBarSandbox();
    assert.equal(api.barOnScreen({ el: null }), false);
    assert.equal(api.barOnScreen({}), false);
    assert.equal(api.barOnScreen({ el: createElement('div') }), true);
    assert.equal(api.barOnScreen({ el: makeBarOutput('a', { barHidden: true }).el }), false);
    assert.equal(api.barOnScreen({ el: makeBarOutput('b', { fullscreen: true }).el }), false);
  });

  it('anyBarClockOnScreen ignores missing modules and off-screen bars', () => {
    const { api, sandbox } = createBarSandbox();
    assert.equal(api.anyBarClockOnScreen(), false);
    sandbox.outputs.set('no-modules', { el: createElement('div') });
    sandbox.outputs.set('hidden-clock', makeBarOutput('hidden-clock', { barHidden: true }));
    sandbox.outputs.set('fullscreen-clock', makeBarOutput('fs-clock', { fullscreen: true }));
    assert.equal(api.anyBarClockOnScreen(), false);
    const visible = makeBarOutput('visible');
    sandbox.outputs.set('visible', visible);
    assert.equal(api.anyBarClockOnScreen(), true);
    visible.modules = {};
    assert.equal(api.anyBarClockOnScreen(), false);
  });

  it('nextClockTickAt works when clock/lock helper globals are missing', () => {
    const now = new Date(2026, 11, 25, 10, 30, 15, 250).getTime();
    const { api, sandbox } = createBarSandbox({ now });
    // No clockShowsSeconds / lockIsUp in the context at all.
    assert.equal(typeof sandbox.clockShowsSeconds, 'undefined');
    assert.equal(typeof sandbox.lockIsUp, 'undefined');
    sandbox.calendarOpen = false;
    assert.equal(api.nextClockTickAt(now), null);

    const out = makeBarOutput('DP-1');
    sandbox.outputs.set('DP-1', out);
    assert.equal(api.nextClockTickAt(now), (Math.floor(now / 60000) + 1) * 60000);

    // With clockShowsSeconds present and true -> second boundary.
    sandbox.clockShowsSeconds = () => true;
    assert.equal(api.nextClockTickAt(now), (Math.floor(now / 1000) + 1) * 1000);

    // Lock helper present -> minute boundary even with no visible clock.
    sandbox.outputs.clear();
    sandbox.lockIsUp = () => true;
    assert.equal(api.nextClockTickAt(now), (Math.floor(now / 60000) + 1) * 60000);

    // Open calendar picks local midnight when it is the earliest deadline.
    sandbox.lockIsUp = () => false;
    sandbox.calendarOpen = true;
    const midnight = new Date(2026, 11, 26, 0, 0, 0, 0).getTime();
    assert.equal(api.nextClockTickAt(now), midnight);
  });

  it('renderClocks skips missing output.modules and off-screen clocks safely', () => {
    const { api, sandbox } = createBarSandbox();
    const formats = [];
    sandbox.clockTextCached = (...args) => { formats.push(args.length); return '12:34'; };
    const missingModules = makeBarOutput('missing', { withModules: false });
    const hiddenClock = makeBarOutput('hidden', { barHidden: true });
    const fullscreenClock = makeBarOutput('fs', { fullscreen: true });
    const visibleA = makeBarOutput('vis-a');
    const visibleB = makeBarOutput('vis-b');
    sandbox.outputs.set('missing', missingModules);
    sandbox.outputs.set('hidden', hiddenClock);
    sandbox.outputs.set('fs', fullscreenClock);
    sandbox.outputs.set('vis-a', visibleA);
    sandbox.outputs.set('vis-b', visibleB);

    // refreshCalendarDay and notifyShellExtensionsState absent -> must not throw.
    assert.doesNotThrow(() => api.renderClocks());
    assert.equal(missingModules.el.textContent, '');
    assert.equal(hiddenClock.modules.clock.textContent, '');
    assert.equal(fullscreenClock.modules.clock.textContent, '');
    assert.equal(visibleA.modules.clock.textContent, '12:34');
    assert.equal(visibleB.modules.clock.textContent, '12:34');
    // One shared format per pass even with two visible clocks.
    assert.deepEqual(formats, [1]);

    // Also tolerates an output whose modules object exists without clock.
    const noClock = { el: createElement('div'), modules: {} };
    sandbox.outputs.set('no-clock', noClock);
    assert.doesNotThrow(() => api.renderClocks());
  });
});

/* ------------------------------------------------------------------------ */

describe('chrome and widgets', () => {
  it('syncButtons reuses elements/listeners and cleans stale current state', () => {
    const { api, document: doc } = createBarSandbox();
    const container = doc.createElement('div');
    const activated = [];
    const activate = (key) => activated.push(key);

    const items1 = [
      { key: '1', text: '1', className: 'active', label: 'Workspace 1', current: true },
      { key: '2', text: '2', className: '', label: 'Workspace 2', current: false, carrier: true },
    ];
    api.syncButtons(container, items1, activate);
    const first = container.children[0];
    const second = container.children[1];
    assert.equal(container.children.length, 2);
    assert.equal(first.getAttribute('aria-current'), 'true');
    assert.equal(second.getAttribute('aria-current'), 'false');
    assert.equal(second._carrier, true);
    first.click();
    assert.deepEqual(activated, ['1']);

    const items2 = [
      { key: '2', text: '2', className: '', label: 'Workspace 2', current: false },
      { key: '3', text: '3', className: 'active', label: 'Workspace 3', current: true },
    ];
    api.syncButtons(container, items2, activate);
    // Positional reuse of the same element instances, click bound once.
    assert.equal(container.children[0], first);
    assert.equal(container.children[1], second);
    assert.equal(first._listeners.click.length, 1);
    assert.equal(second._carrier, false);
    assert.equal(first.dataset.key, '2');
    assert.equal(first.getAttribute('aria-current'), 'false');
    assert.equal(second.getAttribute('aria-current'), 'true');
    assert.equal(first.textContent, '2');
    assert.equal(first.getAttribute('aria-label'), 'Workspace 2');
    assert.equal(first.title, 'Workspace 2');

    activated.length = 0;
    first.click();
    assert.deepEqual(activated, ['2']);

    // Shrinking removes trailing nodes.
    api.syncButtons(container, [items2[0]], activate);
    assert.equal(container.children.length, 1);
    assert.equal(container.children[0], first);
    assert.equal(second.parentElement, null);
  });

  it('renderBarModules skips hidden and fullscreen bars via barOnScreen', () => {
    const { api, sandbox } = createBarSandbox();
    for (const opts of [{ barHidden: true }, { fullscreen: true }]) {
      const out = makeBarOutput('DP-1', opts);
      sandbox.outputs.set('DP-1', out);
      sandbox.currentMode = 'resize';
      sandbox.lastStatus = { cpu: 40 };
      out.modeEl.textContent = 'STALE';
      out.modules.cpu.textContent = 'STALE CPU';
      api.renderBarModules('DP-1');
      assert.equal(out.modeEl.textContent, 'STALE');
      assert.equal(out.modules.cpu.textContent, 'STALE CPU');
    }
    // Unknown output name is a no-op too.
    assert.doesNotThrow(() => api.renderBarModules('MISSING'));
  });

  it('renderBarModules guards non-string currentMode and bad telemetry values', () => {
    const { api, sandbox } = createBarSandbox();
    const out = makeBarOutput('DP-1');
    sandbox.outputs.set('DP-1', out);

    for (const badMode of [123, null, undefined, { toUpperCase: 'no' }, ['resize']]) {
      sandbox.currentMode = badMode;
      out.modeEl.textContent = '';
      api.renderBarModules('DP-1');
      assert.equal(out.modeEl.textContent, '');
      assert.equal(out.modeEl.hidden, true);
    }

    sandbox.currentMode = 'resize';
    api.renderBarModules('DP-1');
    assert.equal(out.modeEl.textContent, 'RESIZE');
    assert.equal(out.modeEl.hidden, false);

    sandbox.currentMode = 'default';
    out.hdr = true;
    api.renderBarModules('DP-1');
    assert.equal(out.modeEl.textContent, 'HDR');
    out.hdr = false;

    const badSamples = [
      { cpu: NaN, memory: Infinity, load: null, disk_free: '1024', net_rx: 1024, net_tx: '5' },
      { cpu: -1, memory: -0.5, load: NaN, disk_free: -1, net_rx: 10, net_tx: Infinity },
      null,
      undefined,
    ];
    for (const sample of badSamples) {
      for (const m of Object.values(out.modules)) m.textContent = 'sentinel';
      sandbox.lastStatus = sample;
      api.renderBarModules('DP-1');
      for (const k of ['cpu', 'memory', 'load', 'disk', 'net']) {
        assert.equal(out.modules[k].textContent, '', `${k} for ${JSON.stringify(sample)}`);
      }
      assert.equal(out.modules.clock.textContent, '12:00');
    }

    // Missing modules map is also guarded.
    out.modules = undefined;
    sandbox.lastStatus = { cpu: 10 };
    assert.doesNotThrow(() => api.renderBarModules('DP-1'));

    // Valid sample formats correctly.
    const validOut = makeBarOutput('DP-2');
    sandbox.outputs.set('DP-2', validOut);
    sandbox.lastStatus = { cpu: 12.4, memory: 50.6, load: 1.234, disk_free: 0, net_rx: 1024, net_tx: 2048 };
    api.renderBarModules('DP-2');
    assert.equal(validOut.modules.cpu.textContent, ' 12%');
    assert.equal(validOut.modules.memory.textContent, '\u{f035b} 51%');
    assert.equal(validOut.modules.load.textContent, '\u{f04c5} 1.23');
    assert.equal(validOut.modules.disk.textContent, `\u{f02ca} 0B`);
    assert.ok(validOut.modules.net.textContent.includes('1.0K/s'));
    assert.ok(validOut.modules.net.textContent.includes('2.0K/s'));
  });

  it('syncBarRight round-trips barItems override <-> default markup', () => {
    const { api, sandbox } = createBarSandbox();
    const { output, defaults, container } = makeDefaultBarOutput('DP-1');

    api.setBarItems([null, 42, true, ['x'], { type: 'volume' }, 'clock', 'clock', 'mode', 'mode']);
    api.syncBarRight(output);

    // Non-string/non-object and null entries dropped; volume, clock, clock, mode, mode survive (5 elements).
    assert.equal(output.barItemsEls.length, 5);
    const clockEls = output.barItemsEls.filter((el) => el._module === 'clock');
    assert.equal(clockEls.length, 2);
    assert.equal(output.modules.clock, clockEls[0]); // first duplicate wins
    assert.equal(output.modeEl, output.barItemsEls[3]); // first mode wins
    assert.equal('mode' in output.modules, false);
    assert.equal(defaults.clock.parentElement, null); // default markup detached, not dropped
    assert.ok(output.barDefaultEls.includes(defaults.clock));

    // Nullish/non-array barItems restores the shipped default markup.
    for (const empty of [null, undefined, 'clock', { 0: 'clock' }]) {
      api.setBarItems(empty);
      api.syncBarRight(output);
      assert.equal(output.barItemsEls, undefined);
      assert.equal(output.barDefaultEls, undefined);
      assert.equal(output.modules.clock, defaults.clock);
      assert.equal(output.modeEl, defaults.mode);
      assert.equal(defaults.clock.parentElement, container);
      assert.ok(container.children.includes(defaults.cpu));
      assert.equal(output.widgetsEls.length, 0);
    }

    // Override again and return to default a second time.
    api.setBarItems(['cpu', { type: 'weather', location: 'Paris' }]);
    api.syncBarRight(output);
    assert.equal(output.barItemsEls.length, 2);
    assert.equal(output.modules.cpu, output.barItemsEls[0]);
    api.setBarItems(null);
    api.syncBarRight(output);
    assert.equal(output.modules.cpu, defaults.cpu);
    assert.equal(defaults.cpu.parentElement, container);
    assert.equal(sandbox.lastStatus !== undefined, true);
  });

  it('syncBarRight guards duplicates/nulls and clears dataset.widget on reuse', () => {
    const { api } = createBarSandbox();
    const { output } = makeDefaultBarOutput('DP-1');

    api.setBarItems([{ type: 'volume' }, { type: 'weather', location: 123 }, null, { type: 'volume' }]);
    api.syncBarRight(output);
    assert.equal(output.barItemsEls.length, 3);
    assert.equal(output.widgetsEls.length, 3);
    assert.ok(output.barItemsEls[0].dataset.widget.startsWith('volume:'));
    assert.ok(output.barItemsEls[1].dataset.widget.startsWith('weather:'));
    assert.equal(output.barItemsEls[1].title, 'weather for');

    // Reuse slot 0 (a widget) for a module and slot 1 (widget) for a different widget.
    const firstWidgetEl = output.barItemsEls[0];
    api.setBarItems(['cpu', { type: 'disk', path: '/home' }, null, 'cpu']);
    api.syncBarRight(output);
    const first = output.barItemsEls[0];
    assert.equal(first, firstWidgetEl);
    assert.equal(first._module, 'cpu');
    assert.equal(first._widget, null);
    assert.equal(first.dataset.widget, undefined); // stale dataset.widget removed
    assert.equal(output.barItemsEls[1].dataset.widget, 'disk:/home');
    // Only the non-string entries are in widgetsEls, in order.
    assert.equal(output.widgetsEls.length, 1);
    assert.equal(output.widgetsEls[0], output.barItemsEls[1]);
    assert.equal(output.barItemsWidgets.length, 1);

    // Duplicate module names keep the first element in modules.
    assert.equal(output.modules.cpu, output.barItemsEls[0]);
    assert.notEqual(output.modules.cpu, output.barItemsEls[3]);
  });

  it('syncBarWidgets filters null/non-object barWidgets entries', () => {
    const { api, sandbox } = createBarSandbox();
    const { output, container } = makeDefaultBarOutput('DP-1');
    api.setBarWidgets([null, 5, 'volume', [], { type: 'volume' }, { type: 'disk', path: '/data' }]);
    api.syncBarWidgets(output);
    assert.equal(output.widgetsEls.length, 2);
    assert.equal(container.children.length, 9 + output.widgetsEls.length);
    assert.equal(output.widgetsEls[0].dataset.widget, 'volume:');
    assert.equal(output.widgetsEls[1].dataset.widget, 'disk:/data');
    assert.equal(sandbox.outputs.size, 0);
  });

  it('renderBarWidgets guards mounts and finite/clamped volume values', () => {
    const { api, sandbox } = createBarSandbox();
    const volEl = createElement('span');
    const micEl = createElement('span');
    const diskEl = createElement('span');
    const out = {
      el: createElement('div'),
      widgetsEls: [volEl, micEl, diskEl],
      barItemsWidgets: [{ type: 'volume' }, { type: 'mic' }, { type: 'disk', path: '/' }],
    };

    sandbox.lastStatus = {
      volume: 1.4,
      mic_volume: 0.25,
      mic_muted: true,
      mounts: [null, 'bad', { path: '/', total: 100, free: 1024 }],
    };
    api.renderBarWidgets(out);
    assert.equal(volEl.textContent, '\u{f057e} 100%');
    assert.equal(micEl.textContent, '\u{f036d} 25%');
    assert.equal(diskEl.textContent, `\u{f02ca} / ${api.formatBytes(1024)}`);

    // Clamp low bound on positive volumes? Negative is rejected, 0 accepted; mic over 1 clamps to 100.
    sandbox.lastStatus = { volume: 0, mic_volume: 2, muted: true, mounts: [{ path: '/', total: 0, free: 5 }] };
    api.renderBarWidgets(out);
    assert.equal(volEl.textContent, '\u{f075f} 0%'); // muted keeps percentage, swaps glyph
    assert.equal(micEl.textContent, '\u{f036c} 100%');
    assert.equal(diskEl.textContent, ''); // total must be > 0

    // Non-array mounts does not throw and yields empty text.
    sandbox.lastStatus = { mounts: 'broken' };
    assert.doesNotThrow(() => api.renderBarWidgets(out));
    assert.equal(diskEl.textContent, '');

    for (const badVol of [NaN, Infinity, -Infinity, -0.1, '0.5', null, undefined]) {
      volEl.textContent = 'stale';
      sandbox.lastStatus = { volume: badVol };
      api.renderBarWidgets(out);
      assert.equal(volEl.textContent, '', `volume=${String(badVol)}`);
    }

    // barWidgets fallback path also filters null/non-object defs.
    const el2 = createElement('span');
    out.barItemsWidgets = undefined;
    out.widgetsEls = [el2];
    api.setBarWidgets([null, { type: 'volume' }]);
    sandbox.lastStatus = { volume: 0.5 };
    assert.doesNotThrow(() => api.renderBarWidgets(out));
    assert.equal(el2.textContent, '\u{f057e} 50%');
    out.widgetsEls = [null, el2]; // null element skipped without touching anything
    assert.doesNotThrow(() => api.renderBarWidgets(out));
  });

  it('showStatusOsd tolerates null child selectors and replaces its timer', () => {
    const { api, sandbox, overlays, clock } = createBarSandbox();
    const bareOsd = createElement('div');
    bareOsd.className = 'status-osd';
    // No .status-osd-icon / .status-osd-level / .status-osd-value children.
    const osd1 = { statusOsdEl: bareOsd };
    sandbox.outputs.set('DP-1', osd1);
    sandbox.activeOutputName = () => 'DP-1';

    api.showStatusOsd({ osd: 'bogus', volume: 0.5 });
    assert.equal(bareOsd.hidden, false); // starts false, no timer armed
    assert.equal(clock.pending().length, 0);

    api.showStatusOsd({ osd: 'volume', volume: NaN });
    assert.equal(clock.pending().length, 0);

    assert.doesNotThrow(() => api.showStatusOsd({ osd: 'volume', volume: 0.5 }));
    assert.equal(bareOsd.hidden, false);
    assert.equal(bareOsd.getAttribute('aria-label'), 'Volume, 50 percent');
    assert.equal(clock.pending().length, 1);
    assert.equal(clock.pending()[0].ms, 1200);
    assert.equal(sandbox.statusOsdTimer, clock.pending()[0].id);

    // Second press replaces timer instead of stacking.
    clock.advance(800);
    api.showStatusOsd({ osd: 'volume', volume: 0.75 });
    assert.equal(clock.pending().length, 1);
    assert.notEqual(clock.pending()[0].id, sandbox.statusOsdTimer - 1);
    clock.advance(1199);
    assert.equal(bareOsd.hidden, false);
    clock.advance(1);
    assert.equal(bareOsd.hidden, true);
    assert.equal(sandbox.statusOsdTimer, null);
    assert.equal(sandbox.statusOsdOutput, null);
    assert.ok(overlays.some(([key, el]) => key === 'osd:DP-1' && el === null));

    // Switching active outputs hides the previous OSD element.
    const osd2El = createElement('div');
    osd2El.className = 'status-osd';
    const level = createElement('div');
    level.className = 'status-osd-level';
    osd2El.append(level);
    sandbox.outputs.set('DP-2', { statusOsdEl: osd2El });
    sandbox.activeOutputName = () => 'DP-2';
    bareOsd.hidden = false;
    api.showStatusOsd({ osd: 'microphone', mic_volume: 0.4, mic_muted: true });
    assert.equal(osd2El.hidden, false);
    assert.equal(level.style.width, '0%');
    assert.equal(osd2El.getAttribute('aria-label'), 'Microphone muted, 40 percent');
  });
});

/* ------------------------------------------------------------------------ */

describe('battery helpers and low-battery warnings', () => {
  const hasBatteryFns = (() => {
    const { api } = createBarSandbox();
    return typeof api.batteryText === 'function' && typeof api.checkLowBattery === 'function';
  })();

  it('batteryText formats only and never mutates warning state or fires notifications', () => {
    if (!hasBatteryFns) return;
    const notes = [];
    const { api, sandbox } = createBarSandbox({
      globals: { showNotification: (n) => notes.push(n), dropNotification: () => {} },
    });
    api.lowBatteryWarned.add('low');

    sandbox.powerState = { batteries: [{ percentage: 12.4, state: 'discharging' }] };
    assert.equal(api.batteryText(), '\u{f0079} 12%');
    assert.equal(notes.length, 0);
    assert.equal(api.lowBatteryWarned.size, 1); // untouched by format-only text

    sandbox.powerState = { batteries: [{ percentage: 4, state: 'discharging' }] };
    assert.equal(api.batteryText(), '\u{f0079} 4%');
    assert.equal(notes.length, 0); // no warning fired by batteryText
    assert.equal(api.lowBatteryWarned.has('low'), true);

    sandbox.powerState = { batteries: [{ percentage: 50, state: 'charging' }] };
    assert.equal(api.batteryText(), '\u{f0084} 50%');
    sandbox.powerState = { batteries: [{ percentage: 1, state: 'empty' }] };
    assert.equal(api.batteryText(), '\u{f0083} 1%');
  });

  it('batteryText enforces [0, 100] finite numeric bounds and batteryTimeRemaining phrases', () => {
    if (!hasBatteryFns) return;
    const { api, sandbox } = createBarSandbox();
    for (const p of [NaN, Infinity, -Infinity, -1, 101, '50', null, undefined]) {
      sandbox.powerState = { batteries: [{ percentage: p, state: 'discharging' }] };
      assert.equal(api.batteryText(), '', `percentage=${String(p)}`);
    }
    sandbox.powerState = null;
    assert.equal(api.batteryText(), '');
    sandbox.powerState = { batteries: [] };
    assert.equal(api.batteryText(), '');
    sandbox.powerState = { batteries: [{ percentage: 0, state: 'discharging' }] };
    assert.equal(api.batteryText(), '\u{f0079} 0%');
    sandbox.powerState = { batteries: [{ percentage: 100, state: 'discharging' }] };
    assert.equal(api.batteryText(), '\u{f0079} 100%');

    assert.equal(api.batteryTimeRemaining(10), 'less than a minute');
    assert.equal(api.batteryTimeRemaining(29), 'less than a minute');
    assert.equal(api.batteryTimeRemaining(30), 'about 1 minute');
    assert.equal(api.batteryTimeRemaining(120), 'about 2 minutes');
    assert.equal(api.batteryTimeRemaining(2520), 'about 42 minutes');
    assert.equal(api.batteryTimeRemaining(4800), 'about 1h 20m');
    assert.equal(api.batteryTimeRemaining(7200), 'about 2h');
    for (const bad of [0, -5, NaN, Infinity, '60', null, undefined]) {
      assert.equal(api.batteryTimeRemaining(bad), '');
    }
  });

  it('fires once per discharge threshold, re-arms on recovery and drops toasts', () => {
    if (!hasBatteryFns) return;
    const notes = [];
    const drops = [];
    const { api, sandbox } = createBarSandbox({
      globals: {
        showNotification: (n) => notes.push(n),
        dropNotification: (id, expired) => drops.push([id, expired]),
      },
    });

    sandbox.powerState = { batteries: [{ percentage: 12, state: 'discharging', time_to_empty: 2520 }] };
    api.checkLowBattery();
    assert.equal(notes.length, 1);
    assert.equal(notes[0].summary, 'Battery low');
    assert.equal(notes[0].urgency, 1);
    assert.equal(notes[0].timeout, 0);
    assert.equal(notes[0].body, '12% — about 42 minutes remaining');
    assert.equal(api.lowBatteryWarned.has('low'), true);

    // Repeated samples below threshold do not re-fire.
    for (const p of [14, 11, 10, 6]) {
      sandbox.powerState.batteries[0].percentage = p;
      api.checkLowBattery();
    }
    assert.equal(notes.length, 1);

    // Critical threshold fires once when crossed.
    sandbox.powerState.batteries[0].percentage = 5;
    api.checkLowBattery();
    api.checkLowBattery();
    assert.equal(notes.length, 2);
    assert.equal(notes[1].summary, 'Battery critical');
    assert.equal(notes[1].urgency, 2);

    // Charging at 4% does not fire warnings and re-arms thresholds above? At 4% below thresholds
    // charging leaves fired flags; raising above 15 re-arms and drops the visible toasts.
    sandbox.powerState.batteries[0].state = 'charging';
    sandbox.powerState.batteries[0].percentage = 20;
    api.checkLowBattery();
    assert.equal(api.lowBatteryWarned.size, 0);
    assert.equal(drops.length, 2); // both active toast ids dropped
    assert.equal(api.getLowBatteryToastIds().length, 0);
    assert.deepEqual(drops.map(([, expired]) => expired), [false, false]);

    // Next discharge warns again (re-armed).
    sandbox.powerState.batteries[0].state = 'discharging';
    sandbox.powerState.batteries[0].percentage = 14;
    api.checkLowBattery();
    assert.equal(notes.length, 3);
  });

  it('resets warnings when no battery is present and forgetLowBatteryToast detaches an id', () => {
    if (!hasBatteryFns) return;
    const notes = [];
    const drops = [];
    const { api, sandbox } = createBarSandbox({
      globals: {
        showNotification: (n) => notes.push(n),
        dropNotification: (id, expired) => drops.push([id, expired]),
      },
    });

    sandbox.powerState = { batteries: [{ percentage: 10, state: 'discharging' }] };
    api.checkLowBattery();
    assert.equal(api.lowBatteryWarned.size, 1);

    // Battery disappears: thresholds forgotten and toast dropped.
    sandbox.powerState = { batteries: [] };
    api.checkLowBattery();
    assert.equal(api.lowBatteryWarned.size, 0);
    assert.equal(drops.length, 1);

    // Battery returns: warns again cleanly.
    sandbox.powerState = { batteries: [{ percentage: 10, state: 'discharging' }] };
    api.checkLowBattery();
    assert.equal(notes.length, 2);

    // forgetLowBatteryToast removes the id bookkeeping without calling dropNotification.
    const activeId = notes[1].id;
    api.forgetLowBatteryToast(activeId);
    assert.equal(api.getLowBatteryToastIds().length, 0);
    const dropsBefore = drops.length;
    sandbox.powerState.batteries[0].percentage = 30;
    api.checkLowBattery(); // recovery above 15
    assert.equal(drops.length, dropsBefore); // no drop for forgotten id
    assert.equal(api.lowBatteryWarned.has('low'), false); // threshold still re-armed
  });

  it('missing showNotification does not mark threshold as warned', () => {
    if (!hasBatteryFns) return;
    const { api, sandbox } = createBarSandbox();
    // showNotification is intentionally absent from the sandbox.
    sandbox.powerState = { batteries: [{ percentage: 10, state: 'discharging' }] };
    assert.doesNotThrow(() => api.checkLowBattery());
    assert.equal(api.lowBatteryWarned.size, 0);
    assert.equal(api.getLowBatteryToastIds().length, 0);

    const notes = [];
    sandbox.showNotification = (n) => notes.push(n);
    api.checkLowBattery();
    assert.equal(notes.length, 1);
    assert.equal(api.lowBatteryWarned.has('low'), true);
  });
});

/* ------------------------------------------------------------------------ */

describe('weather cache, fetch and refresh deadlines', () => {
  function weatherOutput(location, opts) {
    const out = makeBarOutput('DP-W', opts);
    out.barItemsWidgets = location === undefined ? [] : [{ type: 'weather', location }];
    return out;
  }

  it('guards non-string locations across weatherText, geocode, fetchWeather and defs', async () => {
    const calls = [];
    const { api, sandbox } = createBarSandbox({
      globals: {
        fetch: (...args) => { calls.push(args); return new Promise(() => {}); },
      },
    });
    sandbox.outputs.set('DP-W', weatherOutput(undefined));
    sandbox.outputs.get('DP-W').barItemsWidgets = [
      null,
      5,
      { type: 'disk' },
      { type: 'weather', location: 99 },
      { type: 'weather', location: null },
      { type: 'weather', location: '' },
      { type: 'weather', location: '   ' },
      { type: 'weather', location: 'Paris' },
    ];
    // Hidden output with valid weather def is excluded.
    sandbox.outputs.set('DP-HIDDEN', (() => {
      const o = weatherOutput('Oslo', { barHidden: true });
      o.name = 'DP-HIDDEN';
      return o;
    })());
    api.setBarWidgets([{ type: 'weather', location: 'GlobalCity' }]);

    const defs = api.weatherDefsOnScreen();
    assert.equal(defs.length, 1);
    assert.equal(defs[0].location, 'Paris');

    for (const bad of [123, null, undefined, {}, ['Paris'], '', '   ']) {
      assert.equal(api.weatherText(bad), '');
      await api.geocode(bad).then(
        () => assert.fail(`geocode(${String(bad)}) should reject`),
        (err) => assert.ok(err),
      );
      await api.fetchWeather(bad); // resolves quietly without network
    }
    assert.equal(calls.length, 0);
    assert.equal(api.widgetTitle({ type: 'weather', location: 123 }), 'weather for');

    // Trimmed/case-insensitive cache lookup for valid strings.
    api.weatherCache.set('paris', { text: '☀ 20°C', retryAt: 123 });
    assert.equal(api.weatherText('  PARIS '), '☀ 20°C');
  });

  it('preserves stale text on refresh/failure and prunes inactive cache keys', async () => {
    const pendingFetch = [];
    const { api, sandbox } = createBarSandbox({
      globals: {
        fetch: (url, opts) => {
          const d = deferred();
          pendingFetch.push({ url, opts, d });
          opts?.signal?.addEventListener('abort', () => d.reject(new Error('aborted')));
          return d.promise;
        },
      },
    });
    const now = sandbox.Date.now();
    sandbox.outputs.set('DP-W', weatherOutput('Paris'));
    api.weatherCache.set('paris', { text: '☀ 20°C', retryAt: 0 });
    api.weatherCache.set('gone', { text: '☁ 5°C', retryAt: now + 999999 }); // still fresh, but inactive

    api.refreshWeather();
    assert.equal(api.weatherCache.has('gone'), false); // inactive pruned even with future retryAt
    assert.equal(api.weatherCache.get('paris').text, '☀ 20°C'); // stale text kept while in flight
    assert.equal(api.weatherText('Paris'), '☀ 20°C');
    assert.equal(api.weatherCache.get('paris').retryAt, now + WEATHER_REFRESH);
    assert.equal(pendingFetch.length, 1);
    assert.ok(pendingFetch[0].url.startsWith('https://geocoding-api.open-meteo.com/'));

    // Network failure also preserves prior text and sets the 5-minute failure retry deadline.
    pendingFetch[0].d.reject(new Error('offline'));
    await flushMicrotasks();
    assert.equal(api.weatherCache.get('paris').text, '☀ 20°C');
    assert.equal(api.weatherCache.get('paris').retryAt, now + WEATHER_FAILURE_RETRY);
  });

  it('rejects invalid lat/lon geocodes and never issues forecast requests for them', async () => {
    const urls = [];
    let nextGeoResult;
    const { api, sandbox } = createBarSandbox({
      globals: {
        fetch: (url) => {
          urls.push(url);
          return Promise.resolve({ ok: true, json: () => Promise.resolve(nextGeoResult) });
        },
      },
    });
    const badCoords = [
      { latitude: 90.01, longitude: 0 },
      { latitude: -91, longitude: 0 },
      { latitude: 0, longitude: 180.5 },
      { latitude: 0, longitude: -181 },
      { latitude: NaN, longitude: 0 },
      { latitude: 10, longitude: Infinity },
      { latitude: '48.8', longitude: 2.3 },
      { latitude: 10 },
    ];
    for (const coords of badCoords) {
      nextGeoResult = { results: [{ ...coords }] };
      await assert.rejects(api.geocode('BadPlace'));
    }
    nextGeoResult = { results: [] };
    await assert.rejects(api.geocode('EmptyPlace'));
    nextGeoResult = {};
    await assert.rejects(api.geocode('NoResultsPlace'));
    assert.ok(urls.every((u) => u.includes('geocoding-api.open-meteo.com')));

    // Valid boundary coords resolve and are accepted.
    nextGeoResult = { results: [{ latitude: -90, longitude: 180 }] };
    assert.deepEqual(Array.from(await api.geocode('South')), [-90, 180]);
    nextGeoResult = { results: [{ latitude: 90, longitude: -180 }] };
    assert.deepEqual(Array.from(await api.geocode('North')), [90, -180]);

    // fetchWeather rejects bad coords through its catch path without calling forecast URL
    // and keeps previously cached text.
    urls.length = 0;
    const now = sandbox.Date.now();
    sandbox.outputs.set('DP-W', weatherOutput('Nowhere'));
    api.weatherCache.set('nowhere', { text: 'OLD', retryAt: 0 });
    nextGeoResult = { results: [{ latitude: 123, longitude: 4 }] };
    await api.fetchWeather('Nowhere');
    await flushMicrotasks();
    assert.equal(urls.length, 1);
    assert.ok(urls[0].includes('geocoding-api'));
    assert.equal(api.weatherCache.get('nowhere').text, 'OLD');
    assert.equal(api.weatherCache.get('nowhere').retryAt, now + WEATHER_FAILURE_RETRY);
  });

  it('aborts hung weather requests after the 10s AbortController timeout and clears timer on success', async () => {
    const requests = [];
    const { api, sandbox, clock } = createBarSandbox({
      globals: {
        fetch: (url, opts) => new Promise((resolve, reject) => {
          const req = { url, opts, resolve, reject };
          requests.push(req);
          opts.signal.addEventListener('abort', () => reject(new Error('AbortError')));
        }),
      },
    });
    const now = sandbox.Date.now();
    sandbox.outputs.set('DP-W', weatherOutput('Paris'));
    api.weatherCache.set('paris', { text: '☀ 18°C', retryAt: 0 });

    api.refreshWeather();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].opts.signal.aborted, false);
    const abortTimers = clock.pending().filter((t) => t.ms === WEATHER_TIMEOUT);
    assert.equal(abortTimers.length, 1);

    clock.advance(WEATHER_TIMEOUT);
    assert.equal(requests[0].opts.signal.aborted, true);
    await flushMicrotasks();
    assert.equal(api.weatherCache.get('paris').text, '☀ 18°C');
    assert.equal(api.weatherCache.get('paris').retryAt, clock.now() + WEATHER_FAILURE_RETRY);

    // Success path clears its 10s timeout timer so a later tick cannot abort anything.
    requests.length = 0;
    api.weatherCache.set('paris', { text: '', retryAt: 0 });
    api.refreshWeather();
    assert.equal(requests.length, 1);
    const signal2 = requests[0].opts.signal;
    requests[0].resolve({
      ok: true,
      json: () => Promise.resolve({ results: [{ latitude: 48.85, longitude: 2.35 }] }),
    });
    await flushMicrotasks();
    assert.equal(requests.length, 2); // forecast request now issued
    assert.ok(requests[1].url.includes('latitude=48.85'));
    requests[1].resolve({
      ok: true,
      json: () => Promise.resolve({ current: { weather_code: 0, temperature_2m: 19.4 } }),
    });
    await flushMicrotasks();
    const resolvedAt = clock.now();
    assert.equal(signal2.aborted, false);
    clock.advance(WEATHER_TIMEOUT);
    assert.equal(signal2.aborted, false);
    assert.equal(api.weatherCache.get('paris').text, '☀ 19°C');
    assert.equal(api.weatherCache.get('paris').retryAt, resolvedAt + WEATHER_REFRESH);
  });

  it('drops stale responses when a location is removed mid-geocode or mid-forecast', async () => {
    const geo = deferred();
    const forecast = deferred();
    const urls = [];
    const { api, sandbox } = createBarSandbox({
      globals: {
        fetch: (url) => {
          urls.push(url);
          if (url.includes('geocoding-api')) return geo.promise;
          return forecast.promise;
        },
      },
    });
    const out = weatherOutput('Bergen');
    sandbox.outputs.set('DP-W', out);
    api.weatherCache.set('bergen', { text: 'OLD', retryAt: 0 });

    // Stage 1: location removed while geocode is in flight -> forecast never fetched.
    const p1 = api.fetchWeather('Bergen');
    out.barItemsWidgets = [];
    geo.resolve({ ok: true, json: () => Promise.resolve({ results: [{ latitude: 60.39, longitude: 5.32 }] }) });
    await p1;
    await flushMicrotasks();
    assert.equal(urls.length, 1); // no forecast URL issued
    assert.equal(api.weatherCache.get('bergen').text, 'OLD');

    // Stage 2: location removed while forecast is in flight -> response ignored.
    let resolveGeo2;
    let rejectForecast2;
    const forecast2 = new Promise((_, rej) => { rejectForecast2 = rej; });
    sandbox.fetch = (url) => {
      urls.push(url);
      if (url.includes('geocoding-api')) {
        return new Promise((r) => { resolveGeo2 = r; });
      }
      return forecast2;
    };
    out.barItemsWidgets = [{ type: 'weather', location: 'Bergen' }];
    const p2 = api.fetchWeather('Bergen');
    resolveGeo2({ ok: true, json: () => Promise.resolve({ results: [{ latitude: 60, longitude: 5 }] }) });
    await flushMicrotasks();
    assert.equal(urls.length, 3); // forecast request 2 issued

    // Removal before a *successful* response: handled by fresh successful fetch path.
    let resolveForecastOk;
    const okPromise = new Promise((r) => { resolveForecastOk = r; });
    sandbox.fetch = (url) => {
      urls.push(url);
      if (url.includes('geocoding-api')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ results: [{ latitude: 60, longitude: 5 }] }) });
      }
      return okPromise;
    };
    const pOk = api.fetchWeather('Bergen');
    await flushMicrotasks();
    out.barItemsWidgets = []; // remove location before response lands
    resolveForecastOk({ ok: true, json: () => Promise.resolve({ current: { weather_code: 0, temperature_2m: 10 } }) });
    await pOk;
    await flushMicrotasks();
    assert.equal(api.weatherCache.get('bergen').text, 'OLD'); // stale completion dropped

    // Rejection after removal must also be ignored (not overwrite cache/retryAt).
    const p3 = api.fetchWeather('Bergen');
    await flushMicrotasks();
    rejectForecast2(new Error('late failure'));
    await p3;
    await flushMicrotasks();
    assert.equal(api.weatherCache.get('bergen').text, 'OLD');
  });

  it('guards non-finite temperatures and maps WMO 85-86 to snow glyph', () => {
    const { api } = createBarSandbox();
    for (const bad of [NaN, Infinity, -Infinity, '20', null, undefined]) {
      assert.equal(api.weatherLine(0, bad), '');
    }
    assert.equal(api.weatherLine(0, 21.6), '☀ 22°C');
    assert.equal(api.weatherLine(84, 3), '3°C'); // code without glyph -> bare temperature

    assert.equal(api.condition(85), '❄');
    assert.equal(api.condition(86), '❄');
    assert.equal(api.weatherLine(85, -3.2), '❄ -3°C');
    assert.equal(api.weatherLine(86, 0), '❄ 0°C');
    assert.equal(api.condition(84), '');
    assert.equal(api.condition(87), '');
  });

  it('weatherLine non-finite temperature from live payload formats to empty text', async () => {
    const { api, sandbox } = createBarSandbox({
      globals: {
        fetch: (url) => {
          if (url.includes('geocoding-api')) {
            return Promise.resolve({ ok: true, json: () => Promise.resolve({ results: [{ latitude: 10, longitude: 10 }] }) });
          }
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ current: { weather_code: 0, temperature_2m: NaN } }) });
        },
      },
    });
    sandbox.outputs.set('DP-W', weatherOutput('Testville'));
    await api.fetchWeather('Testville');
    await flushMicrotasks();
    assert.equal(api.weatherCache.get('testville').text, '');
  });

  it('armWeatherRefresh arms deadlines from cache state and disarms when idle', () => {
    const requests = [];
    const now = Date.UTC(2026, 11, 25, 12, 0, 0, 0);
    const { api, sandbox, clock } = createBarSandbox({
      now,
      globals: {
        fetch: (url, opts) => {
          requests.push({ url, opts });
          return new Promise(() => {});
        },
      },
    });
    const out = weatherOutput('Paris');
    sandbox.outputs.set('DP-W', out);

    // Never fetched -> immediate refresh deadline (0 ms).
    api.weatherCache.clear();
    api.armWeatherRefresh();
    assert.notEqual(api.getWeatherTimer(), null);
    assert.equal(clock.pending().length, 1);
    assert.equal(clock.pending()[0].ms, 0);

    // Cached locations: timer aims at the earliest retryAt and replaces prior timer.
    api.weatherCache.set('paris', { text: '☀ 20°C', retryAt: now + 200000 });
    out.barItemsWidgets = [
      { type: 'weather', location: 'Paris' },
      { type: 'weather', location: 'Oslo' },
    ];
    api.weatherCache.set('oslo', { text: '☁ 5°C', retryAt: now + 60000 });
    api.armWeatherRefresh();
    assert.equal(clock.pending().length, 1); // old timer cleared, not stacked
    assert.equal(clock.pending()[0].ms, 60000);

    // Advancing to the Oslo deadline triggers refreshWeather -> fetches Oslo and keeps stale text.
    clock.advance(60000);
    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.includes('name=Oslo'));
    assert.equal(api.weatherCache.get('oslo').text, '☁ 5°C');

    // Off-screen bar -> timer cleared and not re-armed.
    out.el.classList.add('bar-hidden');
    api.armWeatherRefresh();
    assert.equal(api.getWeatherTimer(), null);
    assert.equal(clock.pending().filter((t) => t.ms !== WEATHER_TIMEOUT).length, 0);
    clock.setNow(now + 9999999);
  });
});
