/* SPDX-License-Identifier: MIT
 *
 * Security regression guards for the JS/Blood shell bridge seam. Runs the real
 * extracted `data/fallback.html` script, the `bridge_script` pump/post body from
 * `apps/artery_shell_servoshell/main.blood`, and `data/shell/state.js` inside a
 * Node `vm`, plus evaluates the `FrameGuard.events_allowed` decision table from
 * `pkg/artery_shell_bridge/guard.blood`.
 *
 * Four invariants are enforced:
 *   1. fallback.html renders window title/app_id with `textContent`, never
 *      interpolating untrusted window strings into `innerHTML`.
 *   2. servoshell bridge token travels only in `X-Viewport-Token` (never query
 *      strings), CORS/constant-time compare once `t_0d585a6b` is merged, and
 *      `bridge_script` guards `JSON.parse` and halts on 403/503 without parsing
 *      or retrying plain-text error bodies.
 *   3. `FrameGuard.events_allowed` fails closed (`.None => false`) when the main
 *      frame URL is unknown.
 *   4. `state.js` `send()` never passes a plaintext `session.unlock` password
 *      to `console.warn` (neither the no-bridge nor throwing-bridge path), while
 *      still delivering the real password to a working bridge.
 *
 *   node tests/js_sec_bridge_guard.test.js
 *
 * Exits non-zero on failure.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${!ok && detail ? `: ${detail}` : ''}`);
  if (!ok) failures++;
}

function readRepo(rel) {
  return fs.readFileSync(path.join(__dirname, '..', ...rel.split('/')), 'utf8');
}

/* -------------------------------------------------------------------------
 * 1. data/fallback.html: DOM XSS safety
 * ---------------------------------------------------------------------- */
{
  const html = readRepo('data/fallback.html');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  check('fallback.html contains an inline script', !!scriptMatch);
  const script = scriptMatch ? scriptMatch[1] : '';

  check('fallback label uses textContent', /label\.textContent\s*=/.test(script));
  check('no innerHTML assignment interpolates title/app_id',
    !/\binnerHTML\s*=[^;\n]*(?:\btitle\b|\bapp_id\b|views\.get)/.test(script),
    'found innerHTML assignment referencing title/app_id/views.get');

  const evilTitle = '<img src=x onerror="globalThis.__xss_fired=1">WindowTitle';
  const evilAppId = '<svg onload="globalThis.__xss_fired=1">AppIdPayload';
  const innerHTMLWrites = [];
  const created = [];
  const listeners = {};
  let nextId = 1;

  function makeElement(tag) {
    const el = {
      _id: nextId++,
      tagName: String(tag).toUpperCase(),
      className: '',
      children: [],
      _text: '',
      _html: '',
      append(...nodes) { this.children.push(...nodes); },
    };
    Object.defineProperty(el, 'textContent', {
      get() { return this._text; },
      set(v) { this._text = String(v); },
    });
    Object.defineProperty(el, 'innerHTML', {
      get() { return this._html; },
      set(v) {
        this._html = String(v);
        innerHTMLWrites.push({ tag: el.tagName, value: String(v) });
      },
    });
    created.push(el);
    return el;
  }

  const listEl = makeElement('div');
  listEl.id = 'list';
  const windowObj = {
    webkit: undefined,
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
  };
  const sandbox = {
    window: windowObj,
    document: {
      getElementById(id) { return id === 'list' ? listEl : null; },
      createElement(tag) { return makeElement(tag); },
    },
    innerHeight: 1080,
    innerWidth: 1920,
    Map,
    Math,
    JSON,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox, { filename: 'fallback.html:inline-script' });

  for (const fn of listeners.viewport || []) {
    fn({ detail: { type: 'view.added', id: 7, title: evilTitle, app_id: 'org.example.App' } });
    fn({ detail: { type: 'view.added', id: 8, title: '', app_id: evilAppId } });
  }

  const labelSpans = created.filter((el) => el.tagName === 'SPAN');
  const labelsText = labelSpans.map((el) => el.textContent);
  check('fallback label renders window title via textContent verbatim',
    labelsText.includes(evilTitle), `labels=${JSON.stringify(labelsText)}`);
  check('fallback label falls back to app_id via textContent verbatim',
    labelsText.includes(evilAppId), `labels=${JSON.stringify(labelsText)}`);
  const taintedHtmlWrites = innerHTMLWrites.filter(
    (w) => w.value.includes(evilTitle)
      || w.value.includes(evilAppId)
      || w.value.includes('org.example.App')
      || /<img\b|<svg\b|<script\b/i.test(w.value),
  );
  check('no innerHTML write ever receives window title/app_id markup',
    taintedHtmlWrites.length === 0, `tainted=${JSON.stringify(taintedHtmlWrites)}`);
  check('fallback script did not evaluate injected markup',
    sandbox.__xss_fired !== true);
}

/* -------------------------------------------------------------------------
 * 2. apps/artery_shell_servoshell/main.blood: token header, CORS, pump guards
 * ---------------------------------------------------------------------- */
const servoshellSrc = readRepo('apps/artery_shell_servoshell/main.blood');

function extractPushStr(body, bufferName) {
  const re = new RegExp('\\b' + bufferName + '\\.push_str\\("((?:[^"\\\\]|\\\\.)*)"\\)', 'g');
  const out = [];
  let m;
  while ((m = re.exec(body)) !== null) {
    out.push(JSON.parse(`"${m[1]}"`));
  }
  return out.join('');
}

const bridgeFnMatch = servoshellSrc.match(/pub fn bridge_script\([\s\S]*?\n\}/);
check('main.blood defines bridge_script', !!bridgeFnMatch);
const bridgeFnBody = bridgeFnMatch ? bridgeFnMatch[0] : '';
const postJs = extractPushStr(bridgeFnBody, 'post_b');
const tailJs = extractPushStr(bridgeFnBody, 'tail_b');
check('bridge_script post_b and tail_b JS extracted', postJs.length > 0 && tailJs.length > 0);

check('server never accepts token from query string',
  !/query_value\([^,]+,\s*"token"\)/.test(servoshellSrc)
    && !/query_value\([^,]+,\s*"access_token"\)/.test(servoshellSrc));
check('server reads token only from X-Viewport-Token header and enforces 403',
  /k == "x-viewport-token"/.test(servoshellSrc)
    && /req\.token/.test(servoshellSrc)
    && /status: 403/.test(servoshellSrc));

/* CORS restriction + constant-time token comparison land with t_0d585a6b.
 * Gate strictly on that change being present so a post-merge regression of
 * wildcard CORS or early-exit token compare fails loudly. */
const t0d585a6bMerged = /token_matches|token_constant_time_eq|cors_allow_origin/.test(servoshellSrc);
if (!t0d585a6bMerged) {
  console.log('skip t_0d585a6b CORS/constant-time token checks (not yet merged into this worktree)');
} else {
  const fmtMatch = servoshellSrc.match(/pub fn format_http_response\([\s\S]*?\n\}/);
  check('format_http_response never emits wildcard Access-Control-Allow-Origin',
    !!fmtMatch && !/Access-Control-Allow-Origin:\s*\*/.test(fmtMatch[0]),
    'wildcard ACAO header still emitted');
  check('token auth uses constant-time token_matches helper (not early-exit !=)',
    /token_matches\s*\(\s*req\.token\s*,\s*expected_token\s*\)/.test(servoshellSrc)
      && !/req\.token\s*!=\s*\.Some\(expected_token/.test(servoshellSrc));
}

async function settleMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/* Run the real extracted bridge JS with scripted endpoint responses.
 * Timers are captured (never real 250ms sleeps) and drainTimers() fires them
 * deterministically so a forbidden retry loop reveals itself in extra fetches. */
async function runBridge({ eventResponses = [], runPost = false, drainRounds = 4 }) {
  const calls = [];
  const events = [];
  const timers = [];
  const jsonCalls = [];
  const consoleErrors = [];
  let reloads = 0;
  const TOKEN = 'tok_sec_reg_9f8e7d6c5b4a';
  let windowObj;

  function handleFetch(url, opts = {}) {
    calls.push({ url, opts });
    const isEvents = url.includes('/events');
    const spec = isEvents ? eventResponses[calls.filter((c) => c.url.includes('/events')).length - 1] : undefined;
    if (!spec) {
      return new Promise(() => {});
    }
    return Promise.resolve({
      status: spec.status,
      ok: spec.status >= 200 && spec.status < 300,
      json() {
        jsonCalls.push({ url, status: spec.status });
        if (spec.jsonThrows) {
          return Promise.reject(new Error('r.json() must not be called for this status'));
        }
        return Promise.resolve(spec.batch);
      },
    });
  }

  const sandbox = {
    ORIGIN: 'http://127.0.0.1:4321',
    TOKEN,
    fetch: handleFetch,
    window: (windowObj = {
      location: {
        href: 'http://127.0.0.1:8080/',
        protocol: 'http:',
        hostname: '127.0.0.1',
        reload() { reloads += 1; },
      },
      dispatchEvent(ev) { events.push(ev); },
      addEventListener() {},
    }),
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    console: {
      log() {},
      warn() {},
      error(...args) { consoleErrors.push(args); },
    },
  };
  sandbox.top = sandbox.window;
  sandbox.globalThis = sandbox;
  windowObj.top = windowObj;
  vm.createContext(sandbox);

  const script = `${postJs}\n${tailJs}\n;globalThis.__post = post;`;
  vm.runInContext(script, sandbox, { filename: 'servoshell-bridge.js' });
  await settleMicrotasks();

  if (runPost) {
    sandbox.__post('{"type":"view.query"}', false);
    sandbox.__post('{"type":"view.close","id":1}', true);
    await settleMicrotasks();
  }

  for (let round = 0; round < drainRounds; round++) {
    await settleMicrotasks();
    const pending = timers.splice(0, timers.length);
    if (pending.length === 0) break;
    for (const t of pending) t.fn();
  }
  await settleMicrotasks();

  return { calls, events, timers, jsonCalls, reloads, TOKEN, consoleErrors };
}

(async () => {
  /* 2a. Header-only token on both /events and /send */
  {
    const { calls, TOKEN } = await runBridge({
      eventResponses: [{ status: 204 }],
      runPost: true,
    });
    check('bridge issues both /events and /send requests',
      calls.some((c) => c.url.includes('/events')) && calls.some((c) => c.url.includes('/send')),
      `urls=${JSON.stringify(calls.map((c) => c.url))}`);
    check('every bridge fetch sends X-Viewport-Token header',
      calls.length > 0 && calls.every((c) => c.opts
        && c.opts.headers
        && c.opts.headers['X-Viewport-Token'] === TOKEN));
    check('no bridge fetch leaks token in URL or query string',
      calls.every((c) => {
        if (c.url.includes(TOKEN)) return false;
        const u = new URL(c.url);
        for (const key of u.searchParams.keys()) {
          if (!['after', 'fresh', 'batch'].includes(key)) return false;
        }
        return true;
      }),
      `urls=${JSON.stringify(calls.map((c) => c.url))}`);
  }

  /* 2b. 403/503 halt: no r.json() on plain-text error bodies, no retry loop */
  for (const status of [403, 503]) {
    const res = await runBridge({
      eventResponses: [{ status, jsonThrows: true }],
      drainRounds: 6,
    });
    check(`bridge halts on ${status} without parsing body or retrying`,
      res.calls.length === 1
        && res.jsonCalls.length === 0
        && res.timers.length === 0
        && res.events.length === 0
        && res.reloads === 0,
      `fetches=${res.calls.length} json=${res.jsonCalls.length} pendingTimers=${res.timers.length}`);
  }

  /* 2c. JSON.parse guarded: malformed item payload cannot kill the pump */
  {
    const res = await runBridge({
      eventResponses: [
        {
          status: 200,
          batch: {
            next: 2,
            items: [
              { kind: 'event', data: '{this is not json' },
              { kind: 'event', data: '{"type":"view.focused","id":3}' },
            ],
          },
        },
        {
          status: 200,
          batch: {
            next: 3,
            items: [{ kind: 'event', data: '{"type":"output.layout","outputs":[]}' }],
          },
        },
      ],
      drainRounds: 4,
    });
    const eventCalls = res.calls.filter((c) => c.url.includes('/events')).length;
    const types = res.events.map((e) => e.detail && e.detail.type);
    check('guarded JSON.parse keeps bridge pump polling after malformed item',
      eventCalls >= 2 && types.includes('output.layout'),
      `eventPolls=${eventCalls} dispatched=${JSON.stringify(types)}`);
  }

  /* -----------------------------------------------------------------------
   * 3. pkg/artery_shell_bridge/guard.blood: FrameGuard.events_allowed fail-closed
   * --------------------------------------------------------------------- */
  {
    const guardSrc = readRepo('pkg/artery_shell_bridge/guard.blood');
    const evMatch = guardSrc.match(/pub fn FrameGuard\.events_allowed\([^)]*\) -> bool \{([\s\S]*?)\n\}/);
    check('guard.blood defines FrameGuard.events_allowed', !!evMatch);
    const body = evMatch ? evMatch[1] : '';
    check('FrameGuard.events_allowed fails closed with .None => false',
      /\.None\s*=>\s*false\b/.test(body) && !/\.None\s*=>\s*true\b/.test(body),
      `body=${body.trim().replace(/\s+/g, ' ')}`);

    const someMatch = body.match(/\.Some\([^)]*\)\s*=>\s*([^\n]+)/);
    const noneMatch = body.match(/\.None\s*=>\s*([^\n]+)/);
    const allowedExpr = (expr) => expr === 'true'
      || expr === 'false'
      || expr.trim() === 'artery_ipc.shell_url_allowed(url)';
    check('events_allowed match arms have auditable expressions',
      !!someMatch && !!noneMatch
        && allowedExpr(someMatch[1].trim()) && allowedExpr(noneMatch[1].trim()));

    if (someMatch && noneMatch && allowedExpr(someMatch[1].trim()) && allowedExpr(noneMatch[1].trim())) {
      const someJs = someMatch[1].trim().replace(/artery_ipc\.shell_url_allowed\(url\)/, 'shellUrlAllowed(url)');
      const noneJs = noneMatch[1].trim();
      const evalDecision = vm.runInNewContext(
        `(function (mainUrlIsSome, url, shellUrlAllowed) { return mainUrlIsSome ? (${someJs}) : (${noneJs}); })`,
      );
      const allowLocal = (u) => u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost') || u.startsWith('file://');
      check('behavioral: events_allowed(None) is false',
        evalDecision(false, undefined, allowLocal) === false);
      check('behavioral: events_allowed(allowed loopback URL) stays true',
        evalDecision(true, 'http://127.0.0.1:4321/shell', allowLocal) === true);
      check('behavioral: events_allowed(disallowed remote URL) is false',
        evalDecision(true, 'https://evil.example.com/', allowLocal) === false);
    }
  }

  /* -----------------------------------------------------------------------
   * 4. data/shell/state.js: send() scrubs password before console.warn
   * --------------------------------------------------------------------- */
  {
    const stateSrc = readRepo('data/shell/state.js');
    const SECRET = 'CorrectHorseBatteryStaple-Unlock-9!';

    function runSendScenario(bridgeBehavior) {
      const warns = [];
      const posted = [];
      const bridge = bridgeBehavior === 'none' ? undefined : {
        postMessage(payload) {
          posted.push(payload);
          if (bridgeBehavior === 'throw') {
            throw new Error('simulated torn-down bridge');
          }
        },
      };
      const windowObj = {
        addEventListener() {},
        location: { href: 'file:///shell/index.html' },
      };
      if (bridge) {
        windowObj.webkit = { messageHandlers: { viewport: bridge } };
      }
      const sandbox = {
        console: {
          warn: (...args) => warns.push(args),
          log() {},
          error() {},
        },
        window: windowObj,
        document: {
          addEventListener() {},
          getElementById() { return null; },
          querySelector() { return null; },
          querySelectorAll() { return []; },
        },
        setTimeout() { return 1; },
        clearTimeout() {},
        setInterval() { return 1; },
        clearInterval() {},
        navigator: { userAgent: 'node' },
        innerWidth: 1920,
        innerHeight: 1080,
      };
      sandbox.globalThis = sandbox;
      vm.createContext(sandbox);
      vm.runInContext(`${stateSrc}\n;globalThis.__send = send;`, sandbox, { filename: 'state.js' });
      const msg = { type: 'session.unlock', generation: 3, password: SECRET };
      sandbox.__send(msg);
      const renderedWarns = warns.map((args) => args.map((a) => {
        if (typeof a === 'string') return a;
        try { return JSON.stringify(a); } catch { return String(a); }
      }).join(' '));
      return { warns, renderedWarns, posted, msg };
    }

    for (const scenario of ['none', 'throw']) {
      const r = runSendScenario(scenario);
      check(`console.warn fires on ${scenario} bridge path (test actually exercises it)`,
        r.warns.length > 0, `warns=${r.warns.length}`);
      check(`password never appears in console.warn on ${scenario} bridge path`,
        r.renderedWarns.every((line) => !line.includes(SECRET))
          && r.warns.every((args) => args.every((a) => !a || typeof a !== 'object' || a.password !== SECRET)),
        `warns=${JSON.stringify(r.renderedWarns)}`);
    }

    const okBridge = runSendScenario('ok');
    check('session.unlock still sends real password to working bridge',
      okBridge.posted.some((p) => {
        try {
          const parsed = JSON.parse(p);
          return parsed.type === 'session.unlock' && parsed.password === SECRET;
        } catch { return false; }
      }));
    check('password not leaked via console.warn when bridge succeeds',
      okBridge.renderedWarns.every((line) => !line.includes(SECRET)));
  }

  if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('all js bridge/security guard checks passed');
})();
