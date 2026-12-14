// scripts/bridge/landing.mjs — the family repos' landing health for the dashboard's Landing panel
// (docs/dashboard.md "Landing"). The dashboard knows no forge queue: a host that declares it runs ONE
// read door (a command printing the landing report, dev-lab's forge LAND state) on a short cadence and
// the dashboard push carries the last report; the two alerts it warrants ride the push's outbox.
//
// Off by default. Declared in the machine-LOCAL settings only (`bridge.landing.command`): it runs a
// command, so the synced file, the dashboard and another host can never make a machine run one.
//
// The report (schema 1): {schema, repos: [{name, open, oldest_s, blocker, red_since, rules: [text]}]}
// — name: the repo (`owner/name`); open: its open PRs; oldest_s: the oldest one's age in seconds (null
// with none); blocker: the first thing stopping a land, one line (null when nothing does); red_since:
// when its landing tip turned red (ISO 8601, null while green); rules: each branch rule that blocks a
// normal merge, one line each (empty when none).

import fs from 'fs';
import { createHash } from 'crypto';
import { execFile } from '../shared/child-process.mjs';
import { LANDING_RED_MS } from '../dashboard/public/shared/vocab.mjs';

export const LANDING_REPORT_SCHEMA = 1;
const M = 60000;
const DEFAULT_MINUTES = 5;
const TIMEOUT_MS = 2 * M;

/** `bridge.landing` of the local layer -> {command, everyMs} | null (off). A malformed block throws its reason. */
export function landingConfig(raw) {
  if (!raw || raw.command === undefined) return null;
  if (!Array.isArray(raw.command) || !raw.command.length || !raw.command.every((a) => typeof a === 'string' && a))
    throw new Error('bridge.landing.command must be an argv array of strings, e.g. ["python", "-m", "dev_lab.dev.land", "status", "--json"]');
  const minutes = raw.everyMinutes ?? DEFAULT_MINUTES;
  if (!(typeof minutes === 'number' && minutes >= 1 && minutes <= 1440)) throw new Error('bridge.landing.everyMinutes must be 1..1440');
  return { command: raw.command, everyMs: minutes * M };
}

/** A report -> its repos, or throws when the door speaks another schema. Bounds are the gateway's (parseHostPush). */
export function landingRepos(report) {
  if (report?.schema !== LANDING_REPORT_SCHEMA) throw new Error(`landing report schema ${report?.schema} is not ${LANDING_REPORT_SCHEMA}: update this reader with the door`);
  return Array.isArray(report.repos) ? report.repos.filter((r) => typeof r?.name === 'string' && r.name) : [];
}

/**
 * The conditions a report's repos stand in on `now`, keyed for once-per-condition: a landing tip red
 * for more than LANDING_RED_MS, and each merge-blocking rule. -> [{key, alert}]
 */
export function landingConditions(repos, now) {
  const out = [];
  for (const r of repos) {
    const since = Date.parse(r.red_since);
    if (Number.isFinite(since) && now - since > LANDING_RED_MS) out.push({ key: `red|${r.name}|${since}`, alert: { kind: 'landing-red', repo: r.name, since: new Date(since).toISOString(), blocker: r.blocker ?? null } });
    for (const rule of Array.isArray(r.rules) ? r.rules : []) {
      if (typeof rule === 'string' && rule) out.push({ key: `rule|${r.name}|${rule}`, alert: { kind: 'landing-rule', repo: r.name, rule } });
    }
  }
  return out;
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

function runCommand([cmd, ...args]) {
  return new Promise((resolve, reject) => execFile(cmd, args, { timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 4 << 20 },
    (e, out, err) => (e ? reject(new Error(String(err || e.message).trim().split('\n').at(-1).slice(0, 200))) : resolve(out))));
}

/**
 * Runs the door every `everyMs`, in the background; `view()` is the last report for the push. Which
 * conditions were alerted lives in `stateFile`, so a daemon hand-over never alerts a standing one again;
 * a condition gone from a report is forgotten (recovery clears it), so its return alerts anew.
 */
export class LandingReader {
  constructor({ command, everyMs, stateFile, raise = () => {}, log = () => {}, run = runCommand, now = Date.now }) {
    Object.assign(this, { command, everyMs, stateFile, raise, log, run, now });
    this.state = { alerted: {}, ...readJson(stateFile) };
    this.last = null;
    this.running = false;
  }

  start() {
    this.tick();
    this.timer = setInterval(() => this.tick(), this.everyMs);
    this.timer.unref?.();
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    const at = this.now();
    try {
      const repos = landingRepos(JSON.parse(await this.run(this.command)));
      this.last = { at, repos };
      this.#alerts(repos, at);
    } catch (e) {
      this.log(`landing: read failed (${e.message}); next in ${Math.round(this.everyMs / M)} min`);
    } finally { this.running = false; }
  }

  #alerts(repos, at) {
    const live = landingConditions(repos, at);
    const alerted = Object.fromEntries(live.filter((c) => this.state.alerted[c.key]).map((c) => [c.key, this.state.alerted[c.key]]));
    for (const c of live.filter((x) => !alerted[x.key])) {
      alerted[c.key] = at;
      this.raise({ id: `land-${createHash('sha256').update(`${c.key}|${at}`).digest('hex').slice(0, 12)}`, ...c.alert });
    }
    if (JSON.stringify(alerted) !== JSON.stringify(this.state.alerted)) {
      this.state.alerted = alerted;
      fs.writeFileSync(this.stateFile, JSON.stringify(this.state));
    }
  }

  /** The last report as the push carries it, {at, repos}, or null before the first good read. */
  view() { return this.last; }
}
