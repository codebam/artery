/* SPDX-License-Identifier: MIT
 *
 * Motion: the animations that cannot be written as CSS, in one place.
 *
 * Most of this desktop's movement is a stylesheet — a window sliding between
 * two layouts is `transition: flex-grow`, and it should stay that way. What is
 * gathered here is the remainder, the cases the cascade genuinely cannot
 * express:
 *
 *   - an element leaving. CSS can animate an entrance because the element is
 *     there to be styled; it cannot animate a notification being dismissed,
 *     because `remove()` takes the element away before any frame of the
 *     animation is drawn.
 *   - a stagger. The bar's modules and the chooser's sources arrive together
 *     and should not; per-child delays in CSS mean per-child rules, written
 *     against a child count the markup is free to change.
 *   - a value that is not a style at all. A window's contents are a Wayland
 *     surface the compositor draws, so its opacity is an IPC message and no
 *     rule here can reach it. See runMotion.
 *
 * The platform's Web Animations API (`el.animate`) drives them, with the
 * durations and curves read from shell.css. There is no vendored tween engine
 * and no plugin. The FLIP in geometry.js stays hand written because it is a
 * measurement pass the compositor has to be told about, not an effect.
 *
 * Two rules hold everywhere in this file, and breaking either is a compositor
 * bug rather than an ugly animation:
 *
 * **Nothing measured may be transformed.** A window frame, a `.viewport` hole,
 * the strip, and any element handed to setOverlay are
 * read back with getBoundingClientRect and sent to the compositor. A transform
 * on one of those — or on any of their ancestors — is not a visual effect, it
 * is a stream of new geometry for every client on the screen, for as long as
 * the animation runs. Where an entrance is wanted on something measured, it
 * fades: opacity moves no rectangle. The same reasoning is written out at
 * `.screencast-dialog` in shell.css.
 *
 * **Nothing repeats forever.** Every frame the shell paints is a composited
 * frame for the whole desktop, so an idling loop — a pulsing dot, a drifting
 * logo — is a permanent cost paid by a machine that is doing nothing. Every
 * tween here is finite and started by something that happened.
 *
 * One of the ordered scripts that make up the shell; see index.html for the
 * load order and shell.md for what the whole is meant to do.
 */

/* Durations and the curve come from shell.css.
 *
 * --anim and --anim-slow are what every transition in the stylesheet is
 * written against, and a tween running beside one of them at a different speed
 * does not read as a second animation — it reads as the compositor lagging. So
 * the numbers are read out of the cascade rather than restated here, and there
 * is one place to change the pace of the desktop.
 *
 * Read once, on first use, and only ever while motion is enabled: the
 * reduced-motion query zeroes both properties, and a value captured under it
 * would outlive the setting. Every caller checks reducedMotion() first, so the
 * cache can only be filled with the real numbers. */
const motionTimings = new Map();

function motionSeconds(property) {
  /* Under reduced motion the cascade reads zero — where the engine can
     answer the query at all — so the zero is answered here rather than
     read, and not cached: the setting can move under a running page, and
     a cached value on either side of it would outlive the move. Checked
     before the cache, or a pace read while motion was allowed would be
     handed back under the setting until the next config message cleared
     it. Every caller checks reducedMotion() first, so this is the belt to
     that braces's suspenders, for the one caller that asks anyway. */
  if (reducedMotion() &&
      (property === '--anim' || property === '--anim-slow')) {
    return 0;
  }
  if (motionTimings.has(property)) return motionTimings.get(property);

  let seconds = 0.18;
  if (typeof getComputedStyle === 'function') {
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue(property).trim();
    const value = parseFloat(raw);
    if (Number.isFinite(value) && value > 0) {
      seconds = raw.endsWith('ms') ? value / 1000 : value;
    }
  }
  motionTimings.set(property, seconds);
  return seconds;
}

/* The easing every tween runs on, read from the cascade the way the durations
   are. It used to be a constant duplicating `--ease` in shell.css; the config
   file's `motion.ease` now lands on that property, so a tween left on the old
   constant would move on a different curve from every CSS transition beside
   it. The Web Animations API takes a `cubic-bezier(...)` string directly —
   the old constant was one. Cached like the durations, and cleared by
   applyMotion. */
let motionEaseValue = null;

/* The motion tree, resolved: every leaf with the pace, curve and spring it
   actually runs on. A leaf names what it wants and inherits the rest — first
   from `windows`, then from the block's own pace and curve, then from the
   stylesheet — which is Hyprland's `animation` block over an inherited tree,
   in this file's shape. Rebuilt by applyMotion; read through motionLeaf. */
let motionLeaves = new Map();

function motionEase() {
  if (motionEaseValue !== null) return motionEaseValue;
  let ease = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
  if (typeof getComputedStyle === 'function') {
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue('--ease').trim();
    if (raw) ease = raw;
  }
  motionEaseValue = ease;
  return ease;
}

/* The config file's `motion` block, landed on the properties the stylesheet
   already animates on. The shell is a page, so its motion has always been CSS
   — this is the key that reaches it, and the reason a desk can tune its pace
   without shipping a stylesheet.

   `enabled: false` is the system's reduced-motion setting said in another
   place: the class zeroes both durations for the CSS transitions, and
   reducedMotion() reads the flag for the tweens. The system setting wins over
   a configured duration either way — an inline `--anim` would otherwise
   override the media query that is there to protect it. */

/* The last motion block applyMotion saw, kept so the system setting moving
   under a running page can be re-applied without a new config message:
   reducedMotion() already answers live for the tweens, but the inline
   properties this function wrote are read by the stylesheet, and a live
   flip left them standing at the configured pace over the media query's
   zero. A game-mode application ({enabled: false} from applyGameMode) is
   recorded like any other; the next real config re-applies over it. */
let lastAppliedMotion = null;

function systemReducedMotion() {
  return typeof matchMedia === 'function' &&
    matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function applyMotion(motion) {
  if (motion === undefined || motion === null) return;
  lastAppliedMotion = motion;
  const root = document.documentElement;
  const systemReduced = systemReducedMotion();
  if (typeof motion.enabled === 'boolean') motionEnabled = motion.enabled;

  if (motion.enabled === false || systemReduced) {
    root.classList.add('motion-off');
    root.style.removeProperty('--anim');
    root.style.removeProperty('--anim-slow');
  } else {
    root.classList.remove('motion-off');
    if (Number.isFinite(motion.duration) && motion.duration >= 0) {
      root.style.setProperty('--anim', motion.duration + 'ms');
    }
    if (Number.isFinite(motion.slow) && motion.slow >= 0) {
      root.style.setProperty('--anim-slow', motion.slow + 'ms');
    }
  }
  /* The read-once caches above have to go, or a reload that changed the pace
     would keep the numbers the first frame read. The ease is cached here too
     so a tween does not read the cascade again, and so the value is the one
     just applied rather than whatever the engine reports a frame later. */
  motionTimings.clear();
  motionEaseValue = null;
  if (typeof motion.ease === 'string' && motion.ease.trim() !== '') {
    const ease = motion.ease.trim();
    root.style.setProperty('--ease', ease);
    motionEaseValue = ease;
  }

  /* The tree itself, resolved once so a tween does not re-derive inheritance
     on every frame. `windows` is the umbrella the other three inherit from;
     the block's own `duration` and `ease` are the floor under that. */
  const treeRoot = {
    duration: finiteNumber(motion.duration),
    ease: nonEmptyString(motion.ease),
    bezier: bezierOf(motion.bezier),
    spring: null,
    style: null,
    enabled: null,
  };
  const umbrella = resolveMotionLeaf('windows', motion.windows, null, treeRoot);
  motionLeaves = new Map([['windows', umbrella]]);
  for (const [name, raw] of [
    ['windows_in', motion.windows_in],
    ['windows_out', motion.windows_out],
    ['windows_move', motion.windows_move],
    ['workspaces', motion.workspaces],
  ]) {
    motionLeaves.set(name, resolveMotionLeaf(name, raw, umbrella, treeRoot));
  }

  /* The move category reaches the stylesheet through its own variables: the
     window's transform transition is the one CSS animation a motion leaf
     owns — see `.window` in shell.css. Everything else that springs or
     styles is driven from JavaScript. */
  /* The leaves that are not about windows: the shell's own furniture and the
     frame around a window. They inherit the block's pace and curve and nothing
     from `windows`. */
  for (const name of ['layers', 'border', 'fade_dim', 'fade_popups']) {
    motionLeaves.set(name, resolveMotionLeaf(name, motion[name], null, treeRoot));
  }

  const move = motionLeaves.get('windows_move');
  const layers = motionLeaves.get('layers');
  const border = motionLeaves.get('border');
  if (motion.enabled === false || systemReduced) {
    for (const name of ['move', 'layers', 'border']) {
      root.style.setProperty(`--anim-${name}`, '0ms');
      root.style.setProperty(`--ease-${name}`, 'linear');
    }
  } else {
    root.style.setProperty('--anim-move', `${leafDurationMs(move, '--anim')}ms`);
    root.style.setProperty('--ease-move', leafCurve(move));
    root.style.setProperty('--anim-layers',
      `${leafDurationMs(layers, '--anim-slow')}ms`);
    root.style.setProperty('--ease-layers', leafCurve(layers));
    root.style.setProperty('--anim-border',
      `${leafDurationMs(border, '--anim')}ms`);
    root.style.setProperty('--ease-border', leafCurve(border));
  }
}

/* The layers leaf's pace in seconds and its curve, for the tweens that
   animate the shell's own furniture — the bar arriving, a notification, the
   screen-share dialog. Read here rather than from the cascade so the leaf and
   the CSS properties beside it are one answer. */
function layerSeconds(fallback = '--anim-slow') {
  return leafDurationMs(motionLeaf('layers'), fallback) / 1000;
}

function layerEase() {
  return leafCurve(motionLeaf('layers'));
}

/* A number the config can prove: anything else is absent, not zero. */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/* A curve written as four numbers, in the spelling CSS wants. */
function bezierOf(value) {
  if (!Array.isArray(value) || value.length !== 4) return null;
  if (!value.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  if (value[0] < 0 || value[0] > 1 || value[2] < 0 || value[2] > 1) return null;
  return `cubic-bezier(${value.map((n) => String(Number(n.toFixed(4)))).join(', ')})`;
}

/* A spring as the physics wants it: mass, stiffness and damping, defaulted the
   way the compositor defaults them. */
function springOf(spring) {
  if (!spring || typeof spring !== 'object') return null;
  const mass = finiteNumber(spring.mass) ?? 1;
  const stiffness = finiteNumber(spring.stiffness) ?? 400;
  const damping = finiteNumber(spring.damping) ?? 40;
  if (!(mass > 0 && stiffness > 0 && damping >= 0)) return null;
  return { mass, stiffness, damping };
}

/* One leaf, resolved. `umbrella` is the `windows` leaf it may inherit from;
   `root` is the block itself. */
function resolveMotionLeaf(name, raw, umbrella, root) {
  const leaf = raw && typeof raw === 'object' ? raw : {};
  const parent = umbrella ?? {};
  /* The style is the leaf's own: the styles a category may name are different
     ones — `popin` is an arrival, not a workspace switch — so inheriting one
     from `windows` would apply a style the category never offered. Pace,
     curve, spring and the switch still inherit. */
  const style = nonEmptyString(leaf.style);
  const duration = finiteNumber(leaf.duration) ?? finiteNumber(parent.duration)
    ?? root.duration;
  const ease = nonEmptyString(leaf.ease) ?? nonEmptyString(parent.ease)
    ?? root.ease;
  const bezier = bezierOf(leaf.bezier) ?? bezierOf(parent.bezier) ?? root.bezier;
  const spring = springOf(leaf.spring) ?? springOf(parent.spring);
  const enabled = typeof leaf.enabled === 'boolean' ? leaf.enabled
    : typeof parent.enabled === 'boolean' ? parent.enabled : null;
  return { name, style, duration, ease, bezier, spring, enabled };
}

/* The leaf named `name`, or null when no tree has been applied. */
function motionLeaf(name) {
  return motionLeaves.get(name) ?? null;
}

/* A leaf's pace in milliseconds, falling back to the stylesheet property it
   replaces so an unconfigured tree keeps the old timing exactly.
   Under reduced motion every leaf collapses to zero, configured duration
   and spring alike: a leaf's own number is read from the config, not the
   cascade, so zeroing --anim alone would leave a configured 200ms leaf —
   and any tween or FLIP driven from it — running at its configured pace
   under a setting whose whole point is that no configured pace may move.
   Callers check reducedMotion() first, so this is the same belt-and-
   suspenders as motionSeconds, for the callers that ask anyway. */
function leafDurationMs(leaf, fallbackProperty = '--anim') {
  if (reducedMotion()) return 0;
  if (leaf && leaf.enabled === false) return 0;
  if (leaf && typeof leaf.duration === 'number' && Number.isFinite(leaf.duration)) {
    return Math.max(0, leaf.duration);
  }
  return Math.max(0, motionSeconds(fallbackProperty) * 1000);
}

/* A leaf's curve as a CSS timing function: its own numbers first, then its
   own string, then the stylesheet's. */
function leafCurve(leaf) {
  return (leaf && (leaf.bezier ?? leaf.ease)) || motionEase();
}

/* The same curve evaluated at `t`, for the hand-driven animations. */
function easeValue(ease, t) {
  if (!(t > 0)) return 0;
  if (t >= 1) return 1;
  const [x1, y1, x2, y2] = parseCurve(ease);
  /* Solve x(u) = t, then read y(u): a cubic-bezier names x as well as y, and
     the timing function is y at the u whose x is the elapsed fraction. */
  let low = 0;
  let high = 1;
  let u = t;
  for (let i = 0; i < 24; i++) {
    u = (low + high) / 2;
    if (bezierAxis(u, x1, x2) < t) low = u;
    else high = u;
  }
  return bezierAxis(u, y1, y2);
}

const CURVE_KEYWORDS = {
  linear: [0, 0, 1, 1],
  ease: [0.25, 0.1, 0.25, 1],
  'ease-in': [0.42, 0, 1, 1],
  'ease-out': [0, 0, 0.58, 1],
  'ease-in-out': [0.42, 0, 0.58, 1],
};

function parseCurve(ease) {
  if (typeof ease !== 'string') return CURVE_KEYWORDS.ease;
  const text = ease.trim();
  if (CURVE_KEYWORDS[text]) return CURVE_KEYWORDS[text];
  const match = /^cubic-bezier\(\s*([^)]+)\)$/.exec(text);
  if (!match) return CURVE_KEYWORDS.ease;
  const numbers = match[1].split(',').map((part) => Number(part.trim()));
  if (numbers.length !== 4 || numbers.some((n) => !Number.isFinite(n))) {
    return CURVE_KEYWORDS.ease;
  }
  return numbers;
}

/* One axis of a cubic bezier with endpoints 0 and 1, at parameter `u`. */
function bezierAxis(u, a, b) {
  const inverse = 1 - u;
  return 3 * inverse * inverse * u * a + 3 * inverse * u * u * b + u * u * u;
}

/* How long a hand-driven animation may run before it is cut off. Generous for
   a slow spring, short enough that a mistake cannot leave a frame loop
   running for a second. */
const MOTION_FRAME_CAP = 240;

/* Run one hand-driven animation, sampling progress from 0 to 1.

   The same loop drives both kinds: a spring is integrated from the clock with
   the reference formula, and a paced animation is the elapsed fraction put
   through its curve. Returns whether anything was started — a reduced-motion
   session and a zero-duration category sample 1 at once and return false. */
function runMotion(leaf, sample, done) {
  if (!motionAllowed() || !leaf || leaf.enabled === false
      || typeof requestAnimationFrame !== 'function') {
    sample(1);
    if (done) done();
    return false;
  }
  const ms = leafDurationMs(leaf);
  if (ms <= 0 && !leaf.spring) {
    sample(1);
    if (done) done();
    return false;
  }
  if (leaf.spring) {
    runSpring(leaf.spring, sample, done);
    return true;
  }
  const duration = ms / 1000;
  const curve = leafCurve(leaf);
  let started = null;
  let frames = 0;
  const step = (now) => {
    if (started === null) started = now;
    const t = Math.min(1, Math.max(0, (now - started) / 1000 / duration));
    sample(easeValue(curve, t));
    if (t < 1 && ++frames < MOTION_FRAME_CAP) requestAnimationFrame(step);
    else {
      if (t < 1) sample(1);
      if (done) done();
    }
  };
  requestAnimationFrame(step);
  return true;
}

/* The reference spring, advanced closed-form over one frame's elapsed time:
   the result does not depend on how the frames happened to fall. */
function runSpring(spring, sample, done) {
  const state = { value: 0, velocity: 0 };
  let last = null;
  let frames = 0;
  const step = (now) => {
    if (last === null) last = now;
    const dt = Math.min(0.064, Math.max(0, (now - last) / 1000));
    last = now;
    springAdvance(state, spring, dt);
    sample(Math.max(0, Math.min(1.05, state.value)));
    const settled = Math.abs(state.value - 1) < 0.001
      && Math.abs(state.velocity) < 0.001;
    if (!settled && ++frames < MOTION_FRAME_CAP) requestAnimationFrame(step);
    else {
      sample(1);
      if (done) done();
    }
  };
  requestAnimationFrame(step);
}

function springAdvance(state, spring, dt) {
  if (!(dt > 0)) return state;
  const mass = Math.max(spring.mass, 0.0001);
  const stiffness = Math.max(spring.stiffness, 0.0001);
  const damping = Math.max(spring.damping, 0);
  const displacement = state.value - 1;
  const omega0 = Math.sqrt(stiffness / mass);
  const gamma = damping / (2 * mass);
  let value;
  let velocity;
  if (gamma < omega0) {
    const omegad = Math.sqrt(omega0 * omega0 - gamma * gamma);
    const decay = Math.exp(-gamma * dt);
    const sin = Math.sin(omegad * dt);
    const cos = Math.cos(omegad * dt);
    value = 1 + decay * (displacement * cos
      + ((state.velocity + gamma * displacement) / omegad) * sin);
    velocity = decay * (state.velocity * cos
      - ((gamma * state.velocity + omega0 * omega0 * displacement) / omegad) * sin);
  } else if (Math.abs(gamma - omega0) <= Math.max(omega0, 1) * 0.0001) {
    const decay = Math.exp(-gamma * dt);
    const b = state.velocity + gamma * displacement;
    value = 1 + decay * (displacement + b * dt);
    velocity = decay * (state.velocity - gamma * b * dt);
  } else {
    const root = Math.sqrt(gamma * gamma - omega0 * omega0);
    const r1 = -gamma + root;
    const r2 = -gamma - root;
    const a = (state.velocity - r2 * displacement) / (r1 - r2);
    const b = displacement - a;
    const e1 = Math.exp(r1 * dt);
    const e2 = Math.exp(r2 * dt);
    value = 1 + a * e1 + b * e2;
    velocity = a * r1 * e1 + b * r2 * e2;
  }
  state.value = value;
  state.velocity = velocity;
  return state;
}

/* The single question every helper asks before doing anything. reducedMotion()
   is geometry.js's, checked at the point of use so that changing the setting
   takes effect without a reload — see the note there. */
function motionAllowed() {
  return !reducedMotion();
}

/* ------------------------------------------------------------------------
 * The platform's animation primitive
 * --------------------------------------------------------------------- */

/* Native Web Animations API, instead of a vendored tween engine.
 *
 * Every helper below checks for `el.animate` before using it: a browser has
 * it, while the headless Node DOM harness does not, and there an entrance
 * simply lands at its resting state and an exit calls its completion callback
 * at once rather than throwing on the first notification. */
function motionAnimate(el, keyframes, timing, done) {
  if (!motionAllowed() || !el || typeof el.animate !== 'function') {
    if (done) done();
    return null;
  }
  const duration = Math.max(0, timing.duration ?? 0);
  const delay = Math.max(0, timing.delay ?? 0);
  if (duration === 0 && delay === 0) {
    if (done) done();
    return null;
  }
  const animation = el.animate(keyframes, {
    duration,
    delay,
    easing: timing.easing,
    fill: timing.fill ?? 'none',
  });
  if (timing.onUpdate && typeof requestAnimationFrame === 'function') {
    const tick = () => {
      timing.onUpdate();
      if (animation.playState === 'running') requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  if (done) {
    const settle = () => { done(); };
    if (animation.finished && typeof animation.finished.then === 'function') {
      animation.finished.then(settle, settle);
    } else {
      animation.onfinish = settle;
    }
  }
  return animation;
}

/* Stagger offsets, in milliseconds, for a list of items. `fromEdges` deals the
   delay from both ends toward the centre, the way the bar's modules arrive. */
function staggerDelays(count, amountMs, fromEdges = false) {
  if (count <= 1) return [0];
  const max = fromEdges ? Math.floor((count - 1) / 2) : count - 1;
  return Array.from({ length: count }, (_, index) => {
    const rank = fromEdges ? Math.min(index, count - 1 - index) : index;
    return max > 0 ? (amountMs * rank) / max : 0;
  });
}

/* The system setting moving under a running page, re-applied live.

   reducedMotion() already answers the query at every point of use, so for
   the tweens and the FLIP a flip needs no help. What it cannot reach is
   what applyMotion wrote inline: a configured `--anim` on the document
   element outranks the media query's zero in the cascade, so the CSS
   transitions would keep their configured pace — and the read-once timing
   caches would keep theirs — until the next config message happened to
   arrive. Re-applying the last block puts both back: the class and the
   zeroed category properties while the setting holds, the configured pace
   when it lifts. The layout itself is untouched either way; only durations
   move.

   Registered once, at load, on the query this file already asks. An engine
   without addEventListener simply never re-applies, and reducedMotion() still
   answers at every use. */
if (typeof matchMedia === 'function') {
  const reducedMotionQuery = matchMedia('(prefers-reduced-motion: reduce)');
  const onReducedMotionChange = () => {
    if (lastAppliedMotion !== null) applyMotion(lastAppliedMotion);
  };
  if (typeof reducedMotionQuery.addEventListener === 'function') {
    reducedMotionQuery.addEventListener('change', onReducedMotionChange);
  }
}

/* ------------------------------------------------------------------------
 * The bar
 * --------------------------------------------------------------------- */

/* The bar arriving.
 *
 * Under `auto` this runs every time Mod4 is held, so it is short and it is
 * cheap. The split between what fades and what moves is not a taste: under
 * `auto` the bar's own rect is measured and handed to the compositor as an
 * overlay — see setOverlay in geometry.js — so a bar that slid would be drawn
 * cropped to a rectangle it had already left. The strip fades; its contents,
 * which nothing measures, are what move.
 *
 * The stagger is the reason this is here rather than in the stylesheet. The
 * modules are six spans that come and go with what the compositor has to say
 * about the network, and dealing them out one after another in CSS would mean
 * a nth-child delay per module, written against a count the markup owns. */
function animateBarIn(output) {
  /* A desktop with no bar in it is not an error — a theme may have taken it
     out, and the shell is a page anyone may replace. There is simply nothing
     to reveal. */
  if (!motionAllowed() || !output.barEl) return;

  const slowMs = layerSeconds() * 1000;
  const ease = layerEase();
  motionAnimate(output.barEl, [{ opacity: 0 }, { opacity: 1 }],
    { duration: slowMs, easing: ease });

  const halves = [output.barEl.querySelector('.bar-left'),
    output.barEl.querySelector('.bar-right')].filter(Boolean);
  /* Only what is on screen. `.module:empty` collapses a status the compositor
     has not sent yet, and staggering an invisible span spends a slot in the
     sequence on nothing — the visible modules would arrive with a gap in the
     middle for no reason anyone could see. */
  const items = halves.flatMap((half) => [...half.children]
    .filter((el) => !el.hidden && el.textContent !== ''));
  /* Four pixels, and not more. Under 'auto' the compositor draws the bar
     cropped to the strip's own rect, so the part of a module that is still
     above its resting place is the part that is outside the crop — it is
     drawn at all only because it is a few pixels at the top of a fade. A
     longer throw would be a visibly clipped animation.

     `amount` style staggering: the whole sequence takes six tenths of the
     pace however many modules there are, dealt from the edges inward. */
  const delays = staggerDelays(items.length, slowMs * 0.6, true);
  items.forEach((item, index) => {
    motionAnimate(item,
      [{ opacity: 0, transform: 'translateY(-4px)' },
        { opacity: 1, transform: 'translateY(0)' }],
      { duration: slowMs, delay: delays[index], easing: ease });
  });
}

/* The binding-mode badge appearing.
 *
 * It shows because a key was pressed and the keyboard now means something
 * else, which is the one state change on this bar worth a beat of motion. A
 * back-eased pop overshoots slightly and settles, which reads as a thing
 * arriving rather than a thing that was always there.
 *
 * `display` cannot be transitioned, which is why this was a keyframed entrance
 * before and is a tween now: both restart from nothing when the element stops
 * being hidden. It is called on the edge only — see renderBarModules — so a
 * status sample every two seconds does not re-pop a badge that has been
 * sitting there since the key was pressed. */
function animateModeIn(el) {
  if (!motionAllowed()) return;

  motionAnimate(el,
    [{ opacity: 0, transform: 'scale(0.88)' },
      { opacity: 1, transform: 'scale(1)' }],
    {
      duration: motionSeconds('--anim') * 1000,
      /* A small overshoot. CSS easing has no back.out(), so the curve settles
         just past its resting size rather than bouncing out of the strip the
         badge lives in. */
      easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)',
    });
}

/* ------------------------------------------------------------------------
 * Notifications
 * --------------------------------------------------------------------- */

/* The strip's rectangle is handed to the compositor so it can be drawn in
 * front of the windows underneath it, and it stays until the last child is
 * removed: a notification that is animating away is still a child of its
 * container until removal, so it still counts as being there. See
 * reportNotificationRect. */

/* The properties both tweens move, and the only ones they may.
 *
 * A notification is drawn over a window by the compositor redrawing this strip
 * of the shell on top of it, cropped to the rectangle the page reported. What
 * is *behind* the notification inside that rectangle is not the window — it is
 * the page, which is to say the wallpaper. So anything that leaves part of the
 * reported rectangle uncovered puts the desktop background over the window for
 * as long as it lasts:
 *
 *   * Opacity does it everywhere at once. A notification fading out is a
 *     rectangle of wallpaper fading *in* over whatever it was covering.
 *   * A transform does it at the edges. `scale` shrinks what is painted and
 *     leaves the layout box — which is what the rectangle is measured from —
 *     exactly where it was.
 *
 * Both were how these two animated, and both are why closing a notification
 * showed the background colour behind it. What is left is the box itself:
 * collapsing and growing the height, and the padding and borders with it, so
 * the shrinking rectangle and the shrinking picture are the same shrinking
 * thing. `.notification` is `overflow: hidden` so the text inside is clipped
 * by that box rather than spilling out of it. */
const NOTIFICATION_BOX = [
  'height',
  'marginTop',
  'marginBottom',
  'paddingTop',
  'paddingBottom',
  'borderTopWidth',
  'borderBottomWidth',
];

/* The collapsed state, as keyframe values: every box property at zero. */
function notificationCollapsed() {
  return Object.fromEntries(NOTIFICATION_BOX.map((key) => [key, '0px']));
}

/* The natural box, measured from the cascade the way the overlay rectangle is:
   the values a WAAPI tween has to arrive at are whatever the text and the
   stylesheet made them, never assumed. */
function notificationBoxValues(el) {
  const computed = typeof getComputedStyle === 'function'
    ? getComputedStyle(el) : null;
  const values = {};
  for (const key of NOTIFICATION_BOX) {
    values[key] = computed ? computed[key] : (el.style?.[key] ?? '');
  }
  return values;
}

/* One arriving.
 *
 * It grows into place rather than sliding in from the edge of the screen,
 * which is what a notification usually does and what this cannot: the strip's
 * rect is measured off the container and handed to the compositor, which draws
 * this piece of the shell cropped to exactly that, and a child translated past
 * the container's edge is drawn outside the crop — which is to say not drawn.
 *
 * The box grows from collapsed to its measured size: the box is measured,
 * never assumed. See NOTIFICATION_BOX for why the growth is the box and not a
 * fade. The frame loop keeps the overlay rect in step while the card settles. */
function animateNotificationIn(el) {
  if (!motionAllowed()) return;

  motionAnimate(el, [notificationCollapsed(), notificationBoxValues(el)], {
    duration: layerSeconds() * 1000,
    easing: layerEase(),
    onUpdate: reportNotificationRect,
  });
}

/* One leaving.
 *
 * This is the case CSS cannot do at all. The entrance is a rule on an element
 * that exists; the exit has to happen to an element that is being taken away,
 * and `remove()` lands before any frame of an animation on it is drawn. So the
 * removal is what this function is given, and it runs when the tween ends.
 *
 * The height collapse is the half that matters. Dismissing the top of three
 * notifications leaves the other two to close the gap, and without animating
 * the box away they jump — a fade would take the pixels and leave the space
 * they were in. */
function animateNotificationOut(el, remove) {
  if (!motionAllowed()) {
    remove();
    return;
  }

  const done = () => {
    remove();
  };

  /* One animation, not two. This used to fade and shrink first and collapse
     the box afterwards, and the fade was the bug the user saw: for the length
     of it the compositor went on drawing a strip-sized rectangle of shell over
     the window while the notification inside it dissolved, so what appeared
     underneath was the wallpaper rather than the window that was really
     there. See NOTIFICATION_BOX.

     Measured, not assumed: the natural box is read from the cascade and
     collapsed to zero, and the stack above travels exactly that far. `forwards`
     holds the collapsed box for the instant before removal lands. */
  motionAnimate(el,
    [notificationBoxValues(el), notificationCollapsed()],
    {
      duration: layerSeconds('--anim') * 1000,
      easing: layerEase(),
      fill: 'forwards',
      onUpdate: reportNotificationRect,
    },
    done);
}

/* ------------------------------------------------------------------------
 * The screen-share chooser
 * --------------------------------------------------------------------- */

/* The dialog arriving, and its sources dealt out.
 *
 * Opacity on the dialog and nothing else, for the reason written beside
 * `.screencast-dialog` in shell.css: the rect handed to the compositor is
 * measured off that element, and a dialog that scaled or slid would be drawn
 * against a stale rectangle for the length of the animation.
 *
 * The rows inside it are a different matter. They are laid out within the
 * dialog's padding and nothing measures them, so they may move — and they
 * start below their resting place, which keeps every frame of the movement
 * inside the box the compositor is cropping to. */
function animateScreencastIn(dialog, rows) {
  if (!motionAllowed()) return;

  const slowMs = layerSeconds() * 1000;
  const ease = layerEase();
  motionAnimate(dialog, [{ opacity: 0 }, { opacity: 1 }],
    { duration: slowMs, easing: ease });
  if (rows.length > 0) {
    const delays = staggerDelays(rows.length, slowMs * 0.8);
    const base = slowMs * 0.25;
    rows.forEach((row, index) => {
      motionAnimate(row,
        [{ opacity: 0, transform: 'translateY(8px)' },
          { opacity: 1, transform: 'translateY(0)' }],
        { duration: slowMs, delay: base + delays[index], easing: ease });
    });
  }
}


