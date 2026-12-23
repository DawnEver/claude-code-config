// scripts/bridge/quota.mjs — this machine's accounts for the dashboard (docs/dashboard.md "Accounts", "Quota").
// Every account record -- each harness's quota windows (trend and forecast included) and each API balance -- is
// read by the one quota tool, `node scripts/usage/quota/cli.mjs` (scripts/usage/quota/), in its own child so a read
// (and ai-lab's balance read under it) never blocks the daemon; nothing here reads a provider or writes a series.
// What stays here:
//   - which local Claude config dirs exist (the base dir and each seat dir, scripts/shared/seats.mjs) and which
//     seat each holds, with its problems (expected seats: `seats` of claude_env_settings.json, re-read every read);
//   - feeding the quota tool what only this daemon sees: each Codex home's app-server `account/rateLimits` snapshot
//     (`record codex`), and agy's zero-token `/quota` probe every 10 min (`probe agy`);
//   - the community extra-reset APIs (extra-resets.mjs), and the dashboard account model.
// Rendering, pace and countdowns belong to the reader (scripts/dashboard/public/view.mjs).

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from '../shared/child-process.mjs';
import { readBridgeConfig } from './context.mjs';
import { fetchExtraResets } from './extra-resets.mjs';
import { CLI as QUOTA_CLI } from '../usage/quota/cli.mjs';
import { QUOTA_STALE_MS } from '../dashboard/public/shared/vocab.mjs';
import { baseDir, holds, orgOk, readSeats, sameText, seatDir, seatsFor } from '../shared/seats.mjs';

/**
 * Whether this host records quota at all: only the dashboard reads the series, so a host
 * without a configured dashboard (bridge.dashboard, docs/dashboard.md) records nothing.
 */
export function recordsQuota(paths) {
  try { return readBridgeConfig(paths).dashboard !== null; } catch { return false; }
}

const MIN = 60000;

/** The quota tool's argv after node. */
export const usageArgs = (...args) => [QUOTA_CLI, ...args];

/**
 * How the usage tool is spawned: from the home dir, never the session's checkout (a recorder left there holds the
 * worktree's directory, and any git it reached could leave its index.lock), with optional git locks off.
 */
export const usageSpawnOptions = ({ home = os.homedir(), env = process.env } = {}) =>
  ({ cwd: home, env: { ...env, GIT_OPTIONAL_LOCKS: '0' } });

/**
 * Run `node scripts/usage/quota/cli.mjs <args>` (stdin: `input`), resolving {code, stdout, stderr}; a spawn failure is
 * code null with its cause in stderr, so the caller names it.
 */
export function runUsage(args, { input = null, node = process.execPath, spawnFn = spawn, timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawnFn(node, usageArgs(...args), { ...usageSpawnOptions(), windowsHide: true, timeout: timeoutMs }); } catch (e) { resolve({ code: null, stdout: '', stderr: e.message }); return; }
    const out = [], err = [];
    child.stdout?.on('data', (c) => out.push(c));
    child.stderr?.on('data', (c) => err.push(c));
    child.on('error', (e) => resolve({ code: null, stdout: '', stderr: e.message }));
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    child.stdin?.end(input ?? '');
  });
}

/** Every local Claude config dir as [label, dir]: the base dir (`base`), then each of this machine's seats that has its dir. */
export function claudeDirs(seats, machine, home = os.homedir()) {
  return [['base', baseDir(home)], ...seatsFor(seats, machine).filter((x) => x.alias)
    .map((x) => [x.alias, seatDir(x.alias, home)]).filter(([, d]) => fs.existsSync(d))];
}

/** `read` arguments: every Claude dir by label, each configured balance entry (provider[:label[:key username]]); a
 * reading older than the dashboard's staleness is never projected from. */
export function readArgs({ machine, dirs = [], balances = [] }) {
  return ['read', '--json', '--machine', machine, '--stale-ms', String(QUOTA_STALE_MS), ...dirs.flatMap(([label, dir]) => ['--claude-dir', `${label}=${dir}`]),
    ...balances.flatMap((e) => ['--balance', [e.provider, e.label ?? '', e.keyUsername ?? ''].join(':').replace(/:+$/, '')])];
}

/** A quota-tool or ai-lab wall ({cause, door}) as one line. */
const problemText = (p) => (p ? `${p.cause}; ${p.door}` : null);

// Codex plan ids and Claude seat tiers are wire ids; show the name each is sold under.
// Unlisted ids are title-cased (`edu_plus` -> `Edu Plus`).
const PLAN_NAMES = { self_serve_business_prolite: 'Business Premium', team_labs_premium: 'Team Premium', team_labs_standard: 'Team Standard' };
export const planName = (id) => PLAN_NAMES[id] ?? String(id).split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

const who = (email, org) => [email, org].filter(Boolean).join(' · ') || 'not logged in';

/** What is wrong with `account` sitting in `seat`'s place, or null. */
function seatProblem(account, seat) {
  const expected = who(seat.email, seat.org ?? seat.orgUuid);
  return !account ? `no subscription login, expected ${expected}`
    : seat.email && !sameText(account.email, seat.email) ? `wrong account, expected ${expected}`
    : !orgOk(account, seat) ? `wrong team, expected ${expected}` : null;
}

/**
 * Local config dirs grouped by the seat they hold, in registry order. A seat dir holds its
 * alias's seat. The base dir holds the seat its login matches; on a one-seat machine it is
 * that seat whatever its login (so a wrong login is reported); otherwise it is unassigned.
 * Two dirs on one seat (the base logged into a seat that also has its own dir) merge: the
 * freshest quota wins.
 */
function claudeGroups(dirs, seats, machine) {
  const mine = seatsFor(seats, machine);
  const groups = new Map();
  // A seat dir that never logged in is not a problem when another dir already holds its seat.
  const held = (seat) => dirs.some((o) => holds(o.account, seat));
  for (const d of dirs) {
    const seat = d.alias ? mine.find((x) => x.alias === d.alias) ?? null
      : mine.find((x) => holds(d.account, x)) ?? (mine.length === 1 ? mine[0] : null);
    const problem = d.alias && !seat ? `seat ${d.alias} is not registered for ${machine}`
      : !d.alias && !mine.length && Array.isArray(seats) && seats.length ? `${machine} is not in seats`
      : seat && !(d.alias && !d.account && held(seat)) ? seatProblem(d.account, seat) : null;
    const key = seat ? mine.indexOf(seat) : `dir:${d.alias ?? ''}`;
    const g = groups.get(key) ?? { seat, label: seat?.alias ?? d.alias, key: d.key, account: d.account, quota: null, problems: [], aliases: [] };
    if (d.alias) Object.assign(g, { account: d.account, key: d.key });
    if (d.quota && !(g.quota?.at >= d.quota.at)) g.quota = d.quota;
    if (problem && !g.problems.includes(problem)) g.problems.push(problem);
    g.aliases.push(d.alias);
    groups.set(key, g);
  }
  // Unassigned dirs first, then seats in registry order.
  return [...groups.entries()].sort(([a], [b]) => (typeof a === 'number' ? a : -1) - (typeof b === 'number' ? b : -1)).map(([, g]) => g);
}

/**
 * This machine's accounts as data (scripts/shared/dashboard-schema.mjs) from the quota tool's records: every account
 * with quota data or a seat problem, and every configured balance. `key` (the quota tool's) lets the dashboard merge
 * one account reported by several hosts. Times are epoch ms. `codex`: each Codex home ({home, label, account,
 * resetCredits}): its label (null for the base home) becomes an alias of its account, so a session finds it by
 * its home as a Claude session finds its seat; two homes on one login merge into one account.
 */
export function accountModels({ machine, seats, records = [], codex = [], extra = null, now, home = os.homedir() }) {
  const scheduled = (s) => (s ? { at: s.at ?? null, url: s.url ?? null } : null);
  const of = (source) => records.filter((r) => r.source === source && r.kind === 'quota');
  const claude = of('claude').map((r) => ({ alias: path.resolve(r.dirs?.[0] ?? '') === path.resolve(baseDir(home)) ? null : r.label,
    key: r.key, account: r.account ?? null, quota: r.at ? { at: r.at, windows: r.windows ?? [] } : null }));
  const out = [];
  for (const g of claudeGroups(claude, seats, machine)) {
    if (!g.quota && !g.problems.length) continue;
    out.push({ key: g.key, agent: 'claude', label: g.label ?? null, email: g.account?.email ?? null, aliases: g.aliases,
      detail: [g.account?.org, g.account?.tier && planName(g.account.tier)].filter(Boolean).join(' · ') || null,
      problems: g.problems, at: g.quota?.at ?? null, windows: g.quota?.windows ?? [], resetCredits: null,
      extraReset: scheduled(extra?.Claude?.scheduled) });
  }
  const codexRecords = of('codex');
  const codexByKey = new Map();
  for (const h of codex) {
    const r = codexRecords.find((x) => (x.dirs ?? []).some((d) => path.resolve(d) === path.resolve(h.home)));
    if (!r) continue;
    const held = codexByKey.get(r.key);
    if (held) { held.aliases.push(h.label ?? null); continue; }
    const expiries = (Array.isArray(h.resetCredits?.credits) ? h.resetCredits.credits : [])
      .map((c) => (c?.expiresAt > 0 ? c.expiresAt * 1000 : null)).filter((x) => x === null || x > now);
    const account = h.account ?? r.account;
    const a = { key: r.key, agent: 'codex', label: h.label ?? null, email: account?.email ?? null, aliases: [h.label ?? null],
      detail: account?.plan ? planName(account.plan) : null, problems: [], at: r.at ?? null, windows: r.windows ?? [],
      resetCredits: h.resetCredits?.availableCount > 0 ? { count: h.resetCredits.availableCount, expiries } : null,
      extraReset: scheduled(extra?.Codex?.scheduled) };
    codexByKey.set(r.key, a);
    out.push(a);
  }
  // Antigravity: one entry per quota pool of its login (freshest first), or the login alone before its first sample.
  of('agy').forEach((r, i) => {
    out.push({ key: r.key, agent: 'agy', label: r.pool ?? null, email: r.account?.email ?? null, aliases: i === 0 ? [null] : [],
      detail: null, problems: (r.problems ?? []).map(problemText).filter(Boolean), at: r.at ?? null, windows: r.windows ?? [],
      resetCredits: null, extraReset: null });
  });
  // A configured balance never vanishes: a read that failed is the account with its error.
  for (const r of records.filter((x) => x.provider && (x.kind === 'balance' || x.kind === 'error'))) {
    out.push({ key: r.key, kind: 'balance', provider: r.provider, label: r.label ?? null, at: r.at,
      balances: r.balances ?? [], error: problemText(r.error) });
  }
  return out;
}

/**
 * The account a session of this machine spends: a Claude session by the config dir it runs in
 * (`seat`: its alias, null for the base dir), a Codex session by the Codex home it runs in
 * (`seat`: the home's label, null for the base home: codex-home.mjs), an API-key session (ccds, cods: `provider`)
 * by its platform's configured balance account (`bridge.balances`: its unlabeled entry, else the first) — never
 * the subscription beside it, and whether or not this host can read that balance (a failed read is still its
 * account). `aliases` is local knowledge only: the dashboard schema never forwards it.
 */
export function accountFor(session, accounts) {
  if (session.provider) {
    const mine = accounts.filter((x) => x.kind === 'balance' && x.provider === session.provider);
    return (mine.find((x) => !x.label) ?? mine[0])?.key ?? null;
  }
  const a = accounts.find((x) => x.agent === session.agent && x.aliases?.includes(session.seat ?? null));
  return a?.key ?? null;
}

/**
 * Reads this machine's accounts for the dashboard push. `read()` is synchronous (the push runs every few
 * seconds) and returns the model of the last records; in the background it reads the quota tool's records every
 * `readEveryMs` (with the balances, a network read, every `balanceEveryMs`), records each new Codex home
 * snapshot, runs agy's probe every `agyEveryMs` and the extra-reset APIs every `extraEveryMs`. A failed
 * quota-tool call is logged with its cause and the last records stand.
 * `codex()`: each Codex home's {home, label, quota: {limits, at, resetCredits}, account} (codex-adapter.mjs CodexHomes).
 */
export class AccountReader {
  constructor({ machine, codex = () => [], balances = [], log = () => {}, now = Date.now, usage = runUsage,
    home = os.homedir(), seats = () => readSeats(), dirs = (s) => claudeDirs(s, machine, home), readEveryMs = 30000, balanceEveryMs = 15 * MIN,
    agyEveryMs = 10 * MIN, extraResets = () => fetchExtraResets({ log }), extraEveryMs = 30 * MIN }) {
    Object.assign(this, { machine, codex, balances, log, now, usage, home, seats, dirs, readEveryMs, balanceEveryMs, agyEveryMs, extraResets, extraEveryMs });
    this.records = [];
    this.last = { read: -Infinity, balance: -Infinity, agy: -Infinity, extra: -Infinity };
    this.pending = {};
    this.extra = null;
    this.recorded = new Map();   // Codex home -> the snapshot time last recorded
  }

  /** Run `job` in the background when `name` is due and not already running. */
  #due(name, everyMs, job) {
    const now = this.now();
    if (this.pending[name] || now - this.last[name] < everyMs) return;
    this.last[name] = now;
    this.pending[name] = job().catch((e) => this.log(`usage ${name}: ${e.message}`)).finally(() => { this.pending[name] = null; });
  }

  /** One quota-tool call; its stdout, or an error naming the verb, its exit and its last line. */
  async call(args, input = null) {
    const r = await this.usage(args, { input });
    if (r.code !== 0) throw new Error(`quota ${args.slice(0, 2).join(' ')} exited ${r.code}: ${(r.stderr || r.stdout).trim().split('\n').at(-1)?.slice(0, 200) ?? ''}`);
    return r.stdout;
  }

  read() {
    const seats = this.seats();
    const homes = this.codex();
    for (const { home, quota: cx, account } of homes) {
      if (!cx || this.recorded.get(home) === cx.at) continue;
      this.recorded.set(home, cx.at);
      this.call(['record', 'codex', '--dir', home], JSON.stringify({ account, rateLimits: cx.limits })).catch((e) => this.log(`usage record: ${e.message}`));
    }
    this.#due('extra', this.extraEveryMs, async () => { this.extra = await this.extraResets(); });
    // The probe's failure is recorded by the quota tool and shown on the agy accounts; a nonzero exit is not an error here.
    this.#due('agy', this.agyEveryMs, () => this.usage(['probe', 'agy']));
    this.#due('read', this.readEveryMs, async () => {
      const withBalances = this.balances.length > 0 && this.now() - this.last.balance >= this.balanceEveryMs;
      if (withBalances) this.last.balance = this.now();
      const args = readArgs({ machine: this.machine, dirs: this.dirs(seats), balances: withBalances ? this.balances : [] });
      const { records } = JSON.parse(await this.call(args));
      this.records = [...records, ...(withBalances ? [] : this.records.filter((r) => r.kind !== 'quota'))];
    });
    return accountModels({ machine: this.machine, seats, records: this.records, extra: this.extra, now: this.now(), home: this.home,
      codex: homes.map(({ home, label, quota: cx, account }) => ({ home, label, account, resetCredits: cx?.resetCredits ?? null })) });
  }
}
