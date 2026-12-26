/* SPDX-License-Identifier: MIT
 *
 * Desktop wallpaper: video media lifecycle, per-output class sync, wallpaper
 * extensions, OLED drive-budget guard, and wallpaper config application.
 *
 * One of the ordered scripts that make up the shell; see index.html for the
 * load order and shell.md for what the whole is meant to do.
 */

/* The extensions the shell plays as a moving wallpaper.
 *
 * A video is the one wallpaper the page cannot draw as a CSS background:
 * there is no `url()` an engine plays, and `object-fit` lives on a media
 * element rather than on a `background-image`. The list is by extension
 * because that is all a resolved URL carries — the compositor checks the
 * file, not the container — and a codec the engine cannot decode shows the
 * desktop colour where the film would be, the same as an unsupported image
 * does. */
const WALLPAPER_VIDEO_EXTENSIONS = new Set([
  'mp4', 'm4v', 'mov', 'webm', 'ogv', 'mkv',
]);

const WALLPAPER_SAFE_URL_SCHEMES = new Set(['file:', 'http:', 'https:']);
const WALLPAPER_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
/* eslint-disable-next-line no-control-regex */
const WALLPAPER_CONTROL_RE = /[\x00-\x1f\x7f]/;

function parseWallpaperUrl(value) {
  if (typeof value !== 'string' || value === '' || WALLPAPER_CONTROL_RE.test(value)
      || value.includes('\\') || value.includes('"') || value.includes("'")) {
    return null;
  }
  try {
    const parsed = new URL(value);
    return WALLPAPER_SAFE_URL_SCHEMES.has(parsed.protocol) ? parsed : null;
  } catch (error) {
    return null;
  }
}

/* Quote a URL for a CSS `url("...")` token: percent-encoding backslash and
 * double quote means neither can close the string or escape out of it. */
function wallpaperCssUrl(url) {
  return `url("${url.replace(/\\/g, '%5C').replace(/"/g, '%22')}")`;
}

/* A single CSS function token with balanced parentheses and nothing after
 * its closing paren: no escapes, control characters, statement separators
 * (`;`) or block delimiters that could smuggle extra declarations. */
function isPlainCssCall(value) {
  if (WALLPAPER_CONTROL_RE.test(value) || /[\\;{}]/.test(value)) return false;
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '(') depth++;
    else if (value[i] === ')') {
      depth--;
      if (depth < 0 || (depth === 0 && i !== value.length - 1)) return false;
    }
  }
  return depth === 0 && value.endsWith(')');
}

/* Validate an explicit `url(...)` value and re-emit it in canonical quoted
 * form. Anything with a scheme must parse under the safe scheme allowlist;
 * scheme-less paths are local relative/absolute paths and must not carry a
 * colon, escape, or quote trick. Returns null when unsafe. */
function wallpaperImageFromCssUrl(value) {
  if (!isPlainCssCall(value) || !value.toLowerCase().startsWith('url(')) return null;
  const body = value.slice(4, -1).trim();
  let target = null;
  const quoted = /^(['"])([^'"]*)\1$/.exec(body);
  if (quoted) {
    target = quoted[2];
  } else if (body !== '' && !/[\s()'"]/.test(body)) {
    target = body;
  }
  if (!target || target.includes('\\') || WALLPAPER_CONTROL_RE.test(target)) return null;
  if (WALLPAPER_SCHEME_RE.test(target)) {
    const parsed = parseWallpaperUrl(target);
    return parsed === null ? null : wallpaperCssUrl(parsed.href);
  }
  if (target.includes(':')) return null;
  return wallpaperCssUrl(target);
}

/* Video sources the engine has already failed to decode, remembered by URL
 * rather than only on the element that saw the error: a replugged output gets
 * a fresh media element and must not retry the same unplayable film. Bounded
 * so a config cycler cannot grow it without limit. */
const WALLPAPER_FAILED_VIDEO_MAX = 16;
const wallpaperFailedVideoUrls = new Set();

function rememberFailedWallpaperVideo(url) {
  if (typeof url !== 'string' || url === '') return;
  wallpaperFailedVideoUrls.delete(url);
  wallpaperFailedVideoUrls.add(url);
  while (wallpaperFailedVideoUrls.size > WALLPAPER_FAILED_VIDEO_MAX) {
    const oldest = wallpaperFailedVideoUrls.values().next().value;
    wallpaperFailedVideoUrls.delete(oldest);
  }
}

/* Give each output its own copy of the options so one extension mutating its
   context cannot leak into another output's apply or the stored config. */
function cloneWallpaperOptions(options) {
  const source = options ?? {};
  if (source === null || typeof source !== 'object') return source;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(source);
    } catch (_) {
      /* Not structured-cloneable: fall through to a shallow copy. */
    }
  }
  if (Array.isArray(source)) return source.slice();
  const copy = {};
  for (const key of Object.keys(source)) copy[key] = source[key];
  return copy;
}

/* What a resolved wallpaper URL names, when it names a video.
 *
 * CSS values are never films, however they are spelled: `url(/pic/loop.mp4)`
 * is a picture the engine is asked for and not something this can play, and a
 * gradient has no file at all. Only `file:`, `http:` and `https:` URLs are
 * eligible; other schemes (`ftp:`, `javascript:`, `data:`) are never played.
 * A URL's extension is read without its query or fragment, because a server
 * that hands a film out usually appends a token to it. Returns the URL itself,
 * or null for "draw it as a picture". */
function wallpaperVideoUrl(value) {
  if (typeof value !== 'string') return null;
  if (/^(url\(|[a-z-]*gradient\()/i.test(value)) return null;
  const parsed = parseWallpaperUrl(value);
  if (parsed === null) return null;
  const path = parsed.pathname;
  const slash = path.lastIndexOf('/');
  const dot = path.lastIndexOf('.');
  if (dot <= slash) return null;
  return WALLPAPER_VIDEO_EXTENSIONS.has(path.slice(dot + 1).toLowerCase())
    ? value : null;
}

/* Classify a non-video wallpaper value into `{ value, image, colour }`, or
 * return null when it is an unsafe URL or CSS value (which must never fall
 * through into `--wallpaper` or `--wallpaper-color`). */
function classifyWallpaperValue(raw) {
  const video = wallpaperVideoUrl(raw);
  if (video !== null) return { value: raw, video, image: null, colour: null };
  if (/^url\(/i.test(raw)) {
    const image = wallpaperImageFromCssUrl(raw);
    return image === null ? null : { value: raw, video: null, image, colour: null };
  }
  if (/^[a-z-]*gradient\(/i.test(raw)) {
    if (!isPlainCssCall(raw) || /url\s*\(/i.test(raw)) return null;
    return { value: raw, video: null, image: raw, colour: null };
  }
  if (WALLPAPER_SCHEME_RE.test(raw)) {
    const parsed = parseWallpaperUrl(raw);
    if (parsed === null) return null;
    return {
      value: raw, video: null, image: wallpaperCssUrl(parsed.href), colour: null,
    };
  }
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(raw)
      || /^(?:transparent|[a-z]+)$/i.test(raw)
      || (/^(?:rgba?|hsla?)\(/i.test(raw) && isPlainCssCall(raw)
          && !/url\s*\(/i.test(raw))) {
    return { value: raw, video: null, image: null, colour: raw };
  }
  return null;
}

/* Play a video as one output's desktop background, or stop and unload the
 * one it was playing when `url` is null.
 *
 * There is one media element per output desktop, because one element across
 * the page is one film cropped by the seam between two monitors. This is the
 * only thing that fills any of them. `src` is compared first so that a config
 * message about something else — a gap, a border, a theme — does not restart
 * the film from its first frame every time it arrives, which is exactly what a
 * desk would look like while somebody adjusted it. */
function applyWallpaperMediaTo(media, url) {
  /* A custom shell need not have the element: the still-picture half of this
     event is all it has to honour for the compositor's config to be right. */
  if (!media) return;
  /* A codec this engine cannot decode never plays and never says so through
     `play()`: the load fails, which is an `error` on the element. Left alone
     that shows the film's transparent frame over a transparent desktop — a
     rectangle of nothing. Unload it instead and leave the element visible on
     its own background colour, which is the desktop colour, the same fallback
     a refused autoplay takes below. The `wallpaper-video` class comes off with
     it (root first, then every output) so no desktop is left transparent over
     a film that is not there, and the failed source is remembered so a config
     re-broadcast does not retry the same undecodable file on every layout
     change. Wired once per element; an element without `addEventListener`
     keeps the old behaviour. The source is compared first because a second
     wallpaper can arrive while this error is in flight, and its failure must
     not disturb the one that replaced it. */
  if (typeof media.addEventListener === 'function'
      && !media._wallpaperErrorWired) {
    media._wallpaperErrorWired = true;
    media.addEventListener('error', () => {
      /* An error carries no source of its own, so the only film it can be
         judged against is the one remembered for this element. If that
         source is no longer the element's `src` (replaced, or already
         unloaded) the failure belongs to a film that is gone and must not
         disturb the one in force. */
      if (!media._wallpaperUrl || media.getAttribute('src') !== media._wallpaperUrl) return;
      const failed = media._wallpaperUrl;
      media._wallpaperUrl = null;
      media._wallpaperFailedUrl = failed;
      rememberFailedWallpaperVideo(failed);
      /* Clear the remembered source so an output that arrives after this
         failure does not try the same unplayable film again. */
      if (wallpaperVideoSrc === failed) wallpaperVideoSrc = null;
      if (typeof media.pause === 'function') media.pause();
      media.removeAttribute('src');
      if (typeof media.load === 'function') media.load();
      media.hidden = false;
      /* Another output playing a different film keeps the page-level class;
         the failed output's own desktop drops it either way. With no other
         film in force, the root class comes off and every output re-syncs. */
      let otherFilm = false;
      for (const output of outputs.values()) {
        const el = output?.wallpaperEl;
        if (!el || el === media) continue;
        const otherUrl = el._wallpaperUrl;
        if (otherUrl && otherUrl !== failed) { otherFilm = true; break; }
      }
      if (!otherFilm && typeof document.getElementById === 'function') {
        const page = document.getElementById('wallpaper-media');
        if (page && page !== media && page._wallpaperUrl
            && page._wallpaperUrl !== failed) {
          otherFilm = true;
        }
      }
      if (!otherFilm) {
        document.documentElement.classList.remove('wallpaper-video');
        if (typeof syncOutputWallpaper === 'function') {
          for (const output of outputs.values()) syncOutputWallpaper(output);
        }
      } else {
        for (const output of outputs.values()) {
          if (output?.wallpaperEl === media && output.el?.classList) {
            output.el.classList.remove('wallpaper-video');
          }
        }
      }
    });
  }
  const previous = media.getAttribute('src');
  if (url === null) {
    media._wallpaperUrl = null;
    media._wallpaperFailedUrl = null;
    if (previous === null) {
      media.hidden = true;
      return;
    }
    if (typeof media.pause === 'function') media.pause();
    media.removeAttribute('src');
    media.hidden = true;
    /* Dropping the source is not enough for every engine: `load()` is what
       makes it stop decoding, release the buffer and let the file go. */
    if (typeof media.load === 'function') media.load();
    return;
  }
  /* Remember the source this call put up, so the element's own `error`
     handler above can tell a failure of this film from a stale one, and so a
     source known to be undecodable is not set and played again on every
     config re-broadcast or fresh media element. */
  media._wallpaperUrl = url;
  if (media._wallpaperFailedUrl === url || wallpaperFailedVideoUrls.has(url)) {
    /* Settled as undecodable: show the desktop colour and stop here, rather
       than leaving `src` set to play a film that cannot play. */
    media.hidden = false;
    return;
  }
  if (previous !== url) {
    media._wallpaperFailedUrl = null;
    media.setAttribute('src', url);
    if (typeof media.load === 'function') media.load();
  }
  media.hidden = false;
  /* Muted and looping are not a choice here: a desktop that made noise would
     be a bug, and one that stopped after a few seconds would be a broken
     wallpaper. Both are stated again in script because an engine that only
     begins autoplay for an already-muted element must see it muted before
     the source is played, not after. */
  media.autoplay = true;
  media.muted = true;
  media.loop = true;
  media.playsInline = true;
  if (typeof media.play === 'function') {
    const playing = media.play();
    /* Autoplay can still be refused. There is no console to say so in a web
       view, so the element is left showing its own background colour: a
       desktop is still a desktop, rather than a rectangle of nothing that no
       setting can explain. It must not be hidden — a film's page and desktop
       are transparent so the negative-z element can show through, and hiding
       it would leave nothing there. The source is compared first because a
       second wallpaper can arrive while this play is pending, and its refusal
       must not disturb the one that replaced it. */
    if (playing && typeof playing.catch === 'function') {
      playing.catch(() => {
        if (media.getAttribute('src') === url) media.hidden = false;
      });
    }
  }
}

/* Copy the page-level wallpaper state onto one output's own desktop. The
 * root classes are what an older shell and an output that has not been built
 * yet read; the desktop classes are what lets the wallpaper rules match an
 * output's own element without walking up to `html`, which matters while a
 * desktop is being built in a detached subtree. */
function syncOutputWallpaper(output) {
  const el = output?.el;
  if (!el) return;
  const root = document.documentElement;
  /* An output running a wallpaper extension draws its own background, so the
     ordinary picture/film classes are suppressed on it alone — its neighbours
     without an extension still show the picture. */
  const hasExt = activeWallpaperExtensions.has(output.name);
  el.classList.toggle('wallpaper',
    !hasExt && root.classList.contains('wallpaper'));
  el.classList.toggle('wallpaper-video',
    !hasExt && root.classList.contains('wallpaper-video'));
  for (const mode of WALLPAPER_MODES) {
    el.classList.toggle(`wallpaper-${mode}`,
      !hasExt && root.classList.contains(`wallpaper-${mode}`));
  }
}

/* Apply one film URL to every output without an active wallpaper extension, or
 * unload every element when it is null or suppressed by an extension. The
 * still-picture half of the config is CSS and needs no equivalent: each
 * `.desktop` carries the background rules itself. */
function applyWallpaperMedia(url) {
  const seen = new Set();
  for (const output of outputs.values()) {
    if (!output.wallpaperEl || seen.has(output.wallpaperEl)) continue;
    seen.add(output.wallpaperEl);
    applyWallpaperMediaTo(
      output.wallpaperEl,
      activeWallpaperExtensions.has(output.name) ? null : url,
    );
  }
  const page = document.getElementById('wallpaper-media');
  if (page && !seen.has(page)) {
    const suppressed = outputs.size > 0 && activeWallpaperExtensions.size > 0;
    applyWallpaperMediaTo(page, suppressed ? null : url);
  }
}

/* Which wallpaper extension is drawing each output's background, keyed by
 * output name. The extension renders in the page on that output's own
 * `.desktop`, so it is renderer-agnostic (Vulkan included) and each monitor can
 * run its own scene — one continuous panorama or two independent ones. Taking
 * one down calls its `clear` before another goes up, so two wallpapers are
 * never both in force on one output, the same bargain the picture/film split
 * strikes. */
const activeWallpaperExtensions = new Map();

/* The last selection the config named, so an output that arrives later is
 * given the same wallpaper: the page-level default plus the per-output
 * overrides. */
let wallpaperSelection = { extension: null, options: null, outputs: new Map() };

/* Apply (or clear) one output's wallpaper extension. `root` is the output's
 * own desktop element, so the extension paints that monitor alone. */
function applyOutputWallpaperExtension(output, name, options) {
  const root = output.el;
  if (!root) return;
  const wanted = typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
  /* What is in force on this output, for the guard below: the extension, the
     descriptor it resolved to, and the options as text. A descriptor identity
     is part of it because an extension script that registers after the config
     was applied has to be mounted then, which is a change of descriptor even
     though the selection is the same. */
  const descriptor = wanted === null ? null : wallpaperRegistry.get(wanted) ?? null;
  let optionsKey = null;
  try {
    optionsKey = JSON.stringify(options ?? {});
  } catch (error) {
    /* Not serialisable is not the same as equal: leave it unkeyed so the
       apply goes ahead rather than skipping a selection nobody can compare. */
    optionsKey = null;
  }
  const applied = output.wallpaperExtension;
  if (applied && applied.name === wanted
      && applied.descriptor === descriptor && applied.optionsKey === optionsKey
      && (!applied.refused || wallpaperOledGuard === 'refuse')
      && optionsKey !== null) {
    /* The same selection is already in force (or was refused under the active
       refuse guard). Re-running clear and apply would restart a scene's drift,
       its video or its shader — or re-mount a refused extension on every
       unchanged config — and every layer-shell change announces the layout,
       whose view.query answer is a config that usually changed nothing. The
       film and the desktop classes are already in the state this call would
       put them in. */
    return;
  }
  output.wallpaperExtension = {
    name: wanted,
    descriptor,
    optionsKey,
    refused: false,
  };
  const prev = activeWallpaperExtensions.get(output.name);
  if (prev !== undefined) {
    const desc = wallpaperRegistry.get(prev);
    try {
      if (desc && typeof desc.clear === 'function') desc.clear({ root });
    } catch (error) {
      console.error(`wallpaper extension: ${error?.message ?? error}`);
    }
    activeWallpaperExtensions.delete(output.name);
  }
  if (wanted !== null) {
    if (!descriptor) {
      /* A name nothing registered draws nothing rather than aborting: the
       * shell's own gradient shows, the same fallback a missing layout strikes. */
      console.error(`wallpaper extension: ${wanted} is not registered`);
    } else {
      try {
        descriptor.apply({ root, options: cloneWallpaperOptions(options) });
        activeWallpaperExtensions.set(output.name, wanted);
        guardWallpaperExtension(output, wanted);
      } catch (error) {
        console.error(`wallpaper extension ${wanted}: ${error?.message ?? error}`);
      }
    }
  }
  /* A film on an output that has an extension is hidden — the extension draws
     the background, so the film behind it is not wanted; clearing the
     extension hands the film back. */
  if (output.wallpaperEl) {
    if (activeWallpaperExtensions.has(output.name)) {
      if (typeof applyWallpaperMediaTo === 'function') {
        applyWallpaperMediaTo(output.wallpaperEl, null);
      } else {
        output.wallpaperEl.hidden = true;
      }
    } else if (typeof applyWallpaperMediaTo === 'function') {
      applyWallpaperMediaTo(output.wallpaperEl, wallpaperVideoSrc);
    }
  }
  syncOutputWallpaper(output);
}

/* The page-level entry point: apply one selection to every output. The config
 * handler uses the per-output refresh below, which honours each output's
 * override; this is the whole-desk shorthand. */
function applyWallpaperExtension(name, options) {
  for (const output of outputs.values()) {
    applyOutputWallpaperExtension(output, name, options);
  }
}

/* Resolve and apply each output's wallpaper extension: its own override if it
 * named one, else the page-level selection. An override whose extension is an
 * empty string is no extension on that output, so the ordinary picture shows
 * there while its neighbours run a scene. */
function refreshWallpaperExtensions(message) {
  const perOutput = new Map();
  for (const ow of message.output_wallpapers ?? []) {
    if (ow && typeof ow.name === 'string') perOutput.set(ow.name, ow);
  }
  wallpaperSelection = {
    extension: message.wallpaper_extension,
    options: message.wallpaper_options,
    outputs: perOutput,
  };
  for (const output of outputs.values()) {
    const ow = perOutput.get(output.name);
    const ext = ow && ow.extension !== undefined ? ow.extension : message.wallpaper_extension;
    const opts = ow && ow.options !== undefined ? ow.options : message.wallpaper_options;
    applyOutputWallpaperExtension(output, ext, opts);
  }
}

/* Give a newly-arrived output the wallpaper the last config selected. */
function applyStoredWallpaperExtension(output) {
  const ow = wallpaperSelection.outputs.get(output.name);
  const ext = ow && ow.extension !== undefined ? ow.extension : wallpaperSelection.extension;
  const opts = ow && ow.options !== undefined ? ow.options : wallpaperSelection.options;
  applyOutputWallpaperExtension(output, ext, opts);
}

/* Take an unplugged output's wallpaper extension down with it. */
function clearOutputWallpaperExtension(output) {
  const prev = activeWallpaperExtensions.get(output.name);
  if (prev === undefined) return;
  const desc = wallpaperRegistry.get(prev);
  try {
    if (desc && typeof desc.clear === 'function') desc.clear({ root: output.el });
  } catch (error) {
    console.error(`wallpaper extension: ${error?.message ?? error}`);
  }
  activeWallpaperExtensions.delete(output.name);
  output.wallpaperExtension = undefined;
}

/* The OLED drive-budget guard: "off", "warn" (default) or "refuse". When a
 * wallpaper extension goes up it is sampled once and measured against the
 * panel-drive budgets (panel.js); "warn" logs a frame that blows them, "refuse"
 * also takes the extension down. Sampling is async and bounded, so it never
 * blocks the apply. */
let wallpaperOledGuard = 'warn';
function applyWallpaperOledGuard(value) {
  wallpaperOledGuard = value === 'off' || value === 'refuse' ? value : 'warn';
}

/* Take an extension down for the OLED guard and record the refusal on the
 * selection so an unchanged config does not remount it. */
function refuseWallpaperExtension(output, name) {
  const refusedState = output.wallpaperExtension;
  applyOutputWallpaperExtension(output, null);
  if (refusedState && refusedState.name === name) {
    output.wallpaperExtension = { ...refusedState, refused: true };
  }
}

/* The decision once a sample is in: warn, or refuse and take the extension
 * down. Split from the sampling so it can be checked on its own. */
function handleWallpaperSample(output, name, m) {
  /* The extension may have been taken down while the sample was in flight. */
  if (activeWallpaperExtensions.get(output.name) !== name) return;
  const violations = oledBudgetViolations(m);
  if (violations.length === 0) return;
  const detail = violations.join('; ');
  if (wallpaperOledGuard === 'refuse') {
    console.error(`wallpaper extension ${name} on ${output.name} exceeds the OLED drive budget (${detail}); taking it down`);
    refuseWallpaperExtension(output, name);
  } else {
    console.error(`wallpaper extension ${name} on ${output.name} exceeds the OLED drive budget (${detail})`);
  }
}

function guardWallpaperExtension(output, name) {
  if (wallpaperOledGuard === 'off') return Promise.resolve();
  if (!activeWallpaperExtensions.has(output.name)) return Promise.resolve();
  if (typeof sampleWallpaper !== 'function') return Promise.resolve();
  return new Promise((resolve) => resolve(sampleWallpaper(output.el)))
    .then((m) => handleWallpaperSample(output, name, m))
    .catch((error) => {
      const message = `wallpaper extension ${name}: could not measure panel drive: ${error?.message ?? error}`;
      /* A rejection is not a pass: under refuse the extension cannot be
         shown within budget, so take it down and record the refusal the same
         way a measured violation does. */
      if (wallpaperOledGuard === 'refuse'
          && activeWallpaperExtensions.get(output.name) === name) {
        console.error(`${message}; taking it down`);
        refuseWallpaperExtension(output, name);
      } else {
        console.error(message);
      }
    });
}

/* The last still/video wallpaper state written to the root. Every `Config`
 * carries the whole wallpaper block, including the Config reply to the
 * view.query that follows every output.layout; keying the root writes means an
 * unchanged selection does not invalidate the page or re-sync every desktop. */
let wallpaperRootSignature = null;

/* The desktop background: a picture the compositor resolved to a URL, a video
 * it resolved the same way, or a CSS value it passed through — `#1a1b26`,
 * `rgb(...)`, a gradient.
 *
 * A video is the one that cannot be a `background-image`: CSS has no `url()`
 * an engine plays. It goes to the media element instead, and the picture
 * properties are left empty so the two ways of drawing a desktop are never
 * both in force.
 *
 * Everything else is classified by which property it lands on, because a
 * colour is not an image: a `background-image` of `#1a1b26` is nothing at all,
 * and the desktop would come up black with the setting apparently ignored.
 * Absent takes the class off and the shipped gradient comes back — that is
 * what an empty `wallpaper` in the config file and `--path ''` over the socket
 * both arrive as. An empty string that arrives here is a re-application that
 * named nothing, and leaves the current wallpaper — picture, colour or film —
 * exactly as it was: the compositor spells removal by omitting the key, so an
 * empty value is never an order to blank the desktop. */
function applyWallpaperConfig(message) {
  const root = document.documentElement;
  /* A terminal behind the page wins over anything in it: the two cannot both
     be seen, since the page is what would cover the terminal, and the terminal
     is the one somebody asked for by running a program. Decided here rather
     than left to the order of two CSS rules, so that there is one place to
     read the answer off. */
  /* A wallpaper extension draws an output's background itself, so the picture
     is suppressed on the outputs that run one (see syncOutputWallpaper) rather
     than cleared page-wide: an output without an extension still shows the
     picture. The extension is applied separately, once its script loads. */
  const rawValue = typeof message.wallpaper === 'string'
    && message.wallpaper.trim() !== ''
    && message.background_terminal !== true
    ? message.wallpaper.trim() : null;
  if (rawValue === null
      && typeof message.wallpaper === 'string' && message.wallpaper.trim() === ''
      && message.background_terminal !== true) {
    /* An empty value re-applied over a live wallpaper leaves it untouched.
       Removal arrives as the key omitted (see `value === null` below); this
       shape is a config that named no wallpaper at all, and blanking the
       picture, colour or film the desk is already showing would make an
       unrelated re-application look like a settings change nobody asked for.
       The fitting classes and per-output sync are part of that wallpaper, so
       they are left with it. */
    return;
  }
  /* Only `file:`/`http:`/`https:` URLs, clean `url()`/gradient calls and plain
     colours are accepted; an unsafe scheme (`javascript:`, `data:`, `ftp:`) or
     a value trying to close `url()` into extra declarations is rejected to the
     shell's own fallback gradient rather than written to a CSS property. */
  const classified = rawValue !== null ? classifyWallpaperValue(rawValue) : null;
  const value = classified !== null ? classified.value : null;
  const video = classified !== null ? classified.video : null;
  const image = classified !== null ? classified.image : null;
  const colour = classified !== null ? classified.colour : null;
  /* The media element follows the same value, and null stops whatever was
     playing: a picture, a colour, no wallpaper and a terminal behind the page
     all mean there is no film on this desktop. The setting is kept before the
     elements are driven because a monitor that arrives later has to be given
     the same source. */
  /* A failed source stays failed: a config re-broadcast names the same film
     again, and it must not be put back into the source an output replug
     would replay. */
  wallpaperVideoSrc = video !== null && wallpaperFailedVideoUrls.has(video)
    ? null : video;
  const signature = JSON.stringify([value, video, image, colour,
    message.wallpaper_mode ?? null, message.background_terminal === true]);
  if (signature === wallpaperRootSignature) {
    /* The root classes and custom properties this call would put up are
       already in force, and every output was synced when they last moved. */
    return;
  }
  wallpaperRootSignature = signature;
  applyWallpaperMedia(video);
  const style = root.style;
  let rootClassesChanged = false;
  const setRootClass = (name, on) => {
    if (root.classList.contains(name) === on) return;
    root.classList.toggle(name, on);
    rootClassesChanged = true;
  };
  setRootClass('wallpaper', value !== null);
  /* A film is the one wallpaper the page does not paint itself: its `.desktop`
     and the page behind it are made transparent so the negative-z element
     under the output's own children is visible. */
  setRootClass('wallpaper-video', video !== null);
  if (image !== null) {
    if (style.getPropertyValue('--wallpaper') !== image) {
      style.setProperty('--wallpaper', image);
    }
  } else if (style.getPropertyValue('--wallpaper')) {
    style.removeProperty('--wallpaper');
  }
  if (colour !== null) {
    if (style.getPropertyValue('--wallpaper-color') !== colour) {
      style.setProperty('--wallpaper-color', colour);
    }
  } else if (style.getPropertyValue('--wallpaper-color')) {
    style.removeProperty('--wallpaper-color');
  }
  /* One class per fitting rather than a data attribute, to match the rest of
     the shell's styling, and all four removed first so switching mode does not
     leave the last one on. `fill` is the default and has no class of its own;
     a colour has nothing to fit, so it gets none of them either. A video does:
     the classes land on `object-fit`, which is the media element's way of
     saying what `background-size` says for a picture. */
  const fitted = image !== null || video !== null;
  for (const mode of WALLPAPER_MODES) {
    setRootClass(`wallpaper-${mode}`,
      fitted && message.wallpaper_mode === mode);
  }
  /* The root class is enough for a desktop that is still under `html`; copying
     it onto each output's own element is what lets the same rules match when
     the element is handled on its own. Only needed when a class actually
     changed — a fitting stored on an image that did not move is already on
     every output, and a newly added output syncs itself when it is built. */
  if (rootClassesChanged) {
    for (const output of outputs.values()) syncOutputWallpaper(output);
  }
}
