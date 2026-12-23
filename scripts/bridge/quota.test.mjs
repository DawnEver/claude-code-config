import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { AccountReader, accountFor, accountModels, claudeDirs, planName, readArgs, recordsQuota, runUsage, usageArgs, usageSpawnOptions } from './quota.mjs';
import { CLI as QUOTA_CLI } from '../usage/quota/cli.mjs';
import { parseHostPush, SCHEMA_VERSION } from '../shared/dashboard-schema.mjs';
import { statusText } from '../hooks/agy-statusline.mjs';
import { tempDir } from '../shared/temp-dir.mjs';

// The records the quota tool emits (`node scripts/usage/quota/cli.mjs read --json`, scripts/usage/quota/cli.mjs).
const H = 3600000;
const NOW = Date.UTC(2026, 9, 3, 12, 0);
const HOME = path.resolve('/home/u');
const BASE = path.join(HOME, '.claude');
const SEAT = { email: 'a@example.com', org: 'Team A', machines: ['m1'] };
const SEATS = [SEAT];
const ME = { email: 'a@example.com', org: 'Uni Team A', orgUuid: 'u1' };
const W5 = { k: '5h', used: 60, resetsAt: NOW + 3 * H, windowMs: 5 * H, cells: [1.5, null], forecast: { atReset: 150, eta: NOW + H, short: true } };
const claudeRec = ({ label = 'base', dir = BASE, account = ME, at = NOW, windows = [W5], key = `claude:${account?.email ?? `m1/${label}`}|${account?.orgUuid ?? ''}` } = {}) =>
  ({ key, source: 'claude', kind: 'quota', label, dirs: [dir], account, at: windows.length ? at : null, windows, problems: [] });
const models = ({ records = [claudeRec()], seats = SEATS, machine = 'm1', ...o } = {}) =>
  accountModels({ machine, seats, records, now: NOW, home: HOME, ...o });
const problems = (o) => models(o).flatMap((a) => a.problems);

test('planName shows the sold name for wire plan ids', () => {
  assert.equal(planName('team_labs_premium'), 'Team Premium');
  assert.equal(planName('edu_plus'), 'Edu Plus');
});

test('accountModels: a Claude record is the account of the seat its dir holds, windows as the quota tool computed them', () => {
  const [a] = models();
  assert.deepEqual([a.agent, a.email, a.detail, a.key, a.aliases], ['claude', 'a@example.com', 'Uni Team A', 'claude:a@example.com|u1', [null]]);
  assert.deepEqual(a.windows, [W5]);
  assert.deepEqual(models({ records: [claudeRec({ windows: [] })] }), [], 'no quota and no seat problem: nothing to show');
});

test('seat checks name the expected seat in full', () => {
  assert.deepEqual(problems(), []);
  assert.deepEqual(problems({ records: [claudeRec({ account: { ...ME, email: 'b@example.com' } })] }), ['wrong account, expected a@example.com · Team A']);
  assert.deepEqual(problems({ records: [claudeRec({ account: { ...ME, org: 'Team B' } })] }), ['wrong team, expected a@example.com · Team A']);
  assert.deepEqual(problems({ seats: [{ ...SEAT, orgUuid: 'u2' }] }), ['wrong team, expected a@example.com · Team A']);
  assert.deepEqual(problems({ records: [claudeRec({ account: null, windows: [] })] }), ['no subscription login, expected a@example.com · Team A']);
  const seated = [{ ...SEAT, alias: 'a' }];
  const aDir = path.join(HOME, '.claude-a');
  assert.deepEqual(problems({ seats: seated, records: [claudeRec(), claudeRec({ label: 'a', dir: aDir, account: null, windows: [] })] }), [],
    'an empty seat dir is fine when the base dir holds its seat');
  assert.deepEqual(problems({ machine: 'm9' }), ['m9 is not in seats']);
  assert.deepEqual(models({ machine: 'm9', seats: null, records: [claudeRec({ windows: [] })] }), [], 'no seats configured: nothing to check');
  assert.deepEqual(problems({ records: [claudeRec({ windows: [] }), claudeRec({ label: 'team-b', dir: path.join(HOME, '.claude-team-b'), windows: [] })] }),
    ['seat team-b is not registered for m1']);
});

test('one account per seat; the base dir joins the seat it holds and the freshest quota wins', () => {
  const seats = [{ alias: 'team-a', email: 'a@example.com', org: 'Team A', machines: ['m1'] }];
  const A = { ...ME, org: 'Team A' };
  const merged = models({ seats, records: [claudeRec({ account: A }), claudeRec({ label: 'team-a', dir: path.join(HOME, '.claude-team-a'), account: A, at: NOW - H })] });
  assert.equal(merged.length, 1);
  assert.deepEqual([merged[0].label, merged[0].at, merged[0].aliases], ['team-a', NOW, [null, 'team-a']]);
});

test('accountModels: one account per Codex home its record names; two homes on one login merge', () => {
  const rec = (email, dirs) => ({ key: `codex:${email}`, source: 'codex', kind: 'quota', account: { email }, dirs, at: NOW, windows: [W5], problems: [] });
  const records = [rec('a@example.com', ['/c/base', '/c/again']), rec('w@example.com', ['/c/work'])];
  const cx = models({ records, seats: [], codex: [
    { home: '/c/base', label: null, account: { email: 'a@example.com', plan: 'plus' },
      resetCredits: { availableCount: 2, credits: [{ expiresAt: (NOW + 5 * H) / 1000 }, { expiresAt: (NOW - H) / 1000 }] } },
    { home: '/c/work', label: 'work', account: { email: 'w@example.com', plan: 'pro' } },
    { home: '/c/again', label: 'again', account: { email: 'a@example.com' } },
    { home: '/c/idle', label: 'idle', account: null }] }).filter((a) => a.agent === 'codex');
  assert.deepEqual(cx.map((a) => [a.key, a.label, a.aliases, a.detail]),
    [['codex:a@example.com', null, [null, 'again'], 'Plus'], ['codex:w@example.com', 'work', ['work'], 'Pro']]);
  assert.deepEqual(cx[0].resetCredits, { count: 2, expiries: [NOW + 5 * H] });
});

test('accountModels: one agy account per pool, its probe wall as a problem; balances and their errors are accounts', () => {
  const wall = { cause: 'agy is not on PATH nor in its install dir, so its quota goes stale', door: 'install agy, or put its bin dir on PATH' };
  const agy = (pool) => ({ key: `agy:g@example.com|${pool}`, source: 'agy', kind: 'quota', pool, account: { email: 'g@example.com' }, dirs: [], at: NOW, windows: [W5], problems: [wall] });
  const records = [agy('claude-gpt'), agy('gemini'),
    { key: 'api:deepseek:default', source: 'deepseek', provider: 'deepseek', label: null, kind: 'balance', at: NOW, balances: [{ currency: 'CNY', amount: 4 }] },
    { key: 'api:openai:default', source: 'openai', provider: 'openai', label: null, kind: 'error', at: NOW,
      error: { cause: 'unsupported: openai exposes no balance API to an API key', door: 'the readable providers are deepseek, kimi, openrouter' } }];
  const accounts = models({ records, seats: [] });
  assert.deepEqual(accounts.map((a) => [a.key, a.aliases ?? null]),
    [['agy:g@example.com|claude-gpt', [null]], ['agy:g@example.com|gemini', []], ['api:deepseek:default', null], ['api:openai:default', null]]);
  assert.deepEqual(accounts[0].problems, [`${wall.cause}; ${wall.door}`]);
  assert.match(accounts[3].error, /^unsupported: openai/);
  assert.equal(accountFor({ agent: 'agy', seat: null }, accounts), 'agy:g@example.com|claude-gpt');
  const push = parseHostPush({ schemaVersion: SCHEMA_VERSION, bootAt: 1, seq: 1, sessions: [{ id: 's', agent: 'agy', status: 'idle', lastActivityAt: NOW }], accounts });
  assert.equal(push.accounts.length, 4, 'every model passes the wire schema');
});

test('accountFor: a session by its dir or home; an API-key session by its provider balance, never the subscription', () => {
  const accounts = [...models(), { key: 'codex:w@example.com', agent: 'codex', aliases: ['work'] },
    { key: 'api:deepseek:lab', kind: 'balance', provider: 'deepseek', label: 'lab' }, { key: 'api:deepseek:default', kind: 'balance', provider: 'deepseek', label: null }];
  assert.equal(accountFor({ agent: 'claude', seat: null }, accounts), 'claude:a@example.com|u1');
  assert.equal(accountFor({ agent: 'claude', seat: 'gone' }, accounts), null);
  assert.equal(accountFor({ agent: 'codex', seat: 'work' }, accounts), 'codex:w@example.com');
  assert.equal(accountFor({ agent: 'claude', seat: null, provider: 'deepseek' }, accounts), 'api:deepseek:default');
  assert.equal(accountFor({ agent: 'codex', provider: 'kimi' }, accounts), null, 'no entry: no account, not the subscription');
});

test('readArgs and claudeDirs: every local Claude dir by label, every balance entry as provider[:label[:user]]', () => {
  assert.deepEqual(readArgs({ machine: 'm1', dirs: [['base', '/h/.claude']], balances: [{ provider: 'deepseek', label: null, keyUsername: null }, { provider: 'deepseek', label: 'lab', keyUsername: 'api-key-lab' }] }),
    ['read', '--json', '--machine', 'm1', '--stale-ms', '900000', '--claude-dir', 'base=/h/.claude', '--balance', 'deepseek', '--balance', 'deepseek:lab:api-key-lab']);
  const home = tempDir('quota-home-');
  try {
    fs.mkdirSync(path.join(home, '.claude-team-b'));
    const seats = [{ alias: 'team-b', machines: ['m1'] }, { alias: 'team-a', machines: ['m1'] }, { alias: 'other', machines: ['m2'] }];
    assert.deepEqual(claudeDirs(seats, 'm1', home), [['base', path.join(home, '.claude')], ['team-b', path.join(home, '.claude-team-b')]], 'a seat without its dir is skipped');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
  assert.deepEqual(usageArgs('probe', 'agy'), [QUOTA_CLI, 'probe', 'agy']);
});

test('runUsage: stdin in, stdout out; a spawn failure resolves with its cause', async () => {
  const fake = (code, out) => () => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.stdin = { end: (input) => setImmediate(() => { c.stdout.emit('data', Buffer.from(out + input)); c.emit('close', code); }) };
    return c;
  };
  assert.deepEqual(await runUsage(['read'], { input: '!', node: 'nd', spawnFn: fake(0, 'ok') }), { code: 0, stdout: 'ok!', stderr: '' });
  const failed = await runUsage(['read'], { node: 'nd', spawnFn: () => { throw new Error('ENOENT nd'); } });
  assert.deepEqual(failed, { code: null, stdout: '', stderr: 'ENOENT nd' });
});

test('AccountReader: reads the quota tool in the background, balances on their own interval, each new Codex snapshot recorded once', async () => {
  let t = NOW;
  const calls = [];
  const usage = async (args, { input } = {}) => {
    calls.push([args.slice(0, 2).join(' '), args.includes('--balance'), input]);
    if (args[0] !== 'read') return { code: args[0] === 'probe' ? 1 : 0, stdout: '{}', stderr: '' };
    const balance = args.includes('--balance') ? [{ key: 'api:deepseek:default', source: 'deepseek', provider: 'deepseek', label: null, kind: 'balance', at: t, balances: [] }] : [];
    return { code: 0, stdout: JSON.stringify({ at: t, records: [claudeRec(), ...balance] }), stderr: '' };
  };
  const cx = { limits: { primary: {} }, at: NOW };
  const r = new AccountReader({ machine: 'm1', home: HOME, now: () => t, usage, seats: () => SEATS, dirs: () => [['base', BASE]], readEveryMs: 1000,
    balances: [{ provider: 'deepseek', label: null }], extraResets: async () => null,
    codex: () => [{ home: '/c', label: null, quota: cx, account: { email: 'c@example.com' } }] });
  assert.deepEqual(r.read(), [], 'the first read does not wait for the quota tool');
  await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(r.read().map((a) => a.key).sort(), ['api:deepseek:default', 'claude:a@example.com|u1']);
  t += 2000;
  r.read();
  await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(r.read().map((a) => a.key).sort(), ['api:deepseek:default', 'claude:a@example.com|u1'], 'the balance stands between its reads');
  assert.deepEqual(calls.filter(([v]) => v === 'record codex').map(([, , input]) => JSON.parse(input).account.email), ['c@example.com'], 'one snapshot, one record');
  assert.deepEqual(calls.filter(([v]) => v === 'read --json').map(([, b]) => b), [true, false]);
  assert.equal(calls.filter(([v]) => v === 'probe agy').length, 1);
});

test('AccountReader: a failing quota-tool call is logged with its verb and cause; the last records stand', async () => {
  const logs = [];
  const r = new AccountReader({ machine: 'm1', usage: async () => ({ code: 1, stdout: '', stderr: 'Cannot find module cli.mjs' }),
    log: (m) => logs.push(m), seats: () => SEATS, dirs: () => [], extraResets: async () => null });
  r.read();
  await new Promise((done) => setTimeout(done, 5));
  assert.ok(logs.some((m) => /usage read: quota read --json exited 1: Cannot find module/.test(m)), logs.join('\n'));
});

test('recordsQuota: a host without a configured dashboard records nothing', () => {
  const dir = tempDir('quota-cfg-');
  try {
    const sharedPath = path.join(dir, 's.json'), localPath = path.join(dir, 'l.json');
    const write = (shared, local) => { fs.writeFileSync(sharedPath, JSON.stringify(shared)); fs.writeFileSync(localPath, JSON.stringify(local)); };
    write({}, {});
    assert.equal(recordsQuota({ sharedPath, localPath }), false, 'unconfigured: off');
    write({ bridge: { dashboard: { url: 'https://dashboard.example.com' } } }, { bridge: { dashboard: { hostToken: 't' } } });
    assert.equal(recordsQuota({ sharedPath, localPath }), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the agy status line names model, context and each pool', () => {
  assert.equal(statusText({ model: { display_name: 'Gemini' }, context_window: { used_percentage: 30.4 } }, { gemini: { '5h': { used: 2 }, '7d': { used: 40 } } }), 'Gemini · ctx 30% · gemini 7d 40%');
  assert.equal(statusText(null), 'agy');
});

test('usageSpawnOptions: the usage tool runs outside every checkout and takes no optional git lock', async () => {
  const o = usageSpawnOptions({ home: '/h', env: { PATH: 'p', GIT_OPTIONAL_LOCKS: '1' } });
  assert.deepEqual(o, { cwd: '/h', env: { PATH: 'p', GIT_OPTIONAL_LOCKS: '0' } });
  let seen;
  const spy = (_py, _args, opts) => {
    seen = opts;
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.stdin = { end: () => queueMicrotask(() => c.emit('close', 0)) };
    return c;
  };
  await runUsage(['read'], { node: 'node', spawnFn: spy });
  assert.equal(seen.cwd, usageSpawnOptions().cwd, 'never the session repo it was started from');
  assert.equal(seen.env.GIT_OPTIONAL_LOCKS, '0');
  assert.equal(seen.timeout, 60000);
});
