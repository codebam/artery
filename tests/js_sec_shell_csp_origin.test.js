/* SPDX-License-Identifier: MIT
 *
 * Standalone security regression suite for shell CSP, extension script URL
 * gating/loading, weather coordinate + timeout guards, and session.unlock
 * password log redaction.
 *
 * Exercises the real data/shell files (index.html, commands.js, bar.js,
 * state.js) via node:vm with deterministic fake timers — no browser and no
 * real network requests.
 *
 *   node --test tests/js_sec_shell_csp_origin.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SHELL_DIR = path.resolve(__dirname, '..', 'data', 'shell');
const INDEX_HTML = fs.readFileSync(path.join(SHELL_DIR, 'index.html'), 'utf8');
const COMMANDS_SOURCE = fs.readFileSync(path.join(SHELL_DIR, 'commands.js'), 'utf8');
const BAR_SOURCE = fs.readFileSync(path.join(SHELL_DIR, 'bar.js'), 'utf8');
const STATE_SOURCE = fs.readFileSync(path.join(SHELL_DIR, 'state.js'), 'utf8');

function makeFakeTimers() {
  const timers = new Map();
  let nextId = 1;
  return {
    timers,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    delays() {
      return [...timers.values()].map((t) => t.ms);
    },
    fireWhere(predicate) {
      const fired = [];
      for (const [id, timer] of [...timers.entries()]) {
        if (predicate(timer)) {
          timers.delete(id);
          timer.fn();
          fired.push(timer);
        }
      }
      return fired;
    },
  };
}

function makeElementStub(tag = 'div') {
  return {
    tag,
    src: '',
    dataset: {},
    style: {},
    removed: false,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    removeAttribute() {},
    getAttribute: () => null,
    addEventListener() {},
    append() {},
    remove() { this.removed = true; },
  };
}

/* ------------------------------------------------------------------------ *
 * 1. index.html Content-Security-Policy meta
 * ------------------------------------------------------------------------ */

function readLine3CspDirectives() {
  const lines = INDEX_HTML.split(/\r?\n/);
  const line3 = lines[2] ?? '';
  assert.match(line3, /<meta\b[^>]*http-equiv="Content-Security-Policy"/i,
    'index.html line 3 must be the Content-Security-Policy meta tag');
  const contentMatch = /content="([^"]+)"/i.exec(line3);
  assert.ok(contentMatch, 'CSP meta tag on line 3 must carry a content attribute');
  const csp = contentMatch[1];
  const directives = new Map();
  for (const part of csp.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length > 0) directives.set(tokens[0].toLowerCase(), tokens.slice(1));
  }
  return { csp, directives };
}

test('CSP meta on index.html line 3 sets default-src \'none\' and omits frame-ancestors', () => {
  const { csp, directives } = readLine3CspDirectives();
  assert.deepEqual(directives.get('default-src'), ["'none'"]);
  // frame-ancestors is ignored inside a <meta> CSP and must not be shipped there.
  assert.equal(directives.has('frame-ancestors'), false);
  assert.doesNotMatch(csp, /frame-ancestors/i);
});

test('CSP script-src forbids wildcards, remote schemes, unsafe-eval and unsafe-inline', () => {
  const { directives } = readLine3CspDirectives();
  const tokens = directives.get('script-src') ?? [];
  assert.ok(tokens.length > 0, 'script-src directive must be present');
  for (const forbidden of ["'unsafe-eval'", "'unsafe-inline'", 'http:', 'https:']) {
    assert.ok(!tokens.includes(forbidden),
      `script-src must not contain ${forbidden}: ${tokens.join(' ')}`);
  }
  for (const token of tokens) {
    assert.notEqual(token, '*', 'script-src must not allow wildcard *');
    assert.ok(!token.startsWith('*.'),
      `script-src must not allow wildcard host ${token}`);
    assert.ok(!token.toLowerCase().startsWith('https://'),
      `script-src must not allow remote https origins ${token}`);
    if (/^https?:/i.test(token)) {
      assert.ok(/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+|:\*)?$/i.test(token),
      `script-src may only allow specific loopback http origins, got ${token}`);
    }
  }
});

test('CSP preserves local shell loads and required open-meteo/data directives', () => {
  const { directives } = readLine3CspDirectives();
  const has = (name, token) => (directives.get(name) ?? []).includes(token);

  // Same local directives asserted by tests/shell.test.js's CSP block.
  assert.ok(has('script-src', "'self'") && has('script-src', 'file:'));
  assert.ok(has('style-src', "'unsafe-inline'"));
  assert.ok(has('img-src', 'data:'));
  assert.ok((directives.get('media-src') ?? []).length > 0);
  assert.ok(has('connect-src', 'https://api.open-meteo.com'));
  assert.ok(has('connect-src', 'https://geocoding-api.open-meteo.com'));
  assert.ok((directives.get('connect-src') ?? []).some((t) => t.includes('127.0.0.1:*')),
    'connect-src must keep loopback compositor/bridge origins');

  for (const denyName of ['worker-src', 'object-src', 'form-action', 'frame-src', 'base-uri']) {
    assert.deepEqual(directives.get(denyName), ["'none'"], `${denyName} must be 'none'`);
  }

  assert.doesNotMatch(INDEX_HTML, /\son[a-zA-Z]+\s*=/,
    'shipped markup must not use inline on* event handlers');
  assert.doesNotMatch(INDEX_HTML, /<script(?![^>]*\bsrc\s*=)[^>]*>\s*\S/,
    'shipped markup must not contain inline script bodies');
});

/* ------------------------------------------------------------------------ *
 * 2. commands.js extensionScriptUrlAllowed / loadExtensionScript
 * ------------------------------------------------------------------------ */

function createCommandsEnv({ allowRemote, globalAllowRemote } = {}) {
  const timers = makeFakeTimers();
  const appended = [];
  const createElementCalls = [];
  const windowObj = {
    location: { href: 'file:///shell/index.html' },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  };
  if (allowRemote !== undefined) windowObj.ALLOW_REMOTE = allowRemote;

  const sandbox = {
    window: windowObj,
    location: { href: 'file:///shell/index.html' },
    URL,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
    console: { log() {}, warn() {}, error() {} },
    document: {
      createElement(tag) {
        const el = makeElementStub(tag);
        createElementCalls.push(el);
        return el;
      },
      head: {
        append(el) { appended.push(el); },
        appendChild(el) { appended.push(el); return el; },
      },
      addEventListener() {},
      removeEventListener() {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      documentElement: { style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {} } },
      body: { style: { setProperty() {} }, classList: { add() {}, remove() {} } },
    },
    layoutRegistry: new Map(), layoutSources: new Map(),
    widgetRegistry: new Map(), widgetSources: new Map(),
    wallpaperRegistry: new Map(), wallpaperSources: new Map(),
    notificationRegistry: new Map(), notificationSources: new Map(),
    relayoutAll() {}, flushSessionSave() {}, send() {},
  };
  if (globalAllowRemote !== undefined) sandbox.ALLOW_REMOTE = globalAllowRemote;
  vm.createContext(sandbox);
  vm.runInContext(`${COMMANDS_SOURCE}\n;globalThis.__extApi = { extensionScriptUrlAllowed, extensionScriptUrlNormalized, loadExtensionScript };`, sandbox, {
    filename: 'data/shell/commands.js',
  });
  return { ctx: sandbox, api: sandbox.__extApi, timers, appended, createElementCalls };
}

test('extensionScriptUrlAllowed blocks non-loopback file:// authorities', () => {
  const { api } = createCommandsEnv();
  for (const bad of [
    'file://evil.example/share/payload.js',
    'file://attacker.tld/a.js',
    'file://127.0.0.1.evil.example/a.js',
    'file://localhost.evil.example/a.js',
    'file://[::1].evil.example/a.js',
  ]) {
    assert.equal(api.extensionScriptUrlAllowed(bad), false, `must block ${bad}`);
  }
  for (const good of [
    'file:///opt/viewport/ext.js',
    'file://localhost/opt/viewport/ext.js',
    'file://127.0.0.1/opt/viewport/ext.js',
    'file://[::1]/opt/viewport/ext.js',
  ]) {
    assert.equal(api.extensionScriptUrlAllowed(good), true, `must allow ${good}`);
  }
});

test('extensionScriptUrlAllowed blocks userinfo URLs and disallowed protocols', () => {
  for (const allowRemote of [undefined, true]) {
    const { api } = createCommandsEnv({ allowRemote });
    for (const bad of [
      'file://user:secret@localhost/a.js',
      'file://user@127.0.0.1/a.js',
      'http://user@127.0.0.1:8080/a.js',
      'https://user:pw@localhost/a.js',
      'http://user:pw@evil.example/a.js',
      'https://user:pw@evil.example/a.js',
      'data:text/javascript,alert(1)',
      'javascript:alert(1)',
      'blob:https://evil.example/uuid',
      'ws://127.0.0.1:8080/socket',
      '',
    ]) {
      assert.equal(api.extensionScriptUrlAllowed(bad), false,
        `allowRemote=${allowRemote}: must block ${bad}`);
    }
  }
});

test('extensionScriptUrlAllowed blocks remote origins when load-time ALLOW_REMOTE !== true', () => {
  for (const allowRemote of [undefined, false, 1, 'true', 'yes', null]) {
    for (const envOpts of [{ allowRemote }, { globalAllowRemote: allowRemote }]) {
      const { api } = createCommandsEnv(envOpts);
      assert.equal(api.extensionScriptUrlAllowed('https://evil.example/ext.js'), false);
      assert.equal(api.extensionScriptUrlAllowed('http://cdn.example/ext.js'), false);
      // Loopback http(s) stays allowed without the remote flag.
      assert.equal(api.extensionScriptUrlAllowed('http://127.0.0.1:8080/ext.js'), true);
      assert.equal(api.extensionScriptUrlAllowed('http://localhost:9000/ext.js'), true);
    }
  }
  const enabled = createCommandsEnv({ allowRemote: true });
  assert.equal(enabled.api.extensionScriptUrlAllowed('https://evil.example/ext.js'), true);
  const globalEnabled = createCommandsEnv({ globalAllowRemote: true });
  assert.equal(globalEnabled.api.extensionScriptUrlAllowed('https://evil.example/ext.js'), true);
});

test('ALLOW_REMOTE is frozen at load time against post-load window/globalThis mutation', () => {
  // Off at load: flipping both globals to true later must NOT enable remote loads.
  const initiallyOff = createCommandsEnv({ allowRemote: false });
  assert.equal(initiallyOff.api.extensionScriptUrlAllowed('https://evil.example/a.js'), false);
  vm.runInContext('window.ALLOW_REMOTE = true; globalThis.ALLOW_REMOTE = true;', initiallyOff.ctx);
  assert.equal(initiallyOff.api.extensionScriptUrlAllowed('https://evil.example/a.js'), false);

  // Undefined at load: assigning ALLOW_REMOTE fresh on window and globalThis must NOT enable it.
  const initiallyUnset = createCommandsEnv();
  vm.runInContext('window.ALLOW_REMOTE = true; globalThis.ALLOW_REMOTE = true;', initiallyUnset.ctx);
  assert.equal(initiallyUnset.api.extensionScriptUrlAllowed('https://evil.example/a.js'), false);

  // On at load: flipping window.ALLOW_REMOTE off must not disable the frozen load-time grant,
  // and mutating one global cannot mutate the other into bypassing non-loopback checks.
  const initiallyOn = createCommandsEnv({ allowRemote: true });
  assert.equal(initiallyOn.api.extensionScriptUrlAllowed('https://evil.example/a.js'), true);
  vm.runInContext('window.ALLOW_REMOTE = false;', initiallyOn.ctx);
  assert.equal(initiallyOn.api.extensionScriptUrlAllowed('https://evil.example/a.js'), true);
  assert.equal(initiallyOn.api.extensionScriptUrlAllowed('file://evil.example/a.js'), false);
  assert.equal(initiallyOn.api.extensionScriptUrlAllowed('https://u:p@evil.example/a.js'), false);
});

test('loadExtensionScript rejects disallowed URLs without injecting a script element', async () => {
  const { api, appended, createElementCalls } = createCommandsEnv({ allowRemote: false });
  const spec = { kind: 'layout', registry: new Map(), sources: new Map(), getGeneration: () => 1 };
  await assert.rejects(
    withDeadline(api.loadExtensionScript(spec, { name: 'evil', url: 'https://evil.example/a.js' }, 1), 'remote rejection'),
    /not local/,
  );
  await assert.rejects(
    withDeadline(api.loadExtensionScript(spec, { name: 'smb', url: 'file://evil.example/share/a.js' }, 1), 'smb file rejection'),
    /not local/,
  );
  assert.equal(appended.length, 0, 'no script element may be appended on rejection');
  assert.equal(createElementCalls.length, 0, 'no script element may be created on rejection');
});

test('loadExtensionScript assigns normalized url.href and resolves on load', async () => {
  const { api, appended, ctx } = createCommandsEnv();
  const registry = new Map();
  const sources = new Map();
  const spec = { kind: 'layout', registry, sources, getGeneration: () => 3 };
  const rawUrl = 'http://LOCALHOST:8080/../extensions/a.js';
  const expectedHref = 'http://localhost:8080/extensions/a.js';

  const promise = api.loadExtensionScript(spec, { name: 'myExt', url: rawUrl }, 3);
  assert.equal(appended.length, 1);
  const script = appended[0];
  assert.equal(script.src, expectedHref, 'script.src must be the normalized url.href');
  assert.equal(script.async, false);

  // Simulate the script registering its extension before onload fires.
  registry.set('myExt', {});
  script.onload();
  await promise;
  assert.equal(sources.get('myExt'), expectedHref, 'sources records normalized url.href');
  assert.equal(script.removed, false);

  // Duplicate (already-loaded normalized URL) resolves without injecting a second script.
  await api.loadExtensionScript(spec, { name: 'myExt', url: expectedHref }, 3);
  assert.equal(appended.length, 1);
});

test('loadExtensionScript times out hung script loads and removes the script element', async () => {
  const { api, timers, appended } = createCommandsEnv();
  const sources = new Map();
  const spec = { kind: 'widget', registry: new Map(), sources, getGeneration: () => 1 };

  // Relative URL also normalizes against location.href before being assigned.
  const rawUrl = 'file:///shell/../shell/ext/hung.js';
  const expectedHref = 'file:///shell/ext/hung.js';
  const promise = api.loadExtensionScript(spec, { name: 'hung', url: rawUrl }, 1);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].src, expectedHref);
  assert.ok(timers.delays().includes(10000),
    `expected a 10s timeout timer, got delays ${timers.delays()}`);

  const fired = timers.fireWhere((t) => t.ms === 10000);
  assert.equal(fired.length, 1, 'exactly one load timeout timer fires');
  await assert.rejects(withDeadline(promise, 'extension script timeout'), /timed out/);
  assert.equal(appended[0].removed, true, 'timed-out script element must be removed');
  assert.equal(sources.has('hung'), false, 'failed load must not populate sources');
});

/* ------------------------------------------------------------------------ *
 * 3. bar.js fetchWeather / geocode coordinate bounds and timeout aborts
 * ------------------------------------------------------------------------ */

function createBarEnv(fetchImpl) {
  const timers = makeFakeTimers();
  const outputs = new Map();
  const noop = () => {};
  const sandbox = {
    outputs,
    console: { log: noop, warn: noop, error: noop },
    window: { addEventListener: noop, removeEventListener: noop },
    document: {
      createElement: makeElementStub,
      head: { append: noop },
      addEventListener: noop,
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
    },
    URL,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: noop,
    clearInterval: noop,
    AbortController,
    fetch: fetchImpl,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${BAR_SOURCE}\n;globalThis.__barApi = { geocode, fetchWeather, fetchWithTimeout, weatherCoordsValid, weatherCache, WEATHER_TIMEOUT };`, sandbox, {
    filename: 'data/shell/bar.js',
  });
  return { api: sandbox.__barApi, timers, outputs };
}

function jsonResponse(payload) {
  return { ok: true, status: 200, json: async () => payload };
}

// Guards async rejections against regressions that never settle a promise:
// fails within 2s instead of hanging the node:test runner indefinitely.
function withDeadline(promise, label) {
  let realTimer;
  const guard = new Promise((resolve, reject) => {
    realTimer = setTimeout(() => reject(new Error(`deadline exceeded: ${label}`)), 2000);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(realTimer));
}

test('geocode rejects non-finite, non-number and out-of-range coordinates', async () => {
  const badCoords = [
    [NaN, 0], [Infinity, 0], [-Infinity, 0],
    [0, NaN], [0, Infinity], [0, -Infinity],
    [undefined, 0], [10, undefined], [null, 10], [10, null],
    ['43.65', -79.38], [43.65, '-79.38'],
    [-90.01, 0], [90.01, 0], [-91, 0], [91, 0],
    [0, -180.01], [0, 180.01], [0, -181], [0, 181],
  ];
  for (const [lat, lon] of badCoords) {
    const { api, timers } = createBarEnv(async () => jsonResponse({ results: [{ latitude: lat, longitude: lon }] }));
    await assert.rejects(api.geocode('Somewhere'), /invalid coordinates/,
      `geocode must reject (${String(lat)}, ${String(lon)})`);
    assert.equal(timers.timers.size, 0, 'geocode timeout timer must be cleared after settling');
  }
});

test('geocode resolves finite in-range coordinates including boundaries', async () => {
  for (const [lat, lon] of [[0, 0], [90, -180], [-90, 180], [43.6532, -79.3832]]) {
    const { api } = createBarEnv(async () => jsonResponse({ results: [{ latitude: lat, longitude: lon }] }));
    const result = await api.geocode('Place');
    assert.deepEqual([...result], [lat, lon]);
  }
});

test('geocode passes an AbortSignal and aborts the fetch on timeout', async () => {
  let capturedSignal = null;
  const { api, timers } = createBarEnv((url, init) => {
    capturedSignal = init?.signal ?? null;
    return new Promise((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('This operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  });

  const promise = api.geocode('London');
  assert.ok(capturedSignal, 'geocode fetch must receive an AbortSignal');
  assert.equal(capturedSignal.aborted, false);
  assert.ok(timers.delays().includes(10000), 'geocode must arm a 10s timeout timer');

  timers.fireWhere((t) => t.ms === 10000);
  await assert.rejects(withDeadline(promise, 'geocode timeout rejection'),
    (err) => err.name === 'AbortError' || /abort/i.test(err.message));
  assert.equal(capturedSignal.aborted, true, 'timeout must abort the in-flight geocode request');
});

test('fetchWeather never issues a forecast request with invalid coordinates', async () => {
  // Invalid coordinates straight from the geocode HTTP response.
  const fetchedUrls = [];
  const env = createBarEnv(async (url) => {
    fetchedUrls.push(url);
    return jsonResponse({ results: [{ latitude: 999, longitude: 0 }] });
  });
  await env.api.fetchWeather('Bad Place');
  assert.equal(fetchedUrls.length, 1, 'only the geocoding request may run');
  assert.ok(fetchedUrls[0].startsWith('https://geocoding-api.open-meteo.com/'));
  assert.equal(env.api.weatherCache.get('bad place')?.text ?? '', '');
});

test('fetchWeather validates coordinates itself and aborts a hung forecast request on timeout', async () => {
  // Case A: geocode lexical overridden to return out-of-range latitude -> no forecast fetch.
  {
    const fetchedUrls = [];
    const timers = makeFakeTimers();
    const outputs = new Map([['DP-1', {
      el: { classList: { contains: () => false } },
      barItemsWidgets: [{ type: 'weather', location: 'Testville' }],
    }]]);
    const sandbox = {
      outputs,
      console: { log() {}, warn() {}, error() {} },
      window: { addEventListener() {}, removeEventListener() {} },
      document: { createElement: makeElementStub, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null },
      URL,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      AbortController,
      fetch: async (url) => { fetchedUrls.push(url); return jsonResponse({ current: { temperature_2m: 1, weather_code: 0 } }); },
    };
    vm.createContext(sandbox);
    vm.runInContext(`${BAR_SOURCE}\n;globalThis.__testApi = { fetchWeather };`, sandbox);
    vm.runInContext('geocode = async () => [NaN, 0];', sandbox);
    await sandbox.__testApi.fetchWeather('Testville');
    assert.equal(fetchedUrls.length, 0, 'fetchWeather must reject NaN latitude before forecast fetch');

    vm.runInContext('geocode = async () => [10, -180.5];', sandbox);
    await sandbox.__testApi.fetchWeather('Testville');
    assert.equal(fetchedUrls.length, 0, 'fetchWeather must reject out-of-range longitude before forecast fetch');
  }

  // Case B: valid geocode result -> forecast fetch gets signal and aborts on 10s timeout.
  const signals = [];
  const timers = makeFakeTimers();
  const outputs = new Map([['DP-1', {
    el: { classList: { contains: () => false } },
    barItemsWidgets: [{ type: 'weather', location: 'Testville' }],
  }]]);
  const sandbox = {
    outputs,
    console: { log() {}, warn() {}, error() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    document: { createElement: makeElementStub, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null },
    URL,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    AbortController,
    fetch: (url, init) => {
      signals.push({ url, signal: init?.signal });
      if (url.startsWith('https://geocoding-api.open-meteo.com/')) {
        return Promise.resolve(jsonResponse({ results: [{ latitude: 43.65, longitude: -79.38 }] }));
      }
      return new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${BAR_SOURCE}\n;globalThis.__testApi = { fetchWeather };`, sandbox);
  const fwPromise = sandbox.__testApi.fetchWeather('Testville');
  for (let i = 0; i < 20 && signals.length < 2; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(signals.length, 2, 'geocode + forecast fetches should both start');
  assert.ok(signals[1].url.includes('latitude=43.65&longitude=-79.38'));
  assert.ok(signals[1].signal && typeof signals[1].signal.aborted === 'boolean',
    'forecast fetch must carry an AbortSignal');
  assert.equal(signals[1].signal.aborted, false);
  timers.fireWhere((t) => t.ms === 10000);
  await withDeadline(fwPromise, 'fetchWeather forecast timeout');
  assert.equal(signals[1].signal.aborted, true, 'hung forecast fetch must be aborted on timeout');
});

/* ------------------------------------------------------------------------ *
 * 4. state.js send() session.unlock password redaction in console.warn
 * ------------------------------------------------------------------------ */

function createStateEnv(bridgeMode) {
  const warns = [];
  const posted = [];
  const bridge = bridgeMode === 'none' ? undefined : {
    postMessage(text) {
      posted.push(text);
      if (bridgeMode === 'throw') throw new Error('simulated bridge failure');
    },
  };
  const sandbox = {
    window: bridge ? { webkit: { messageHandlers: { viewport: bridge } } } : {},
    document: { getElementById: () => null, currentScript: null },
    console: {
      warn: (...args) => { warns.push(args); },
      log() {},
      error() {},
    },
    setTimeout,
    clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${STATE_SOURCE}\n;globalThis.__stateApi = { send };`, sandbox, {
    filename: 'data/shell/state.js',
  });
  return { api: sandbox.__stateApi, warns, posted };
}

test('send redacts session.unlock password on console.warn when no bridge exists', () => {
  const secret = 'CorrectHorseBatteryStaple-Unlock!';
  const { api, warns } = createStateEnv('none');
  const msg = { type: 'session.unlock', password: secret };
  api.send(msg);
  assert.equal(warns.length, 1, 'no-bridge path warns exactly once');
  const serializedWarn = JSON.stringify(warns[0]);
  assert.ok(!serializedWarn.includes(secret), `console.warn leaked password: ${serializedWarn}`);
  const loggedObj = warns[0].find((a) => a && typeof a === 'object');
  assert.ok(loggedObj, 'console.warn should still log the (redacted) message object');
  assert.equal(loggedObj.type, 'session.unlock');
  assert.equal(loggedObj.password, '[redacted]');
  assert.equal(msg.password, secret, 'send must not mutate the caller message');
});

test('send redacts session.unlock password on console.warn when bridge.postMessage throws', () => {
  const secret = 'AnotherSuperSecretPassw0rd#123';
  const { api, warns, posted } = createStateEnv('throw');
  assert.doesNotThrow(() => {
    api.send({ type: 'session.unlock', password: secret });
  }, 'a throwing bridge must not propagate out of send');
  assert.equal(posted.length, 1, 'bridge delivery was attempted');
  // The wire payload still delivers the real password to the compositor.
  assert.equal(JSON.parse(posted[0]).password, secret);

  assert.equal(warns.length, 1, 'throwing-bridge path warns exactly once');
  const serializedWarn = JSON.stringify(warns[0]);
  assert.ok(!serializedWarn.includes(secret), `console.warn leaked password: ${serializedWarn}`);
  const loggedObj = warns[0].find((a) => a && typeof a === 'object' && a.type === 'session.unlock');
  assert.ok(loggedObj, 'warn arguments must include the redacted session.unlock message');
  assert.equal(loggedObj.password, '[redacted]');
});
