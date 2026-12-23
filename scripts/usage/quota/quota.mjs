// scripts/usage/quota/quota.mjs -- quota windows: each source's payload read into {<span>: {used, resetsAt,
// windowMs}}, and a window's view now.
//
// Spans are labeled by their length (`5h`, `7d`); times are epoch ms; `used` is % of the window, 0..100.
// The sources, each a measured contract:
//   - Claude: the statusLine payload's `rate_limits` ({five_hour, seven_day: {used_percentage, resets_at}}).
//   - Codex: the app-server's `account/rateLimits` snapshot ({primary, secondary: {usedPercent, resetsAt,
//     windowDurationMins}}).
//   - Antigravity (agy): `agy -p /quota --output-format json` (`command.data.groups[*].buckets[*]`) or its
//     statusLine `quota` map; one POOL per model family, each with its windows.

import { burn, isNum, isObj } from './series.mjs';

const H = 3_600_000;
const CLAUDE_WINDOWS = { five_hour: 5 * H, seven_day: 168 * H };
/** Too early in a window the average pace is noise; nothing is projected from it. */
const MIN_ELAPSED_FRACTION = 0.1;
const AGY_POOL = /^[a-z0-9][a-z0-9._-]{0,39}$/i;
const AGY_SPANS = { daily: 24 * H, day: 24 * H, weekly: 168 * H, week: 168 * H };
/** agy's internal slug for its "Claude and GPT models" pool, named for what it holds. */
const AGY_POOL_LABELS = { '3p': 'claude-gpt' };
/** A reset time below this is in epoch seconds, else epoch ms. */
const EPOCH_MS_FLOOR = 1e12;
const SPAN = String.raw`(?:(\d{1,3})\s*([hd])|(daily|day|weekly|week))`;

/** Round half to even, as the reference (Python's round) does. */
export function roundEven(x) {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

const pct = (v) => (isNum(v) ? Math.min(100, Math.max(0, v)) : null);

/** A window's label from its length: `5h`, `7d`. */
export const spanLabel = (windowMs) => (windowMs < 24 * H ? `${roundEven(windowMs / H)}h` : `${roundEven(windowMs / (24 * H))}d`);

/** The statusLine `rate_limits` as windows; {} when it holds none. */
export function claudeWindows(rateLimits) {
  const out = {};
  for (const [name, windowMs] of Object.entries(CLAUDE_WINDOWS)) {
    const w = isObj(rateLimits) ? rateLimits[name] : null;
    const used = isObj(w) ? pct(w.used_percentage) : null;
    if (used !== null && isNum(w.resets_at) && w.resets_at > 0) out[spanLabel(windowMs)] = { used, resetsAt: w.resets_at * 1000, windowMs };
  }
  return out;
}

/** Codex `account/rateLimits` ({primary, secondary}) as windows. */
export function codexWindows(limits) {
  const out = {};
  for (const name of ['primary', 'secondary']) {
    const w = isObj(limits) ? limits[name] : null;
    if (!isObj(w)) continue;
    const { windowDurationMins: minutes, resetsAt: reset } = w;
    const used = pct(w.usedPercent);
    if (isNum(minutes) && isNum(reset) && minutes > 0 && used !== null && reset > 0) {
      out[spanLabel(minutes * 60_000)] = { used, resetsAt: reset * 1000, windowMs: minutes * 60_000 };
    }
  }
  return out;
}

const spanMs = (count, unit, word) => (count ? Number(count) * (unit.toLowerCase() === 'h' ? H : 24 * H) : AGY_SPANS[word.toLowerCase()]);

const poolName = (raw) => {
  const r = (raw || 'agy').toLowerCase();
  return AGY_POOL_LABELS[r] ?? r;
};

/**
 * A quota bucket id (and its explicit window, if given) as [pool, windowMs]; null naming no span.
 * `gemini-5h` -> ['gemini', 5h], `3p-weekly` -> ['claude-gpt', 7d].
 */
export function agyTier(name, window = null) {
  const raw = String(name ?? '').trim();
  const w = window ? new RegExp(`^${SPAN}$`, 'i').exec(String(window).trim()) : null;
  if (w) {
    const pool = poolName(raw.replace(new RegExp(`[-_ ]${SPAN}$`, 'i'), ''));
    if (AGY_POOL.test(pool)) return [pool, spanMs(w[1], w[2], w[3])];
  }
  const m = new RegExp(`^(.*?)[-_ ]?${SPAN}$`, 'i').exec(raw);
  if (!m) return null;
  const pool = poolName(m[1]);
  return AGY_POOL.test(pool) ? [pool, spanMs(m[2], m[3], m[4])] : null;
}

function resetMs(bucket, now) {
  const reset = bucket.reset_time;
  if (typeof reset === 'string' && reset.trim()) {
    const t = Date.parse(reset.trim());
    if (!Number.isNaN(t)) return t;
  }
  if (isNum(reset) && reset > 0) return reset < EPOCH_MS_FLOOR ? reset * 1000 : reset;
  const seconds = bucket.reset_in_seconds;
  if (isNum(seconds) && seconds >= 0) return now + seconds * 1000;
  return null;
}

/** Antigravity's quota (its `/quota` probe or its statusLine) as {<pool>: {<span>: window}}. */
export function agyPools(payload, now) {
  if (!isObj(payload)) return {};
  const groups = isObj(payload.command) ? (payload.command.data || {}).groups : null;
  let entries;
  if (Array.isArray(groups)) {
    entries = groups.filter(isObj).flatMap((g) => (Array.isArray(g.buckets) ? g.buckets : []).filter(isObj).map((b) => [b.id ?? '', b, b.window]));
  } else {
    const quota = isObj(payload.quota) ? payload.quota : payload;
    entries = Object.entries(quota).filter(([, v]) => isObj(v)).map(([k, v]) => [k, v, v.window]);
  }
  const pools = {};
  for (const [id, bucket, window] of entries) {
    const reset = resetMs(bucket, now);
    const remaining = bucket.remaining_fraction;
    const used = pct(remaining) !== null ? pct((1 - remaining) * 100) : pct(bucket.used_percentage);
    const tier = agyTier(id, window);
    if (reset && used !== null && tier) (pools[tier[0]] ??= {})[spanLabel(tier[1])] = { used, resetsAt: reset, windowMs: tier[1] };
  }
  return pools;
}

/** One window as observed at `at`: `perHour` is the average % per hour since it opened (null too early). */
export function windowView(window, at) {
  const used = pct(window.used), reset = window.resetsAt ?? 0, windowMs = window.windowMs ?? 0;
  if (used === null || !(reset > at) || !(windowMs > 0)) return null;
  const elapsed = windowMs - (reset - at);
  const early = elapsed < windowMs * MIN_ELAPSED_FRACTION;
  return { used, resetsAt: reset, windowMs, perHour: early ? null : (used / elapsed) * H };
}

/**
 * The one forecast of a window: where its use goes at its current speed.
 *
 * Speed is the last observed trend cell's (`recent`, % per hour), else the average since the window opened. Null
 * from a stale reading, too early in the window, or for an exhausted one. `atReset` may exceed 100; `eta` is when it
 * reaches 100 % (null: never); `short` is that before the reset.
 */
export function project(view, { recent, now, fresh }) {
  if (!fresh || view.used >= 100 || view.perHour === null || !(view.resetsAt > now)) return null;
  const rate = recent === null || recent === undefined ? view.perHour : recent;
  const eta = rate > 0 ? now + ((100 - view.used) / rate) * H : null;
  const atReset = view.used + (rate * (view.resetsAt - now)) / H;
  return { atReset, eta, short: eta !== null && eta < view.resetsAt };
}

/** About as fine as a phone shows: 5h -> 10 cells of 30 min, 7d -> 14 of 12 h. */
const cellsOf = (windowMs) => Math.max(1, roundEven(windowMs / (windowMs <= 24 * H ? 30 * 60_000 : 12 * H)));

/**
 * A series' last reading as [at, windows], each window with its trend cells and forecast, shortest first.
 *
 * A passed reset is a new window not yet started: no use, no reset time. A fresh reading is the model's clock
 * (trend and forecast move with a new reading, not with the time); a stale one is observed up to its last sample
 * and only its not-yet-reached cells advance.
 */
export function windowsNow(series, { now, staleMs }) {
  const last = series.at(-1);
  if (!last) return [null, []];
  const at = last.at, fresh = now - last.at <= staleMs;
  const views = Object.entries(last.windows).map(([k, w]) => [k, windowView(w, at)]).filter(([, v]) => v);
  views.sort((a, b) => a[1].windowMs - b[1].windowMs);
  const out = [];
  for (const [k, v] of views) {
    if (v.resetsAt <= now) {
      out.push({ k, used: 0, resetsAt: null, windowMs: v.windowMs, cells: [], forecast: null });
      continue;
    }
    const b = burn(series, k, { now: fresh ? at : now, cells: cellsOf(v.windowMs), seenUntil: at });
    const p = project(v, { recent: b ? b.now : null, now: at, fresh });
    out.push({ k, used: v.used, resetsAt: v.resetsAt, windowMs: v.windowMs, cells: b ? b.cells : [], forecast: p });
  }
  return [views.length ? at : null, out];
}
