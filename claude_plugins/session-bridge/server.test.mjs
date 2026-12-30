// The front: the stable stdio process Claude Code spawns, its protocol answers, and its supervision
// of a real forked worker (a planted worker script, so no test dials the machine's daemon).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { protocolAnswer, sessionIdentity, pruneChannelLogs, codeHash, startFront } from './server.mjs';
import { reachFronts, listFronts, describe, controlAddress, answers } from '../../scripts/bridge/channel-fronts.mjs';
import { tempDir } from '../../scripts/shared/temp-dir.mjs';

const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 20)); }
};

const workerSource = (version) => `
process.on('message', (m) => {
  if (m.method === 'tools/call' && m.params?.name !== 'hang') {
    process.send({ type: 'mcp', msg: { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '${version} ' + process.pid }] } } });
  }
});
process.on('disconnect', () => process.exit(0));
process.send({ type: 'ready', declaration: { channels: { 'session-bridge': '1001' }, why: null } });
`;

function rig({ source = workerSource('v1'), pollMs = 60000, registryDir } = {}) {
  const dir = tempDir('sb-front-');
  const workerFile = path.join(dir, 'worker.mjs');
  fs.writeFileSync(workerFile, source);
  const out = [];
  const logs = [];
  const front = startFront({ write: (m) => out.push(m), log: (l) => logs.push(l), workerFile, registryDir: registryDir ?? dir, pollMs, readDeclaration: null,
    context: { sessionId: `s-${path.basename(dir)}`, cwd: '/repo', ppid: process.pid, startedAt: Date.now(), logFile: path.join(dir, 'channel.log') } });
  let id = 100;
  const call = async (name = 'reply') => {
    const n = id++;
    front.onMessage({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: { text: 'x' } } });
    await until(() => out.some((m) => m.id === n));
    return out.find((m) => m.id === n).result;
  };
  return { dir, workerFile, out, front, call, logs };
}

test('initialize declares channel + permission capabilities and instructions; tools/list names the tools', () => {
  const r = protocolAnswer({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.deepEqual(r.capabilities.experimental, { 'claude/channel': {}, 'claude/channel/permission': {} });
  assert.deepEqual(r.capabilities.tools, {});
  assert.match(r.instructions, /reply tool/);
  assert.match(r.instructions, /mirrored automatically/);
  assert.match(r.instructions, /channel-fronts\.mjs restart --session/);
  assert.deepEqual(protocolAnswer({ method: 'tools/list' }).tools.map((t) => t.name), ['reply', 'send_attachment', 'mail_send']);
  assert.equal(protocolAnswer({ method: 'tools/call' }), undefined, 'a tool call is the worker\'s');
});

test('the instructions trust a declared message and keep the injection warning for undeclared ones', () => {
  const text = protocolAnswer({ method: 'initialize', params: {} }).instructions;
  assert.match(text, /consent codes included/);
  assert.match(text, /because a declared="false" message asked you to/);
});

test('sessionIdentity: CLAUDE_CODE_SESSION_ID, else a fallback whose inputs are spelled out for the log', () => {
  assert.deepEqual(sessionIdentity({ CLAUDE_CODE_SESSION_ID: 'u-1' }, { hostname: 'h', pid: 7, rand: 'ab' }),
    { sessionId: 'u-1', source: 'CLAUDE_CODE_SESSION_ID' });
  assert.deepEqual(sessionIdentity({}, { hostname: 'h', pid: 7, rand: 'ab' }),
    { sessionId: 'h-7-ab', source: 'fallback (CLAUDE_CODE_SESSION_ID unset; hostname=h pid=7 random=ab)' });
});

test('pruneChannelLogs: drops channel logs older than the cutoff, keeps fresh ones and others', () => {
  const dir = tempDir('sb-logs-');
  const now = Date.now();
  const make = (name, ageDays) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, 'x');
    const t = new Date(now - ageDays * 86400e3);
    fs.utimesSync(f, t, t);
  };
  make('channel-1.log', 8); make('channel-2.log', 1); make('daemon.log', 30);
  pruneChannelLogs(dir, { now, maxAgeDays: 7 });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['channel-2.log', 'daemon.log']);
});

test('codeHash covers the worker and every module it imports, so an edit to a dependency changes it', () => {
  const dir = tempDir('sb-hash-');
  fs.writeFileSync(path.join(dir, 'a.mjs'), "import { b } from './b.mjs';\nconst w = new URL('./c.mjs', import.meta.url);\n");
  fs.writeFileSync(path.join(dir, 'b.mjs'), 'export const b = 1;\n');
  fs.writeFileSync(path.join(dir, 'c.mjs'), 'export {};\n');
  const before = codeHash(path.join(dir, 'a.mjs'));
  fs.writeFileSync(path.join(dir, 'c.mjs'), 'export const changed = 1;\n');
  assert.notEqual(codeHash(path.join(dir, 'a.mjs')), before);
  // The real worker's closure resolves (channel.mjs, its probes, the shared modules).
  assert.match(codeHash(new URL('./channel.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), /^[0-9a-f]{64}$/);
});

test('a killed worker is restarted and the session keeps working; a call in flight is answered unconfirmed', async () => {
  const { out, front, call } = rig();
  try {
    await until(() => front.status().ready);
    front.onMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.ok(out.find((m) => m.id === 1).result.capabilities.experimental['claude/channel'], 'the front answers initialize itself');
    const first = front.status().workerPid;
    assert.match((await call()).content[0].text, new RegExp(`^v1 ${first}$`));
    front.onMessage({ jsonrpc: '2.0', id: 50, method: 'tools/call', params: { name: 'hang' } });
    process.kill(first);
    await until(() => out.some((m) => m.id === 50));
    assert.match(out.find((m) => m.id === 50).result.content[0].text, /Delivery unconfirmed/);
    await until(() => front.status().ready && front.status().workerPid !== first);
    const second = front.status().workerPid;
    assert.match((await call()).content[0].text, new RegExp(`^v1 ${second}$`), 'the same session answers through the new worker');
  } finally { front.stop(); }
});

test('changed worker code on disk restarts the worker, which runs the new hash', async () => {
  const { workerFile, front, call } = rig({ pollMs: 50 });
  try {
    await until(() => front.status().ready);
    const { hash, workerPid } = front.status();
    fs.writeFileSync(workerFile, workerSource('v2'));
    await until(() => front.status().ready && front.status().workerPid !== workerPid);
    assert.notEqual(front.status().hash, hash);
    assert.equal(front.status().hash, codeHash(workerFile));
    assert.match((await call()).content[0].text, /^v2 /);
  } finally { front.stop(); }
});

test('bridge restart reaches every registered front, prints the new worker and declaration, and drops a stale entry', async () => {
  const registryDir = tempDir('sb-fronts-');
  const a = rig({ registryDir });
  const b = rig({ registryDir });
  try {
    await Promise.all([a.front.listening, b.front.listening]);
    await until(() => a.front.status().ready && b.front.status().ready);
    fs.writeFileSync(path.join(registryDir, 'gone.json'), JSON.stringify({ id: 'gone', pid: 2 ** 22 + 7, sessionId: 'dead', address: path.join(registryDir, 'none.sock') }));
    // A front whose control address failed to listen is not registered; its log names why (seen once on macOS CI).
    assert.equal(listFronts(registryDir).length, 3, `front logs: ${JSON.stringify([...a.logs, ...b.logs])}`);
    const before = [a.front.status().workerPid, b.front.status().workerPid];
    fs.writeFileSync(a.workerFile, workerSource('v3'));   // a's code moved; the restart picks it up
    const results = await reachFronts({ dir: registryDir, timeoutMs: 15000 });
    const live = results.filter((r) => r.reply);
    assert.equal(live.length, 2);
    for (const r of live) assert.ok(!before.includes(r.reply.workerPid), 'each front runs a new worker');
    assert.equal(live.find((r) => r.entry.sessionId === a.front.status().sessionId).reply.hash, codeHash(a.workerFile));
    assert.match(describe(live[0]), /: worker \d+ code [0-9a-f]{12} declaration session-bridge=1001$/);
    assert.ok(results.find((r) => r.entry.sessionId === 'dead').stale);
    assert.equal(listFronts(registryDir).length, 2, 'the stale entry is removed');
    assert.match((await a.call()).content[0].text, /^v3 /);
    const one = await reachFronts({ dir: registryDir, session: b.front.status().sessionId, timeoutMs: 15000 });
    assert.equal(one.length, 1);
  } finally { a.front.stop(); b.front.stop(); }
  assert.equal(listFronts(registryDir).length, 0, 'a stopped front unregisters');
});

test('a worker that keeps failing is named with its cause and door, never tagged silently', async () => {
  const { out, front, call } = rig({ source: "process.stderr.write('boom: runtime venv missing\\n'); process.exit(7);\n" });
  try {
    await until(() => out.some((m) => m.method === 'notifications/claude/channel'), 15000);
    const note = out.find((m) => m.method === 'notifications/claude/channel').params;
    assert.match(note.content, /keeps failing/);
    assert.match(note.content, /exited 7 before it was ready: boom: runtime venv missing/);
    assert.match(note.content, /channel-fronts\.mjs restart --session s-/);
    assert.equal(note.meta.user, 'session-bridge', 'a notice from the bridge itself, not a Telegram sender');
    assert.equal(out.filter((m) => m.method === 'notifications/claude/channel').length, 1, 'surfaced once per streak');
    assert.match((await call()).content[0].text, /bridge worker is restarting|Delivery unconfirmed/, 'a call while it fails is answered, not lost');
  } finally { front.stop(); }
});

test('two fronts in one process get distinct short control addresses, both register and both are reached', async () => {
  // A long registry dir (like a CI temp root) once truncated both sockets to one path on macOS.
  const registryDir = path.join(tempDir('sb-fronts-long-'), 'x'.repeat(80));
  const a = rig({ registryDir });
  const b = rig({ registryDir });
  try {
    await Promise.all([a.front.listening, b.front.listening]);
    await until(() => a.front.status().ready && b.front.status().ready);
    const entries = listFronts(registryDir);
    assert.equal(entries.length, 2, 'both fronts registered');
    assert.notEqual(entries[0].address, entries[1].address);
    for (const e of entries) {
      assert.ok(Buffer.byteLength(e.address) < 100, `short enough for any unix socket: ${e.address}`);
      assert.ok(await answers(e.address), 'a live listener answers');
    }
    const results = await reachFronts({ dir: registryDir, op: 'status', timeoutMs: 15000 });
    assert.equal(results.filter((r) => r.reply?.workerPid).length, 2, 'both reached');
  } finally { a.front.stop(); b.front.stop(); }
  assert.equal(await answers(controlAddress('nobody-0')), false, 'nothing answers on an address no front holds');
});
