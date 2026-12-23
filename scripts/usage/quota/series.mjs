// scripts/usage/quota/series.mjs -- the quota observations of one account, kept while the windows they describe
// are current.
//
// A sample is {from, at, windows: {<span>: {used, resetsAt, windowMs}}} (epoch ms, `used` in %): its values were
// first seen at `from` and last seen at `at`. An unchanged reading only moves `at`, so the file grows with change,
// not with time, and a rise between two samples happened between the last sight of the old value and the first
// sight of the new one. The last sample is the current quota. A sample whose every window has reset is history and
// is dropped on the next write: retention is the windows' own length.

import fs from 'fs';
import path from 'path';

/** An unchanged reading refreshes `at` at most this often: freshness, not a heartbeat log. */
const REFRESH_MS = 60_000;
/** Two readings of one window can disagree on its reset by a little; a new window moves it by hours. */
const SAME_RESET_MS = 15 * 60_000;
const H = 3_600_000;

export const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
export const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const values = (windows) => Object.entries(windows).map(([k, w]) => [k, w?.used, w?.resetsAt]);
const sameValues = (a, b) => a.length === b.length && a.every((x, i) => x.every((v, j) => v === b[i][j]));
const current = (sample, now) => Object.values(sample.windows ?? {}).some((w) => (w?.resetsAt ?? 0) > now);

/** Write `text` to `file` through a sibling temp file and a rename. */
export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Every sample in `file`, oldest first; a missing file is empty and an unreadable line is skipped. */
export function readSeries(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    let sample;
    try { sample = JSON.parse(line); } catch { continue; }
    if (isObj(sample) && isNum(sample.at) && sample.at > 0 && isObj(sample.windows)) out.push(sample);
  }
  return out;
}

/**
 * Record `windows` observed at `now` (epoch ms); whether the file was written. A reading may carry only some
 * windows; one it omits has not reset, so it keeps its last value.
 */
export function recordSample(file, windows, now) {
  if (!windows || !Object.keys(windows).length) return false;
  const series = readSeries(file).filter((s) => s.at <= now && current(s, now));
  const last = series.at(-1) ?? null;
  const kept = Object.fromEntries(Object.entries(last?.windows ?? {}).filter(([k, w]) => !(k in windows) && w.resetsAt > now));
  const merged = { ...kept, ...windows };
  if (last && sameValues(values(last.windows), values(merged))) {
    if (now - last.at < REFRESH_MS) return false;
    last.at = now;
  } else {
    series.push({ from: now, at: now, windows: merged });
  }
  writeAtomic(file, series.map((s) => `${JSON.stringify(s)}\n`).join(''));
  return true;
}

/**
 * Where window `span`'s current quota went, or null when no sample holds the window.
 *
 * `cells`: equal slices from the window's opening to its reset, each the % spent in it relative to an even spend
 * (1 = on pace); null for a slice not yet reached, -1 for a past slice never observed. `now` (returned): % per hour
 * over the last observed cell (null when the series is stale). A rise between two samples is spread evenly over the
 * time it could have happened in; the first sample's use from the window's opening. Observation stops at
 * `seenUntil` (`now` while fresh, else the last sample).
 */
export function burn(series, span, { now, cells, seenUntil = now }) {
  const holding = series.filter((s) => span in s.windows);
  if (!holding.length) return null;
  const { resetsAt: reset, windowMs } = holding.at(-1).windows[span];
  const start = reset - windowMs;
  const segments = [];
  let prevAt = start, prevUsed = 0;
  for (const s of holding) {
    if (Math.abs(s.windows[span].resetsAt - reset) > SAME_RESET_MS) continue;
    const used = s.windows[span].used;
    if (used - prevUsed > 0) segments.push([Math.max(start, prevAt), Math.max(start, prevAt, s.from), used - prevUsed]);
    prevAt = s.at;
    prevUsed = Math.max(used, prevUsed);
  }
  const spent = (a, b) => {
    let total = 0;
    for (const [t0, t1, mass] of segments) {
      if (t1 > t0) total += (mass * Math.max(0, Math.min(b, t1) - Math.max(a, t0))) / (t1 - t0);
      else if (a <= t0 && t0 < b) total += mass;
    }
    return total;
  };
  const cellMs = windowMs / cells, even = 100 / cells;
  const known = Math.min(seenUntil, now);
  const levels = [];
  for (let i = 0; i < cells; i++) {
    const a = start + i * cellMs;
    const seen = Math.min(a + cellMs, known) - a;
    levels.push(a >= now ? null : seen > 0 ? spent(a, a + cellMs) / ((even * seen) / cellMs) : -1);
  }
  const recent = Math.min(cellMs, known - start);
  // A stale series cannot say how fast the quota goes now.
  const rate = recent > 0 && known >= now ? (spent(known - recent, known + 1) * H) / recent : null;
  return { cells: levels, now: rate };
}
