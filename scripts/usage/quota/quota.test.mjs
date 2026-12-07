// scripts/usage/quota: each source's quota read into windows, the series, and the records `read` emits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from '../../shared/temp-dir.mjs';
import { main, parseBalance, probe, readBalances, readRecords, recordPayload } from './cli.mjs';
import { agyEmail, claudeAccount, locateAgent, probeAgy } from './harnesses.mjs';
import { agyPools, agyTier, claudeWindows, codexWindows, project, windowView, windowsNow } from './quota.mjs';
import { burn, readSeries, recordSample } from './series.mjs';
import { defaultStore } from './store.mjs';

const H = 3_600_000;
const T0 = 1_790_000_000_000;
const NOW = T0;
const w5 = (used, reset = T0 + 5 * H) => ({ '5h': { used, resetsAt: reset, windowMs: 5 * H } });
const sample = (from, at, used) => ({ from, at, windows: w5(used) });
const r6 = (cells) => cells.map((c) => (c === null ? null : Math.round(c * 1e6) / 1e6));

test('Claude and Codex payloads read as windows labeled by length', () => {
  const rl = { five_hour: { used_percentage: 5, resets_at: (NOW + H) / 1000 }, seven_day: { used_percentage: 'x' } };
  assert.deepEqual(claudeWindows(rl), { '5h': { used: 5, resetsAt: NOW + H, windowMs: 5 * H } });
  assert.deepEqual(claudeWindows(null), {});
  const limits = { primary: { usedPercent: 120, resetsAt: 100, windowDurationMins: 300 }, secondary: { usedPercent: 3, resetsAt: 200, windowDurationMins: 10080 } };
  assert.deepEqual(codexWindows(limits), {
    '5h': { used: 100, resetsAt: 100_000, windowMs: 5 * H },
    '7d': { used: 3, resetsAt: 200_000, windowMs: 168 * H },
  });
});

test('agy tiers and both measured contracts', () => {
  assert.deepEqual(agyTier('gemini-5h'), ['gemini', 5 * H]);
  assert.deepEqual(agyTier('3p-weekly', 'weekly'), ['claude-gpt', 168 * H]);
  assert.deepEqual(agyTier('claude_weekly'), ['claude', 168 * H]);
  assert.deepEqual(agyTier('7d'), ['agy', 168 * H]);
  assert.equal(agyTier('gemini'), null);
  const now = Date.UTC(2026, 10, 19, 16, 52, 29);
  const probeOut = { command: { data: { groups: [
    { buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.95, reset_time: '2026-11-26T11:47:21Z' }] },
    { buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '2026-11-19T21:52:29Z' }] },
  ] } } };
  const pools = agyPools(probeOut, now);
  assert.deepEqual(Object.keys(pools).sort(), ['claude-gpt', 'gemini']);
  assert.equal(Math.round(pools.gemini['7d'].used), 5);
  assert.equal(pools['claude-gpt']['5h'].used, 0);
  const line = agyPools({ quota: {
    'gemini-5h': { remaining_fraction: 0.9, reset_in_seconds: 3600 },
    '3p-weekly': { used_percentage: 42, reset_time: 1_800_000_000 },
    junk: { remaining_fraction: 1 },
  } }, now);
  assert.equal(line.gemini['5h'].resetsAt, now + H);
  assert.deepEqual(line['claude-gpt']['7d'], { used: 42, resetsAt: 1_800_000_000_000, windowMs: 168 * H });
});

test('window view and the one forecast', () => {
  assert.equal(Math.round(windowView({ used: 80, resetsAt: NOW + H, windowMs: 5 * H }, NOW).perHour), 20);
  assert.equal(windowView({ used: 30, resetsAt: NOW + 4.8 * H, windowMs: 5 * H }, NOW).perHour, null);
  assert.equal(windowView({ used: 90, resetsAt: NOW - 1, windowMs: 5 * H }, NOW), null);
  const v = windowView({ used: 60, resetsAt: NOW + 3 * H, windowMs: 5 * H }, NOW);
  assert.deepEqual(project(v, { recent: null, now: NOW, fresh: true }), { atReset: 150, eta: NOW + (40 / 30) * H, short: true });
  assert.deepEqual(project(v, { recent: 10, now: NOW, fresh: true }), { atReset: 90, eta: NOW + 4 * H, short: false });
  assert.equal(project(v, { recent: 0, now: NOW, fresh: true }).eta, null);
  assert.equal(project(v, { recent: null, now: NOW, fresh: false }), null);
  assert.equal(project({ ...v, used: 100 }, { recent: null, now: NOW, fresh: true }), null);
});

test('a series grows with change, not time', () => {
  const f = path.join(tempDir(), 's.jsonl');
  assert.equal(recordSample(f, {}, T0), false);
  assert.equal(recordSample(f, w5(10), T0), true);
  assert.equal(recordSample(f, w5(10), T0 + 30_000), false, 'unchanged within a minute: nothing written');
  assert.equal(recordSample(f, w5(10), T0 + 90_000), true);
  assert.equal(recordSample(f, w5(12), T0 + 120_000), true);
  assert.deepEqual(readSeries(f).map((s) => [s.from - T0, s.at - T0, s.windows['5h'].used]), [[0, 90_000, 10], [120_000, 120_000, 12]]);
});

test('a reading keeps an omitted window and drops reset history', () => {
  const dir = tempDir();
  const f = path.join(dir, 's.jsonl');
  const w7 = { '7d': { used: 1, resetsAt: T0 + 100 * H, windowMs: 168 * H } };
  recordSample(f, { ...w5(0), ...w7 }, T0);
  assert.equal(recordSample(f, w7, T0 + 5000), false);
  assert.deepEqual(Object.keys(readSeries(f).at(-1).windows).sort(), ['5h', '7d']);
  const g = path.join(dir, 'g.jsonl');
  recordSample(g, w5(50), T0 + H);
  recordSample(g, w5(3, T0 + 10 * H), T0 + 6 * H);
  assert.deepEqual(readSeries(g).map((s) => s.windows['5h'].used), [3]);
  fs.appendFileSync(g, '{torn\n');
  assert.equal(readSeries(g).length, 1);
  assert.deepEqual(readSeries(path.join(dir, 'missing')), []);
});

test('burn places a rise between sightings and stale cells are unknown', () => {
  let b = burn([sample(T0 + 2 * H, T0 + 2 * H, 40)], '5h', { now: T0 + 2 * H, cells: 5 });
  assert.deepEqual(r6(b.cells), [1, 1, null, null, null]);
  assert.equal(Math.round(b.now), 20);
  b = burn([sample(T0 + 0.5 * H, T0 + 2 * H, 0), sample(T0 + 2.5 * H, T0 + 3 * H, 30)], '5h', { now: T0 + 3 * H, cells: 5 });
  assert.deepEqual(r6(b.cells), [0, 0, 1.5, null, null]);
  const old = { from: T0 - 4 * H, at: T0 - 4 * H, windows: w5(90, T0) };
  b = burn([old, sample(T0 + H, T0 + H, 20)], '5h', { now: T0 + 3 * H, cells: 5, seenUntil: T0 + H });
  assert.deepEqual(r6(b.cells), [1, -1, -1, null, null]);
  assert.equal(b.now, null);
  assert.equal(burn([], '5h', { now: T0, cells: 5 }), null);
});

test('windowsNow: shortest first, and a passed reset is a new window', () => {
  const w = { '7d': { used: 10, resetsAt: T0 + 100 * H, windowMs: 168 * H }, ...w5(40, T0 + 3 * H) };
  const [at, windows] = windowsNow([{ from: T0, at: T0, windows: w }], { now: T0, staleMs: 15 * 60_000 });
  assert.equal(at, T0);
  assert.deepEqual(windows.map((x) => x.k), ['5h', '7d']);
  assert.equal(windows[0].cells.length, 10);
  assert.equal(windows[0].forecast.short, false);
  const [, later] = windowsNow([{ from: T0, at: T0, windows: w }], { now: T0 + 4 * H, staleMs: 15 * 60_000 });
  assert.deepEqual(later[0], { k: '5h', used: 0, resetsAt: null, windowMs: 5 * H, cells: [], forecast: null });
  assert.deepEqual(windowsNow([], { now: T0, staleMs: 1 }), [null, []]);
});

function claudeDir(root, email = 'a@example.com') {
  const d = path.join(root, '.claude-team');
  fs.mkdirSync(d);
  const oauthAccount = { emailAddress: email, organizationName: 'Team A', organizationUuid: 'u1', seatTier: 'pro' };
  fs.writeFileSync(path.join(d, '.claude.json'), JSON.stringify({ oauthAccount }));
  return d;
}

test('claudeAccount reads the dir, or the home for the base dir', () => {
  const home = tempDir();
  const d = claudeDir(home);
  assert.deepEqual(claudeAccount(d, home), { email: 'a@example.com', org: 'Team A', orgUuid: 'u1', tier: 'pro' });
  const base = path.join(home, '.claude');
  fs.mkdirSync(base);
  assert.equal(claudeAccount(base, home), null);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'b@example.com' } }));
  assert.equal(claudeAccount(base, home).email, 'b@example.com');
});

test('record then read: one record per Claude dir and per Codex login', () => {
  const home = tempDir();
  const root = path.join(home, 'store');
  const d = claudeDir(home);
  const rl = { rate_limits: { five_hour: { used_percentage: 30, resets_at: (NOW + 3 * H) / 1000 } } };
  assert.ok(Object.keys(recordPayload('claude', rl, root, { now: NOW, dir: d, home })).length);
  const codex = { account: { email: 'C@example.com', plan: 'plus' }, rateLimits: { primary: { usedPercent: 7, resetsAt: (NOW + H) / 1000, windowDurationMins: 300 } } };
  recordPayload('codex', codex, root, { now: NOW, dir: path.join(home, 'codex-home') });
  const recs = readRecords(root, { now: NOW, machine: 'm1', claudeDirs: [['team', d], ['gone', path.join(home, 'x')]], agyDir: path.join(home, 'no-agy'), home });
  const [claude, gone, cx] = recs;
  assert.equal(claude.key, 'claude:a@example.com|u1');
  assert.equal(claude.label, 'team');
  assert.equal(claude.windows[0].used, 30);
  assert.equal(gone.key, 'claude:m1/gone|');
  assert.equal(gone.account, null);
  assert.deepEqual(gone.windows, []);
  assert.equal(cx.key, 'codex:c@example.com');
  assert.deepEqual(cx.dirs, [path.join(home, 'codex-home')]);
  assert.equal(cx.windows[0].used, 7);
  assert.ok(fs.readdirSync(root).every((n) => !n.includes('@')), 'no email in a store file name');
});

test('agy pools record per login, and the probe failure teaches', () => {
  const home = tempDir();
  const root = path.join(home, 'store'), agyDir = path.join(home, 'agy');
  fs.mkdirSync(agyDir);
  fs.writeFileSync(path.join(agyDir, 'cli.log'), 'x applyAuthResult: email=g@example.com\n');
  assert.equal(agyEmail(agyDir), 'g@example.com');
  let recs = readRecords(root, { now: NOW, agyDir });
  assert.deepEqual(recs.map((r) => [r.key, r.windows]), [['agy:g@example.com', []]], 'logged in, no sample yet');
  const line = { quota: { 'gemini-5h': { remaining_fraction: 0.5, reset_in_seconds: 3600 } } };
  assert.deepEqual(recordPayload('agy', line, root, { now: NOW, agyDir }), agyPools(line, NOW));
  const notFound = () => ({ error: "'agy' is not installed on this host (looked in PATH)" });
  assert.ok('error' in probe(root, { now: NOW, agyDir, locate: notFound }));
  recs = readRecords(root, { now: NOW, agyDir });
  assert.equal(recs.length, 1);
  assert.equal(recs[0].key, 'agy:g@example.com|gemini');
  assert.equal(recs[0].windows[0].used, 50);
  assert.equal(recs[0].problems[0].door, 'install agy, or put its bin dir on PATH');
  assert.match(recs[0].problems[0].cause, /not installed.*so its quota goes stale/);
});

test('probeAgy names each failure', () => {
  const done = (status, stdout) => () => ({ status, stdout, stderr: '' });
  const agy = path.join('x', 'agy');
  assert.deepEqual(probeAgy(agy, { run: done(0, '{"command": {}}') }), { command: {} });
  assert.match(probeAgy(agy, { run: done(2, 'boom') }).error.cause, /exited 2/);
  assert.match(probeAgy(agy, { run: done(0, 'hello') }).error.cause, /no JSON/);
  assert.match(probeAgy(agy, { run: () => ({ error: new Error('spawn ENOENT') }) }).error.cause, /agy \/quota failed: spawn ENOENT/);
});

test('locateAgent asks ai-lab and names why it could not answer', () => {
  const ran = [];
  const ok = locateAgent('agy', { python: 'py', run: (cmd, args) => { ran.push([cmd, args.at(-1)]); return { stdout: '{"path": "C:/bin/agy.cmd"}\n' }; } });
  assert.deepEqual(ok, { path: 'C:/bin/agy.cmd' });
  assert.deepEqual(ran, [['py', 'agy']]);
  assert.equal(locateAgent('agy', { run: () => ({ stdout: '{"error": "not installed"}' }) }).error, 'not installed');
  assert.match(locateAgent('agy', { python: 'py', run: () => ({ stdout: '', stderr: "ModuleNotFoundError: No module named 'ai_lab'" }) }).error, /ai-lab could not locate agy.*No module named/);
});

test('balances are ai-lab\'s: forwarded per entry, and a failed read is an error record per entry', () => {
  assert.deepEqual(parseBalance('deepseek:lab:api-key-lab'), { provider: 'deepseek', label: 'lab', keyUsername: 'api-key-lab', spec: 'deepseek:lab:api-key-lab' });
  assert.deepEqual(parseBalance('openrouter'), { provider: 'openrouter', label: null, keyUsername: null, spec: 'openrouter' });
  assert.throws(() => parseBalance(':x'), /names no provider/);
  let seen;
  const rec = { key: 'api:deepseek:default', kind: 'balance', balances: [{ currency: 'USD', amount: 2.5 }] };
  const got = readBalances([parseBalance('deepseek')], { now: NOW, python: 'py', emptyStore: 'E', run: (cmd, args) => { seen = [cmd, args]; return { stdout: JSON.stringify({ at: NOW, records: [rec] }) }; } });
  assert.deepEqual(got, [rec]);
  assert.deepEqual(seen, ['py', ['-m', 'ai_lab.usage', '--store', 'E', 'read', '--json', '--agy-dir', 'E', '--balance', 'deepseek']]);
  assert.deepEqual(readBalances([], { now: NOW, emptyStore: 'E', run: () => assert.fail('no entry, no call') }), []);
  const [err] = readBalances([parseBalance('openrouter:lab')], { now: NOW, python: 'py', emptyStore: 'E', run: () => ({ status: 2, stdout: '', stderr: 'boom' }) });
  assert.equal(err.key, 'api:openrouter:lab');
  assert.equal(err.kind, 'error');
  assert.match(err.error.cause, /boom/);
});

test('the CLI records from stdin and reads JSON', () => {
  const home = tempDir();
  const root = path.join(home, 'store');
  const line = { quota: { 'gemini-5h': { remaining_fraction: 0.75, reset_in_seconds: 3600 } }, email: 'g@example.com' };
  const outs = [];
  const io = { out: (s) => outs.push(s), err: (s) => outs.push(s) };
  assert.equal(main(['--store', root, 'record', 'agy', '--json', '--agy-dir', path.join(home, 'none')], { ...io, stdin: () => JSON.stringify(line) }), 0);
  assert.equal(JSON.parse(outs.pop()).gemini['5h'].used, 25);
  assert.equal(main(['--store', root, 'read', '--json', '--agy-dir', path.join(home, 'none')], io), 0);
  assert.deepEqual(JSON.parse(outs.pop()).records.map((r) => r.key), ['agy:g@example.com|gemini']);
  assert.equal(main(['--store', root, 'read', '--agy-dir', path.join(home, 'none')], io), 0);
  assert.match(outs.pop(), /^agy:g@example\.com\|gemini +quota +\['5h 25%'\]\n$/);
  assert.equal(main(['--store', root, 'read', '--claude-dir', 'nolabel'], io), 2);
  assert.match(outs.pop(), /the form is LABEL=PATH/);
  assert.equal(path.basename(defaultStore()), 'quota');
});
