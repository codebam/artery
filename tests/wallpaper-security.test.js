/* SPDX-License-Identifier: MIT
 *
 * Security regression tests for data/shell/wallpaper.js URL scheme and CSS
 * value sanitisation. Runs standalone under `node --test`.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const WALLPAPER_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'data', 'shell', 'wallpaper.js'), 'utf8');

function makeClassList() {
  const classes = new Set();
  return {
    contains: (name) => classes.has(name),
    add: (...names) => names.forEach((n) => classes.add(n)),
    remove: (...names) => names.forEach((n) => classes.delete(n)),
    toggle: (name, force) => {
      const want = force === undefined ? !classes.has(name) : Boolean(force);
      if (want) classes.add(name);
      else classes.delete(name);
      return want;
    },
  };
}

function makeStyle() {
  const props = new Map();
  return {
    setProperty: (k, v) => { props.set(k, String(v)); },
    getPropertyValue: (k) => (props.has(k) ? props.get(k) : ''),
    removeProperty: (k) => { props.delete(k); },
  };
}

function makeHarness() {
  const root = {
    classList: makeClassList(),
    style: makeStyle(),
  };
  const videoEl = {
    hidden: true,
    attrs: {},
    getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; },
    setAttribute(name, val) { this.attrs[name] = String(val); },
    removeAttribute(name) { delete this.attrs[name]; },
    pause() { this.paused = true; },
    load() { this.loads = (this.loads || 0) + 1; },
    play() { this.playing = true; return Promise.resolve(); },
  };
  const outputEl = { classList: makeClassList(), style: makeStyle() };
  const sandbox = {
    console: { error() {}, log() {} },
    URL,
    Set,
    Map,
    Promise,
    JSON,
    document: {
      documentElement: root,
      getElementById: (id) => (id === 'wallpaper-media' ? videoEl : null),
    },
    outputs: new Map([['DP-1', {
      name: 'DP-1', el: outputEl, wallpaperEl: videoEl,
    }]]),
    WALLPAPER_MODES: ['fit', 'stretch', 'center', 'tile'],
    wallpaperVideoSrc: null,
  };
  vm.createContext(sandbox);
  vm.runInContext(WALLPAPER_SRC, sandbox, { filename: 'wallpaper.js' });
  return {
    root,
    videoEl,
    outputEl,
    videoFor: (v) => vm.runInContext(`wallpaperVideoUrl(${JSON.stringify(v)})`, sandbox),
    apply: (wallpaper) => vm.runInContext(
      `applyWallpaperConfig(${JSON.stringify({ wallpaper, wallpaper_mode: 'fit' })})`,
      sandbox),
  };
}

function assertRejected(h, payload) {
  h.apply(payload);
  assert.equal(h.root.style.getPropertyValue('--wallpaper'), '',
    `--wallpaper must stay empty for ${JSON.stringify(payload)}`);
  assert.equal(h.root.style.getPropertyValue('--wallpaper-color'), '',
    `--wallpaper-color must stay empty for ${JSON.stringify(payload)}`);
  assert.equal(h.videoEl.getAttribute('src'), null,
    `video src must stay unset for ${JSON.stringify(payload)}`);
  assert.equal(h.root.classList.contains('wallpaper-video'), false);
}

test('wallpaperVideoUrl allows only file:, http:, and https: video URLs', () => {
  const h = makeHarness();
  assert.equal(h.videoFor('file:///pic/loop.mp4'), 'file:///pic/loop.mp4');
  assert.equal(h.videoFor('https://host/clip.WEBM'), 'https://host/clip.WEBM');
  assert.equal(h.videoFor('http://127.0.0.1/loop.mp4?token=abc#t=3'),
    'http://127.0.0.1/loop.mp4?token=abc#t=3');
  for (const bad of [
    'ftp://host/loop.mp4',
    'javascript://host/loop.mp4',
    'javascript:alert(1)//.mp4',
    'data:video/mp4;base64,AAAA',
    'blob:https://host/loop.mp4',
    'ws://host/loop.mp4',
    'url(https://host/loop.mp4)',
    'https://host/loop.mp4\n',
    'java\tscript://host/loop.mp4',
  ]) {
    assert.equal(h.videoFor(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('unsafe schemes and bare data:/javascript: values are rejected', () => {
  for (const payload of [
    'javascript:alert(1)',
    'javascript://host/x.png',
    'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:image/png;base64,iVBORw0KGgo=',
    'ftp://host/pic.png',
    'blob:https://host/id',
    'vbscript:msgbox(1)',
  ]) {
    assertRejected(makeHarness(), payload);
  }
});

test('url() with unsafe schemes, semicolons, or backslash-escaped quotes is rejected', () => {
  for (const payload of [
    'url(javascript:alert(1))',
    'url("javascript:alert(1)")',
    "url('data:image/svg+xml,<svg onload=alert(1)>')",
    'url(data:image/svg+xml;base64,PHN2Zz4=)',
    'url(ftp://host/pic.png)',
    'url(https://host/pic.png; color: red)',
    'url(https://host/pic.png); background: url(javascript:alert(1))',
    'url(https://host/pic.png);background:red)',
    'url("https://host/pic.png") ; color: red',
    'url("file:///pic/a\\"); background: url(javascript:alert(1)); /*")',
    "url('file:///pic/a\\');background:red;/*')",
    'url(file:///pic/a\\n.png)',
    'url(https://host/pic.png\n)',
  ]) {
    assertRejected(makeHarness(), payload);
  }
});

test('raw URL backslash/quote tricks and CSS declaration smuggling are rejected', () => {
  for (const payload of [
    'https://host/a\\");color:red;/*',
    'file:///pic/a\\");color:red;/*',
    'https://host/pic.png");background:url(https://evil.example/x)',
    'linear-gradient(red, blue); background: url(https://evil.example/x)',
    'linear-gradient(url(https://evil.example/x), blue)',
    '#1a1b26; background: url(https://evil.example/x)',
    'rgb(1, 2, 3); color: red',
    'expression(alert(1))',
  ]) {
    assertRejected(makeHarness(), payload);
  }
});

test('an unsafe wallpaper replaces a previously playing film without loading it', () => {
  const h = makeHarness();
  h.apply('file:///pic/loop.mp4');
  assert.equal(h.videoEl.getAttribute('src'), 'file:///pic/loop.mp4');
  assert.equal(h.root.classList.contains('wallpaper-video'), true);
  assertRejected(h, 'javascript://host/loop.mp4');
  assertRejected(h, 'data:image/svg+xml;base64,AAAA');
});

test('safe local and remote images, colours, gradients, and videos still work', () => {
  {
    const h = makeHarness();
    h.apply('file:///pic/wall.png');
    assert.equal(h.root.style.getPropertyValue('--wallpaper'),
      'url("file:///pic/wall.png")');
  }
  {
    const h = makeHarness();
    h.apply('https://host/wall.png?size=large');
    assert.equal(h.root.style.getPropertyValue('--wallpaper'),
      'url("https://host/wall.png?size=large")');
  }
  {
    const h = makeHarness();
    h.apply('url("https://host/wall.png")');
    assert.equal(h.root.style.getPropertyValue('--wallpaper'),
      'url("https://host/wall.png")');
  }
  {
    const h = makeHarness();
    h.apply("url('/pic/wall.png')");
    assert.equal(h.root.style.getPropertyValue('--wallpaper'),
      'url("/pic/wall.png")');
  }
  for (const colour of ['#1a1b26', '#abc', 'rgb(26, 27, 38)', 'transparent']) {
    const h = makeHarness();
    h.apply(colour);
    assert.equal(h.root.style.getPropertyValue('--wallpaper-color'), colour);
  }
  for (const grad of [
    'linear-gradient(#1a1b26, #24283b)',
    'radial-gradient(rgb(26,27,38), rgb(36,40,59))',
  ]) {
    const h = makeHarness();
    h.apply(grad);
    assert.equal(h.root.style.getPropertyValue('--wallpaper'), grad);
  }
  for (const film of ['file:///pic/loop.mp4', 'https://host/clip.webm']) {
    const h = makeHarness();
    h.apply(film);
    assert.equal(h.videoEl.getAttribute('src'), film);
    assert.equal(h.root.style.getPropertyValue('--wallpaper'), '');
    assert.equal(h.root.classList.contains('wallpaper-video'), true);
  }
});
