/* SPDX-License-Identifier: MIT
 *
 * The bar clock's format.
 *
 * The clock is written the way the session's locale writes one, and the hour
 * is that locale's unless the config asks for twelve or twenty-four hours.
 * Every string comes from `Intl.DateTimeFormat`; nothing here hardcodes a
 * language or assembles a date by hand.
 *
 * `Intl` data is the one thing this file cannot assume is present: the shell
 * is drawn by whichever engine the backend names, and a build with a trimmed
 * ICU has weekday names for English and nothing else. Every call into it goes
 * through clockFormat(), which answers null rather than throwing, and the
 * fallback keeps the clock readable. A clock on a bar must never be blank.
 *
 * One of the ordered scripts that make up the shell; see index.html for the
 * load order and shell.md for what the whole is meant to do.
 */

/* English names for an engine whose `Intl` cannot supply them. These are the
 * last resort, and lock.js uses the long forms for its own fallback date. */
const CLOCK_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const CLOCK_DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday',
  'Thursday', 'Friday', 'Saturday'];
const CLOCK_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const CLOCK_MONTHS_LONG = ['January', 'February', 'March', 'April', 'May',
  'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/* Built formatters, keyed by locale and options.
 *
 * `Intl.DateTimeFormat` is not cheap to construct, and clockText() runs for as
 * long as the session is up. Building each option shape once and keeping it is
 * the difference between a clock and a clock that costs measurable CPU to
 * stand still. Cleared when the config changes so a locale nobody is using
 * any more does not sit here for the rest of the session. */
const clockFormatters = new Map();

/* The config file's `clock` block, as the compositor sent it.
 *
 * Absent — or a build too old to send one — is every field null, which is the
 * shipped behaviour: the engine's own locale, and the hour that locale writes.
 *
 * A locale is checked here rather than trusted, because a malformed language
 * tag makes `Intl.DateTimeFormat` throw a RangeError — from the clock's own
 * tick, for the rest of the session, taking the clock with it. */
function applyClock(clock) {
  const next = { locale: null, hour12: null };
  if (clock && typeof clock === 'object') {
    const locale = typeof clock.locale === 'string' ? clock.locale.trim() : '';
    if (locale !== '') next.locale = supportedClockLocale(locale);
    if (typeof clock.hour12 === 'boolean') next.hour12 = clock.hour12;
  }
  clockConfig = next;
  clockFormatters.clear();
  /* The cached text was formatted for the old format; it is not a right answer
     for the new one even if the minute has not turned over. */
  clockInvalidateTextCache();
  /* The bar first, because a config arriving mid-session is a reload and the
     clock on screen is the old one until something redraws it. */
  renderClocks();
  if (typeof renderLockClocks === 'function') renderLockClocks();
  armClockTick();
}

/* The tag if the engine can make a formatter with it, null if it cannot.
 *
 * Constructing one is the only honest test. `supportedLocalesOf` answers a
 * different question — whether there is *data* for the tag — and its empty
 * answer is fine here: an engine with no Swedish falls back to its own locale
 * and draws something, which is better than refusing a well-formed tag. What
 * must not get through is the tag that throws. */
function supportedClockLocale(tag) {
  try {
    new Intl.DateTimeFormat(tag);
    return tag;
  } catch (e) {
    console.warn(`clock.locale ${JSON.stringify(tag)} is not a language tag`
      + ' this engine can parse; using the session locale');
    return null;
  }
}

/* A formatter for these options, or null if the engine cannot make one. */
function clockFormatter(options) {
  const key = `${clockConfig.locale ?? ''} ${JSON.stringify(options)}`;
  if (clockFormatters.has(key)) return clockFormatters.get(key);
  let formatter = null;
  try {
    formatter = new Intl.DateTimeFormat(clockConfig.locale ?? undefined, options);
  } catch (e) {
    formatter = null;
  }
  clockFormatters.set(key, formatter);
  return formatter;
}

/* What the locale writes for this date under these options, or null. */
function clockFormat(now, options) {
  const formatter = clockFormatter(options);
  if (!formatter) return null;
  try {
    const text = formatter.format(now);
    return typeof text === 'string' && text !== '' ? text : null;
  } catch (e) {
    return null;
  }
}

/* The twelve-or-twenty-four-hour choice, as options to hand `Intl`.
 *
 * `hourCycle: 'h23'` rather than `hour12: false` for the twenty-four-hour
 * case, because `hour12: false` is specified to fall back to `h24` for a
 * locale whose default cycle is `h12`, and `h24` writes midnight as 24:07.
 * Naming the cycle is the version that cannot say 24:07.
 *
 * Absent is neither, which leaves the locale to say. */
function clockHourOptions() {
  if (clockConfig.hour12 === true) return { hour12: true };
  if (clockConfig.hour12 === false) return { hourCycle: 'h23' };
  return {};
}

/* What the bar module says: the glyph, then the date and time in one `Intl`
 * call. One call is what gets the order right — "Fri, Aug 22, 2:15 PM",
 * "Fr., 22. Aug., 14:15", "8月22日(金) 14:15" — where joining two formatted
 * halves by hand would hardcode an order. */
function clockText(now = new Date()) {
  const text = clockFormat(now, {
    weekday: 'short',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    ...clockHourOptions(),
  });
  return `󰥔 ${text ?? clockFallbackText(now)}`;
}

/* The last formatted clock text and the boundary bucket it was made for.
 * A minute clock would otherwise run Intl once per status sample for a string
 * that changes once a minute. applyClock clears it when the config changes. */
const clockTextCache = { bucket: -1, text: '' };

/* The clock's text for `now`, formatted at most once per displayed minute. */
function clockTextCached(now = new Date()) {
  const bucket = Math.floor(now.getTime() / 60000);
  if (clockTextCache.bucket !== bucket) {
    clockTextCache.bucket = bucket;
    clockTextCache.text = clockText(now);
  }
  return clockTextCache.text;
}

/* On a config change the format may have changed, and the cached string is
 * no longer an answer for it even if the current minute has not turned. */
function clockInvalidateTextCache() {
  clockTextCache.bucket = -1;
}

/* The clock for an engine that could not format one: English, with the hour
 * drawn the way the config asked for it. Nobody should see this. */
function clockFallbackText(now) {
  const date = `${CLOCK_DAYS[now.getDay()]}, ${CLOCK_MONTHS[now.getMonth()]}`
    + ` ${clockPad(now.getDate())}`;
  if (clockConfig.hour12 === true) {
    return `${date}, ${clockHour12(now)}:${clockPad(now.getMinutes())}`
      + ` ${now.getHours() < 12 ? 'AM' : 'PM'}`;
  }
  return `${date}, ${clockPad(now.getHours())}:${clockPad(now.getMinutes())}`;
}

function clockPad(n, width = 2, fill = '0') {
  return String(n).padStart(width, fill);
}

/* Midnight is 12, not 0, and noon is 12 as well. */
function clockHour12(now) {
  return now.getHours() % 12 === 0 ? 12 : now.getHours() % 12;
}
