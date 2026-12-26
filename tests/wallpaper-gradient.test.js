/* SPDX-License-Identifier: MIT
 *
 * Gradient wallpaper extension: CSS selector/identifier and color-token
 * sanitization tests, without a browser.
 *
 *   node --test tests/wallpaper-gradient.test.js
 *   node tests/wallpaper-gradient.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'examples', 'wallpapers', 'gradient.js'),
  'utf8',
);

const DEFAULT_COLORS = ['#0f172a', '#1e3a8a', '#7c3aed', '#db2777', '#f59e0b'];
const PAYLOAD = 'red); } body { background: url(https://evil) }';

function createEnv() {
  const styles = new Map();
  const head = {
    appendChild(el) {
      styles.set(el.id, el);
      el.parent = head;
    },
  };
  const document = {
    head,
    createElement(tag) {
      return { tagName: tag, id: '', textContent: '', remove() { styles.delete(this.id); } };
    },
    getElementById(id) {
      return styles.get(id) || null;
    },
  };
  let descriptor = null;
  const sandbox = {
    document,
    registerWallpaper(name, desc) {
      assert.equal(name, 'gradient');
      descriptor = desc;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'gradient.js' });

  function makeRoot(output) {
    const classes = new Set();
    return {
      dataset: output === undefined ? {} : { output },
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        contains: (n) => classes.has(n),
      },
      classes,
    };
  }

  return { descriptor, document, styles, makeRoot };
}

test('gradient applies normal per-output selectors, keyframes and custom colors', () => {
  const env = createEnv();
  const root = env.makeRoot('DP-1');
  env.descriptor.apply({ root, options: { colors: ['#123456', 'rgb(10, 20, 30)', 'oklch(0.7 0.15 250 / 0.9)'] } });

  assert.ok(root.classList.contains('wallpaper-gradient-DP-1'));
  const style = env.document.getElementById('wallpaper-gradient-style-DP-1');
  assert.ok(style, 'stylesheet created');
  assert.match(style.textContent, /\.wallpaper-gradient-DP-1\s*\{/);
  assert.match(style.textContent, /@keyframes wallpaper-gradient-shift-DP-1\s*\{/);
  assert.ok(style.textContent.includes('linear-gradient(120deg, #123456, rgb(10, 20, 30), oklch(0.7 0.15 250 / 0.9)) !important;'));

  env.descriptor.clear({ root });
  assert.equal(env.document.getElementById('wallpaper-gradient-style-DP-1'), null);
  assert.equal(root.classList.contains('wallpaper-gradient-DP-1'), false);
});

test('malicious opts.colors payload falls back to default palette without CSS injection', () => {
  const env = createEnv();
  const root = env.makeRoot('DP-1');
  env.descriptor.apply({ root, options: { colors: ['#123456', PAYLOAD] } });

  const style = env.document.getElementById('wallpaper-gradient-style-DP-1');
  assert.ok(style);
  assert.ok(style.textContent.includes(`linear-gradient(120deg, ${DEFAULT_COLORS.join(', ')}) !important;`));
  assert.ok(!style.textContent.includes('evil'), 'no attacker URL in stylesheet');
  assert.ok(!style.textContent.includes('body {'), 'no injected body rule');
  assert.ok(!style.textContent.includes('url('), 'no url() in stylesheet');
  assert.ok(!style.textContent.includes('red);'), 'malicious color token dropped');
});

test('malicious colors are individually dropped when enough safe colors remain', () => {
  const env = createEnv();
  const root = env.makeRoot('HDMI-A-1');
  env.descriptor.apply({
    root,
    options: {
      colors: [
        '#111111',
        'hsl(120, 50%, 50%)',
        PAYLOAD,
        'url(https://evil)',
        'rgb(1, 2, 3); color: red',
        'red; } @import "https://evil";',
        'var(--evil)',
        'expression(alert(1))',
        12345,
        null,
      ],
    },
  });

  const style = env.document.getElementById('wallpaper-gradient-style-HDMI-A-1');
  assert.ok(style.textContent.includes('linear-gradient(120deg, #111111, hsl(120, 50%, 50%)) !important;'));
  assert.ok(!style.textContent.includes('evil'));
  assert.ok(!style.textContent.includes('expression'));
  assert.ok(!style.textContent.includes('var('));
});

test('output identifier is restricted to [A-Za-z0-9_-] with deterministic fallback and symmetric clear', () => {
  const env = createEnv();
  const root = env.makeRoot('DP-1 } body { background: url(https://evil) } /*');
  env.descriptor.apply({ root, options: {} });

  const suffix = root.classList.contains('wallpaper-gradient-DP-1bodybackgroundurlhttpsevil') ? 'DP-1bodybackgroundurlhttpsevil' : null;
  assert.ok(suffix, 'non-safe characters stripped from class suffix');
  assert.match(suffix, /^[A-Za-z0-9_-]+$/);

  const style = env.document.getElementById(`wallpaper-gradient-style-${suffix}`);
  assert.ok(style, 'stylesheet id uses sanitized suffix');
  for (const cls of root.classes) assert.match(cls, /^wallpaper-gradient-[A-Za-z0-9_-]+$/);
  assert.ok(!style.textContent.includes('url('));
  assert.ok(!style.textContent.includes('https://evil'));
  const extraBraces = style.textContent.replace(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*$/, '');
  assert.equal((extraBraces.match(/\{/g) || []).length, 5);
  assert.equal((extraBraces.match(/\}/g) || []).length, 5);

  env.descriptor.clear({ root });
  assert.equal(env.document.getElementById(`wallpaper-gradient-style-${suffix}`), null);
  assert.equal(root.classes.size, 0);

  // Output name made entirely of unsafe characters falls back to 'page'.
  const weirdRoot = env.makeRoot('}}}{;;;');
  env.descriptor.apply({ root: weirdRoot, options: {} });
  assert.ok(weirdRoot.classList.contains('wallpaper-gradient-page'));
  assert.ok(env.document.getElementById('wallpaper-gradient-style-page'));
  env.descriptor.clear({ root: weirdRoot });
  assert.equal(env.document.getElementById('wallpaper-gradient-style-page'), null);

  // Missing dataset output uses 'page' too.
  const pageRoot = env.makeRoot(undefined);
  env.descriptor.apply({ root: pageRoot });
  assert.ok(pageRoot.classList.contains('wallpaper-gradient-page'));
});
