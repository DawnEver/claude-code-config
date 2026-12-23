// scripts/usage/quota/cli.mjs -- `node scripts/usage/quota/cli.mjs`: every harness's quota and every configured API
// balance, as one record per account (docs/dashboard.md "Accounts", "Quota").
//
// - `read [--json]`: the records now. A quota record {key, source, kind: 'quota', account, pool, dirs, at,
//   windows: [{k, used, resetsAt, windowMs, cells, forecast}], problems}; a balance record {key, source, provider,
//   label, kind: 'balance', balances: [{currency, amount}]}; a read that failed is kind 'error' with
//   error: {cause, door}. Claude records are per config dir (`--claude-dir LABEL=PATH`), Codex and agy ones per
//   recorded login, balances per `--balance provider[:label[:key username]]` -- read by ai-lab, which owns the
//   providers and their keys (`python -m ai_lab.usage read --balance`, under own-python.mjs).
// - `record <claude|codex|agy> [--dir PATH]`: record one payload read from stdin -- a Claude statusLine (its
//   `rate_limits`; `--dir`: its config dir), a Codex {account, rateLimits} (`--dir`: its home), an agy statusLine
//   or `/quota` output. `--dry-run` only parses; `--json` prints the windows read.
// - `probe agy`: run agy's zero-token `/quota` probe and record it; its failure is shown on the agy records.
//
// Token use per turn is not here: no quota source reports it (the harness transcripts do, scripts/usage/scan.mjs).

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnSync } from '../../shared/child-process.mjs';
import { fileURLToPath } from 'url';
import { isMain } from '../../shared/is-main.mjs';
import { ownPython } from '../../shared/own-python.mjs';
import { AGY_DIR, agyEmail, claudeAccount, locateAgent, probeAgy } from './harnesses.mjs';
import { agyPools, claudeWindows, codexWindows, windowsNow } from './quota.mjs';
import { isObj } from './series.mjs';
import { accountKey, defaultStore, identities, observe, seriesOf } from './store.mjs';

/** This tool's script: `node <CLI> <verb> ...`. */
export const CLI = fileURLToPath(import.meta.url);
/** A reading older than this is a floor on use and is never projected from. */
const STALE_MS = 15 * 60_000;
const PROBE_FILE = 'agy-probe.json';
const SOURCES = ['claude', 'codex', 'agy'];

function quotaRecord(key, source, account, series, { now, staleMs, pool = null, dirs = [] }) {
  const [at, windows] = windowsNow(series, { now, staleMs });
  return { key, source, kind: 'quota', account, pool, dirs: [...dirs], at, windows, problems: [] };
}

function probeProblem(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, PROBE_FILE), 'utf8')).error ?? null; } catch { return null; }
}

/** A `--balance` spec `provider[:label[:key username]]` as {provider, label, keyUsername}. */
export function parseBalance(spec) {
  const [provider, label = '', ...rest] = spec.split(':');
  if (!provider) throw new Error(`balance entry '${spec}' names no provider; the form is provider[:label[:key username]]`);
  return { provider, label: label || null, keyUsername: rest.join(':') || null, spec };
}

/** A path as the reference spells it (Python's Path): normalized, no trailing separator. */
export function pathText(p) {
  const n = path.normalize(String(p));
  return n.length > 1 && n.endsWith(path.sep) && !/^[A-Za-z]:[\\/]$/.test(n) ? n.slice(0, -1) : n;
}

/**
 * Each balance entry's record, read by ai-lab (`python -m ai_lab.usage read --json --balance ...` against an empty
 * store, so only the balances come back). When ai-lab cannot answer, each entry is an error record naming why.
 */
export function readBalances(entries, { now, python = ownPython(), run = spawnSync, emptyStore }) {
  if (!entries.length) return [];
  const args = ['-m', 'ai_lab.usage', '--store', emptyStore, 'read', '--json', '--agy-dir', emptyStore,
    ...entries.flatMap((e) => ['--balance', e.spec])];
  const r = run(python, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  try {
    const recs = JSON.parse(r.stdout).records;
    if (Array.isArray(recs)) return recs;
  } catch { /* named below */ }
  const why = r.error?.message ?? String(r.stderr || r.stdout || '').trim().split(/\r?\n/).at(-1) ?? '';
  return entries.map((e) => ({ key: `api:${e.provider}:${e.label || 'default'}`, source: e.provider, provider: e.provider, label: e.label, at: now,
    kind: 'error', error: { cause: `ai-lab's balance read did not answer: ${why}`.slice(0, 200), door: `run \`${python} ${args.join(' ')}\` by hand to see why` } }));
}

function agyRecords(root, held, { now, staleMs, agyDir }) {
  const pools = held.filter((i) => i.source === 'agy');
  const lastAt = (i) => seriesOf(root, i.key).at(-1)?.at ?? 0;
  const newest = [...pools].sort((a, b) => lastAt(b) - lastAt(a));
  const email = agyEmail(agyDir) ?? newest.find((i) => i.account?.email)?.account.email ?? null;
  if (email === null) return [];
  const problem = probeProblem(root);
  const mine = pools.filter((i) => String(i.account?.email ?? '').toLowerCase() === email.toLowerCase());
  let out = mine.map((i) => quotaRecord(i.key, 'agy', i.account, seriesOf(root, i.key), { now, staleMs, pool: i.pool ?? null }))
    .filter((q) => q.at !== null);
  out.sort((a, b) => b.at - a.at || ((a.pool ?? '') < (b.pool ?? '') ? -1 : (a.pool ?? '') > (b.pool ?? '') ? 1 : 0));
  if (!out.length) out = [quotaRecord(accountKey('agy', { email }, { fallback: '' }), 'agy', { email }, [], { now, staleMs })];
  for (const q of out) q.problems = problem ? [problem] : [];
  return out;
}

/** Every record now: each Claude dir, each current Codex login, the agy login's pools, each balance. */
export function readRecords(root, { now, machine = 'host', claudeDirs = [], agyDir = AGY_DIR, balances = [], staleMs = STALE_MS,
  home, readBalance = (entries) => readBalances(entries, { now, emptyStore: path.join(root, 'no-store') }) } = {}) {
  const out = [];
  for (const [label, dir] of claudeDirs) {
    const account = claudeAccount(dir, home);
    const key = accountKey('claude', account, { fallback: `${machine}/${label}` });
    out.push({ ...quotaRecord(key, 'claude', account, seriesOf(root, key), { now, staleMs, dirs: [pathText(dir)] }), label });
  }
  const held = identities(root);
  for (const i of held.filter((x) => x.source === 'codex')) {
    const q = quotaRecord(i.key, 'codex', i.account ?? null, seriesOf(root, i.key), { now, staleMs, dirs: i.dirs ?? [] });
    if (q.at !== null) out.push(q);
  }
  out.push(...agyRecords(root, held, { now, staleMs, agyDir }));
  out.push(...readBalance(balances));
  return out;
}

/** Record one `source` payload; the windows read, by pool for agy. */
export function recordPayload(source, payload, root, { now, dir = null, agyDir = AGY_DIR, dryRun = false, home } = {}) {
  const p = isObj(payload) ? payload : {};
  if (source === 'agy') {
    const pools = agyPools(p, now);
    const email = String(p.email ?? '').includes('@') ? p.email : agyEmail(agyDir);
    if (!dryRun && email) {
      for (const [pool, windows] of Object.entries(pools)) {
        const key = accountKey('agy', { email }, { fallback: '', pool });
        observe(root, { key, source: 'agy', account: { email: email.trim() }, pool, dirs: [] }, windows, now);
      }
    }
    return pools;
  }
  let windows, account, key;
  if (source === 'claude') {
    windows = claudeWindows(p.rate_limits);
    account = dir ? claudeAccount(dir, home) : null;
    key = account ? accountKey('claude', account, { fallback: '' }) : null;
  } else {
    windows = codexWindows(p.rateLimits);
    account = p.account || null;
    const h = crypto.createHash('sha256').update(dir === null ? 'None' : pathText(dir), 'utf8').digest('hex').slice(0, 8);
    key = accountKey('codex', account, { fallback: `home-${h}` });
  }
  if (!dryRun && key && Object.keys(windows).length) {
    observe(root, { key, source, account, pool: null, dirs: dir ? [pathText(dir)] : [] }, windows, now);
  }
  return windows;
}

/** Run agy's probe and record it; its failure is kept for the agy records' problems. */
export function probe(root, { now, agyDir = AGY_DIR, locate = locateAgent, probeFn = probeAgy } = {}) {
  const where = locate('agy');
  let result = where.path ? probeFn(where.path)
    : { error: { cause: `${where.error}; so its quota goes stale`, door: 'install agy, or put its bin dir on PATH' } };
  if (!('error' in result)) result = recordPayload('agy', result, root, { now, agyDir });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, PROBE_FILE), JSON.stringify({ at: now, error: result.error ?? null }), 'utf8');
  return result;
}

/** A value as the reference's human line shows it (Python's repr). */
function repr(v) {
  if (v === null || v === undefined) return 'None';
  if (typeof v === 'string') return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  if (typeof v === 'number') return Number.isInteger(v) ? `${v}.0` : String(v);
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (Array.isArray(v)) return `[${v.map(repr).join(', ')}]`;
  return `{${Object.entries(v).map(([k, x]) => `${repr(k)}: ${repr(x)}`).join(', ')}}`;
}

const USAGE = `usage: node scripts/usage/quota/cli.mjs [--store DIR] {read,record,probe} ...
  read [--json] [--machine M] [--claude-dir LABEL=PATH]... [--agy-dir DIR] [--balance PROVIDER[:LABEL[:USER]]]... [--stale-ms MS]
  record {claude,codex,agy} [--dir PATH] [--agy-dir DIR] [--dry-run] [--json]
  probe agy [--agy-dir DIR]`;

class UsageError extends Error {}

/** argv after the script as {store, verb, source, opts}; a UsageError names what is wrong. */
export function parseArgs(argv) {
  const a = [...argv];
  const opts = { claudeDirs: [], balances: [] };
  let store = null, verb = null, source = null;
  const value = (flag) => {
    if (!a.length) throw new UsageError(`${flag} needs a value`);
    return a.shift();
  };
  while (a.length) {
    const t = a.shift();
    if (t === '--store' && !verb) store = value(t);
    else if (!verb && ['read', 'record', 'probe'].includes(t)) verb = t;
    else if (verb && verb !== 'read' && !source && !t.startsWith('-')) source = t;
    else if (t === '--json' && verb !== 'probe') opts.json = true;
    else if (t === '--machine' && verb === 'read') opts.machine = value(t);
    else if (t === '--claude-dir' && verb === 'read') {
      const spec = value(t), i = spec.indexOf('=');
      if (i <= 0 || i === spec.length - 1) throw new UsageError(`'${spec}': the form is LABEL=PATH`);
      opts.claudeDirs.push([spec.slice(0, i), spec.slice(i + 1)]);
    } else if (t === '--balance' && verb === 'read') {
      try { opts.balances.push(parseBalance(value(t))); } catch (e) { throw new UsageError(e.message); }
    } else if (t === '--stale-ms' && verb === 'read') {
      opts.staleMs = Number(value(t));
      if (!Number.isFinite(opts.staleMs)) throw new UsageError('--stale-ms needs a number');
    } else if (t === '--agy-dir' && verb) opts.agyDir = value(t);
    else if (t === '--dir' && verb === 'record') opts.dir = value(t);
    else if (t === '--dry-run' && verb === 'record') opts.dryRun = true;
    else throw new UsageError(`unrecognized argument: ${t}`);
  }
  if (!verb) throw new UsageError('a verb is required: read, record or probe');
  if (verb === 'record' && !SOURCES.includes(source)) throw new UsageError(`record needs a source: ${SOURCES.join(', ')}`);
  if (verb === 'probe' && source !== 'agy') throw new UsageError('probe needs a source: agy');
  return { store, verb, source, opts };
}

/** Run one verb; see the header. Returns the exit code. */
export function main(argv, { stdin = () => fs.readFileSync(0, 'utf8'), out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s), now = Date.now() } = {}) {
  let parsed;
  try { parsed = parseArgs(argv); } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(`${USAGE}\nerror: ${e.message}\n`);
    return 2;
  }
  const { verb, source, opts } = parsed;
  const root = parsed.store ?? defaultStore();
  const agyDir = opts.agyDir ?? AGY_DIR;
  if (verb === 'read') {
    const records = readRecords(root, { now, machine: opts.machine ?? 'host', claudeDirs: opts.claudeDirs, agyDir, balances: opts.balances, staleMs: opts.staleMs ?? STALE_MS });
    if (opts.json) out(`${JSON.stringify({ at: now, records })}\n`);
    else {
      for (const rec of records) {
        const shown = rec.error ?? rec.balances ?? rec.windows.map((w) => `${w.k} ${w.used.toFixed(0)}%`);
        out(`${rec.key.padEnd(48)} ${rec.kind.padEnd(8)} ${repr(shown)}\n`);
      }
    }
    return 0;
  }
  if (verb === 'record') {
    let payload = null;
    try { payload = JSON.parse(stdin() || 'null'); } catch { payload = null; }
    const got = recordPayload(source, payload, root, { now, dir: opts.dir ?? null, agyDir, dryRun: Boolean(opts.dryRun) });
    if (opts.json) out(`${JSON.stringify(got)}\n`);
    return 0;
  }
  const result = probe(root, { now, agyDir });
  out(`${JSON.stringify(result)}\n`);
  return 'error' in result ? 1 : 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
