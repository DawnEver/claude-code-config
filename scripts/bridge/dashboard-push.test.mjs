import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DashboardPush } from './dashboard-push.mjs';
import { readBridgeConfig } from './context.mjs';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { tempDir } from '../shared/temp-dir.mjs';

test('push: authenticated, ordered, never overlapping, failures logged once and never thrown', async () => {
  const calls = [], logs = [];
  const ok = () => ({ ok: true, status: 200, json: async () => ({ accepted: true }) });
  let respond = ok;
  const push = new DashboardPush({ url: 'https://gw.example', hostToken: 'tok', heartbeatSeconds: 0, machine: 'host-a', log: (m) => logs.push(m),
    sessions: () => [{ id: 's1' }], fetch: async (url, init) => { calls.push({ url, init }); return respond(); } });
  assert.equal(await push.tick(), true);
  assert.equal(calls[0].url, 'https://gw.example/api/hosts/host-a/snapshot');
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok');
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual([body.schemaVersion, body.seq, body.sessions], [1, 1, [{ id: 's1' }]]);
  respond = () => { throw new Error('ECONNREFUSED'); };
  assert.equal(await push.tick(), false);
  assert.equal(await push.tick(), false);
  assert.equal(logs.length, 1, 'one log per distinct failure');
  assert.doesNotMatch(logs[0], /tok/);
  respond = () => ({ ok: true, status: 200, json: async () => ({ accepted: false }) });
  assert.equal(await push.tick(), false, 'a refused push is not a success');
  assert.match(logs.at(-1), /refused/);
  respond = ok;
  await push.tick();
  assert.equal(JSON.parse(calls.at(-1).init.body).seq, 5);
  let release;
  respond = () => new Promise((r) => { release = () => r(ok()); });
  const first = push.tick();
  assert.equal(await push.tick(), false, 'skipped while one is in flight');
  release();
  assert.equal(await first, true);
});

test('config: dashboard needs url + hostToken, https unless loopback', () => {
  const dir = tempDir('dash-');
  const read = (shared, local = {}) => {
    fs.writeFileSync(path.join(dir, 's.json'), JSON.stringify({ bridge: shared }));
    fs.writeFileSync(path.join(dir, 'l.json'), JSON.stringify({ bridge: local }));
    const c = readBridgeConfig({ sharedPath: path.join(dir, 's.json'), localPath: path.join(dir, 'l.json') });
    return c.dashboard ?? c.dashboardError;
  };
  const local = { dashboard: { hostToken: 't' } };
  assert.equal(read({}), null, 'not configured: off, nothing to report');
  assert.match(read({ dashboard: { url: 'https://gw.example/' } }), /hostToken/);
  assert.match(read({ dashboard: { url: 'https://gw.example/', hostToken: 't' } }), /hostToken/, 'token in the synced layer is ignored');
  assert.deepEqual(read({ dashboard: { url: 'https://gw.example/' } }, local), { url: 'https://gw.example', hostToken: 't', everySeconds: 15 });
  assert.match(read({ dashboard: { url: 'https://gw.example/dashboard/' } }, local), /origin/, 'a subpath the gateway cannot serve');
  assert.match(read({ dashboard: { url: 'http://gw.example' } }, local), /https/, 'plain http off loopback');
  assert.match(read({ dashboard: { url: 'https://gw.example', everySeconds: 1e9 } }, local), /5\.\.3600/);
  assert.equal(read({ dashboard: { url: 'http://127.0.0.1:8787', everySeconds: 30 } }, local).everySeconds, 30);
});

test('config: the HPC collector runs a command, so only the machine-local layer declares it', () => {
  const dir = tempDir('dash-');
  const read = (shared, local = {}) => {
    fs.writeFileSync(path.join(dir, 's.json'), JSON.stringify({ bridge: shared }));
    fs.writeFileSync(path.join(dir, 'l.json'), JSON.stringify({ bridge: local }));
    const c = readBridgeConfig({ sharedPath: path.join(dir, 's.json'), localPath: path.join(dir, 'l.json') });
    return c.hpc ?? c.hpcError;
  };
  const door = ['py', '-m', 'door', 'report', '--json'];
  assert.equal(read({}), null, 'undeclared: off');
  assert.equal(read({ hpc: { command: door } }), null, 'a command in the synced layer never runs');
  assert.deepEqual(read({}, { hpc: { command: door, everyHours: 12 } }), { command: door, everyMs: 12 * 3600000 });
  assert.match(read({}, { hpc: { command: 'py -m door' } }), /argv/, 'a malformed block is off, with its reason');
});

test('push: the gateway reply carries no alerts and the host posts nothing', async () => {
  const push = new DashboardPush({ url: 'https://gw.example', hostToken: 'tok', heartbeatSeconds: 0, machine: 'host-a', sessions: () => [],
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ accepted: true, alerts: ['ignored'] }) }) });
  assert.equal(await push.tick(), true);
  assert.equal('onAlerts' in push, false);
});

test('push: a raised alert rides every push until one is accepted, then is gone', async () => {
  const bodies = [];
  let ok = false;
  const push = new DashboardPush({ url: 'https://gw.example', hostToken: 'tok', heartbeatSeconds: 0, machine: 'host-a', sessions: () => [],
    fetch: async (url, init) => { bodies.push(JSON.parse(init.body)); return ok ? { ok: true, status: 200, json: async () => ({ accepted: true }) } : { ok: false, status: 503 }; } });
  push.raise({ kind: 'turn-failed', agent: 'claude', error: 'boom' });
  assert.equal(await push.tick(), false);
  ok = true;
  push.raise({ kind: 'turn-failed', agent: 'codex', error: 'bang' });
  assert.equal(await push.tick(), true);
  assert.equal(await push.tick(), true);
  assert.deepEqual(bodies.map((b) => b.alerts.map((a) => a.agent)), [['claude'], ['claude', 'codex'], []]);
  assert.equal(bodies[0].alerts[0].id, bodies[1].alerts[0].id, 'the same id when sent again: the gateway sends it once');
  for (let i = 0; i < 30; i++) push.raise({ kind: 'turn-failed', agent: 'claude', error: String(i) });
  assert.equal(push.body().alerts.length, 20, 'bounded: the newest kept');
  assert.equal(push.body().alerts.at(-1).error, '29');
});

test('config summary: editable values and facts only — no token, no user id, no chat id', async () => {
  const { configSummary } = await import('./context.mjs');
  const dir = tempDir('dash-sum-');
  try {
    const localPath = path.join(dir, 'l.json');
    fs.writeFileSync(localPath, JSON.stringify({ bridge: { idleCloseMinutes: 5 } }));
    const config = { botToken: '123456:SECRET-token-SECRET-token-SECRET', allowedUserIds: [424242], approvalsFromTelegram: false,
      idleCloseMinutes: 5, deleteClosedAfterHours: 24, codexSources: ['cli'],
      dashboard: { url: 'https://dashboard.example.com', hostToken: 'host-secret-value', everySeconds: 15 }, dashboardError: null,
      projects: { repo: { chatId: -1001234567890, projectInTitle: 'always' } } };
    const s = configSummary(config, { localPath });
    assert.deepEqual(s.editable, { 'bridge.idleCloseMinutes': 5, 'bridge.deleteClosedAfterHours': 24, 'bridge.dashboard.everySeconds': 15, 'bridge.projects.repo.projectInTitle': 'always' });
    assert.deepEqual(s.localOverrides, ['bridge.idleCloseMinutes'], 'a shared edit would not reach this host');
    assert.deepEqual(s.facts, { bridge: true, allowedUsers: 1, approvalsFromTelegram: false, codexSources: ['cli'], dashboardError: null });
    assert.doesNotMatch(JSON.stringify(s), /SECRET|424242|1234567890|host-secret|dashboard\.example/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('applyConfigChange: validated again on the host, written in place, nothing else touched', async () => {
  const { applyConfigChange } = await import('./context.mjs');
  const dir = tempDir('dash-apply-');
  try {
    const sharedPath = path.join(dir, 's.json');
    const before = { providers: { a: 1 }, bridge: { idleCloseMinutes: 30, allowedUserIds: [1], projects: { repo: { chatId: -1 } } } };
    fs.writeFileSync(sharedPath, JSON.stringify(before));
    assert.deepEqual(applyConfigChange({ key: 'bridge.idleCloseMinutes', value: 45 }, { sharedPath }), { ok: true });
    assert.deepEqual(applyConfigChange({ key: 'bridge.projects.repo.projectInTitle', value: 'main' }, { sharedPath }), { ok: true });
    assert.equal(applyConfigChange({ key: 'bridge.projects.nope.projectInTitle', value: 'main' }, { sharedPath }).ok, false, 'no new project from a remote edit');
    assert.equal(applyConfigChange({ key: 'bridge.allowedUserIds', value: [666] }, { sharedPath }).ok, false);
    assert.equal(applyConfigChange({ key: 'bridge.idleCloseMinutes', value: 99999 }, { sharedPath }).ok, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(sharedPath, 'utf8')),
      { providers: { a: 1 }, bridge: { idleCloseMinutes: 45, allowedUserIds: [1], projects: { repo: { chatId: -1, projectInTitle: 'main' } } } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('push: config changes from the reply are applied and reported on the next push; a failed push keeps the report', async () => {
  const bodies = [];
  let reply = { accepted: true, configChanges: [{ id: 'a'.repeat(24), key: 'bridge.idleCloseMinutes', value: 45 }] };
  let fail = false;
  const push = new DashboardPush({ url: 'https://gw.example', hostToken: 'tok', heartbeatSeconds: 0, machine: 'host-a', sessions: () => [], config: () => ({ editable: {} }),
    onConfigChanges: (changes) => changes.map((c) => ({ id: c.id, ok: true })),
    fetch: async (url, init) => { bodies.push(JSON.parse(init.body)); if (fail) throw new Error('down'); return { ok: true, status: 200, json: async () => reply }; } });
  await push.tick();
  assert.deepEqual(bodies[0].configResults, []);
  reply = { accepted: true };
  fail = true;
  await push.tick();
  fail = false;
  await push.tick();
  assert.deepEqual(bodies[2].configResults, [{ id: 'a'.repeat(24), ok: true }], 'kept through a failed push');
  await push.tick();
  assert.deepEqual(bodies[3].configResults, [], 'reported once');
  assert.deepEqual(bodies[0].config, { editable: {} });
});

test('push: declares its forge sources, carries owed readings until accepted, reads what the reply assigns', async () => {
  const bodies = [], assigned = [], delivered = [];
  let fail = false, outbox = [{ source: 'github|github.com|o|', at: 1.7e12, repos: [] }];
  const forges = { ids: () => ['github|github.com|o|'], outbox: () => outbox, delivered: (x) => { delivered.push(x); outbox = []; }, assign: (ids) => assigned.push(ids) };
  const push = new DashboardPush({ url: 'https://gw.example', hostToken: 'tok', heartbeatSeconds: 0, machine: 'host-a', sessions: () => [], forges,
    fetch: async (url, init) => { bodies.push(JSON.parse(init.body)); return fail ? { ok: false, status: 500 }
      : { ok: true, json: async () => ({ accepted: true, forgeRead: ['github|github.com|o|'] }) }; } });
  fail = true; await push.tick();
  assert.deepEqual([delivered.length, assigned.length], [0, 0], 'a failed push delivers nothing and assigns nothing');
  fail = false; await push.tick(); await push.tick();
  assert.deepEqual(bodies.map((b) => [b.forges.sources, b.forges.readings.length]),
    [[['github|github.com|o|'], 1], [['github|github.com|o|'], 1], [['github|github.com|o|'], 0]]);
  assert.deepEqual(assigned, [['github|github.com|o|'], ['github|github.com|o|']]);
});

test('push: an unchanged snapshot is skipped until the heartbeat; any change or a failed push sends at once', async () => {
  let t = 0, sessions = [{ id: 's1' }], load = 1;
  const bodies = [];
  let respond = () => ({ ok: true, status: 200, json: async () => ({ accepted: true }) });
  const push = new DashboardPush({ url: 'https://gw.example', hostToken: 'tok', machine: 'host-a', heartbeatSeconds: 60, now: () => t,
    sessions: () => sessions, resources: () => ({ cpu: load++ }), fetch: async (u, init) => { bodies.push(JSON.parse(init.body)); return respond(); } });
  assert.equal(await push.tick(), true);
  t = 15000; assert.equal(await push.tick(), 'unchanged', 'only the machine load moved');
  sessions = [{ id: 's1', status: 'running' }];
  t = 30000; assert.equal(await push.tick(), true, 'a session change goes out at once');
  t = 89000; assert.equal(await push.tick(), 'unchanged');
  t = 90000; assert.equal(await push.tick(), true, 'heartbeat');
  assert.deepEqual(bodies.map((b) => b.seq), [1, 2, 3], 'seq counts sent pushes');
  respond = () => { throw new Error('down'); };
  sessions = [{ id: 's2' }];
  t = 91000; assert.equal(await push.tick(), false);
  respond = () => ({ ok: true, status: 200, json: async () => ({ accepted: true }) });
  t = 92000; assert.equal(await push.tick(), true, 'a failed push is retried on the next tick');
});

test('push: carries the landing report when the host reads one, nothing otherwise', () => {
  const base = { url: 'https://gw.example', hostToken: 't', machine: 'host-a', sessions: () => [] };
  assert.equal('landing' in new DashboardPush(base).body(), false);
  const landing = { at: 1, repos: [{ name: 'o/a' }] };
  assert.deepEqual(new DashboardPush({ ...base, landing: () => landing }).body().landing, landing);
});

test('config: the landing collector runs a command, so only the machine-local layer declares it', () => {
  const dir = tempDir('dash-');
  const read = (shared, local = {}) => {
    fs.writeFileSync(path.join(dir, 's.json'), JSON.stringify({ bridge: shared }));
    fs.writeFileSync(path.join(dir, 'l.json'), JSON.stringify({ bridge: local }));
    const c = readBridgeConfig({ sharedPath: path.join(dir, 's.json'), localPath: path.join(dir, 'l.json') });
    return c.landing ?? c.landingError;
  };
  const door = ['py', '-m', 'door'];
  assert.equal(read({ landing: { command: door } }), null, 'a command in the synced layer never runs');
  assert.deepEqual(read({}, { landing: { command: door, everyMinutes: 10 } }), { command: door, everyMs: 600000 });
  assert.match(read({}, { landing: { command: 'py' } }), /argv/);
  fs.rmSync(dir, { recursive: true, force: true });
});
