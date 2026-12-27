import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { hold, keptBacklogs, LEASE_STALE_MS, outcomeOf, queueBacklog, senderLive, sendSpool, sessionPending, spool, spoolPending, waitingSessions } from './bridge-spool.mjs';
import { callHub } from './bridge-hook.js';
import { ClaudeAdapter } from '../bridge/claude-adapter.mjs';
import { tempDir } from '../shared/temp-dir.mjs';

// What must arrive (a prompt, a final, a notice that asks for the human) leaves the spool by
// delivery only; activity may expire (user rulings, docs/bridge.md "The spool").

const ROUTED = { ok: true, routed: true };
const UNROUTED = { ok: true, routed: false };

/** A runtime dir with a daemon's runtime file, and a clock only `sleep` moves. */
function rig() {
  const root = tempDir('bh-spool-');
  fs.writeFileSync(path.join(root, 'runtime.json'), '{}');
  const clock = { t: 0 };
  const run = (send, over = {}) => sendSpool({ root, send, now: () => clock.t, sleep: async (ms) => { clock.t += ms; }, lifetimeMs: 60_000, lingerMs: 0, alive: () => true, ...over });
  return { root, clock, run, heldFile: path.join(root, 'spool.held.jsonl') };
}
const files = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
const logOf = (root) => files(path.join(root, 'spool')).find((f) => f.endsWith('log.jsonl'));
const bytes = (root) => files(path.join(root, 'spool')).reduce((n, f) => n + fs.statSync(f).size, 0);
const say = (sessionId, text, over = {}) => ({ sessionId, claudePid: 10, kind: 'prompt', text, ...over });
const task = (sessionId, t) => ({ sessionId, claudePid: 10, kind: 'activity', state: 'running', task: t });

test('delivery is the only way out: 1,500 entries older than a day all reach the daemon, in order', async () => {
  const { root, clock, run } = rig();
  const old = Date.now() - 2 * 86400000;
  spool(say('s', 'm0'), { root, now: old });
  fs.appendFileSync(logOf(root), Array.from({ length: 1499 }, (_, i) => JSON.stringify({ at: old + i, call: say('s', `m${i + 1}`) }) + '\n').join(''));
  const sent = [];
  await run(async (c) => { if (clock.t < 1000) return null; sent.push(c.text); return ROUTED; }, { lifetimeMs: 600_000 });
  assert.deepEqual(sent, Array.from({ length: 1500 }, (_, i) => `m${i}`), 'every entry, however old, once the daemon is up, in order');
  assert.equal(spoolPending({ root }), false, 'only now is the spool empty');
});

test('a daemon that never acks, or never routes, keeps every entry; only a routed ack releases one', async () => {
  const { root, run, heldFile } = rig();
  for (let i = 0; i < 5; i++) spool(say('s', `k${i}`), { root });
  const answers = [null, {}, { ok: false }, { error: { code: -32001, message: 'unauthorized' } }, { routed: true }, UNROUTED];
  let n = 0;
  await run(async (c) => { assert.equal(c.text, 'k0', 'nothing passes the first'); return answers[n++ % answers.length]; });
  assert.ok(n >= answers.length, `PLANTED CONTROL: every answer short of a routed ack was tried (${n} tries)`);
  assert.equal(fs.existsSync(heldFile), false, 'no answer short of a refusal holds an entry');
  const sent = [];
  await run(async (c) => { sent.push(c.text); return ROUTED; });
  assert.deepEqual(sent, ['k0', 'k1', 'k2', 'k3', 'k4'], 'nothing left the spool');
  assert.deepEqual([{ ok: true }, { ...UNROUTED, nested: true }, UNROUTED, { error: { code: -32602 } }, null].map(outcomeOf), ['delivered', 'delivered', 'unrouted', 'refused', 'retry']);
});

test('a session that waits: its activity does not grow the spool, and its prompts, answers and notices all wait', async () => {
  const { root, run } = rig();
  spool(say('s', 'question'), { root, now: 1 });
  const before = bytes(root);
  for (let i = 0; i < 2000; i++) spool({ sessionId: 's', claudePid: 10, kind: 'activity', state: 'running' }, { root, now: 2 + i });
  for (let i = 0; i < 30; i++) {
    const at = 3000 + i * 3;
    spool(task('s', { op: 'start', id: `t${i}`, kind: 'shell', label: 'npm test', background: false }), { root, now: at + 1 });
    spool(task('s', { op: 'end', id: `t${i}`, status: 'completed' }), { root, now: at + 2 });
  }
  assert.equal(bytes(root), before, '2,060 activity records of a waiting session left nothing');
  spool({ sessionId: 's', claudePid: 10, kind: 'activity', state: 'waiting-approval', text: 'Claude needs your permission' }, { root, now: 9000 });
  spool(say('s', undefined, { kind: 'final', texts: ['answer'] }), { root, now: 9001 });
  const sent = [];
  await run(async (c) => { sent.push(c.text ?? c.texts[0]); return ROUTED; });
  assert.deepEqual(sent, ['question', 'Claude needs your permission', 'answer'], 'an approval it asks for is no expiring activity');
});

test('tasks: what the board still needs waits — an open start, the end of one it knows, a monitor — and a turn end settles the rest', async () => {
  const { root, run } = rig();
  const start = (id, over = {}) => ({ op: 'start', id, kind: 'shell', label: id, background: false, ...over });
  const at = Date.now();
  spool(task('s', start('early')), { root, now: at });
  spool(task('s', start('monitor', { kind: 'monitor', background: true, timeoutMs: 600_000 })), { root, now: at });
  spool(task('s', start('expired', { kind: 'monitor', background: true, timeoutMs: 1 })), { root, now: at });
  spool(say('s', undefined, { kind: 'final', texts: ['done'], background: [] }), { root, now: at + 100 });
  spool(task('s', start('open')), { root, now: at + 200 });
  spool(task('s', start('moved')), { root, now: at + 200 });
  spool(task('s', { op: 'background', id: 'moved' }), { root, now: at + 201 });
  spool(task('s', { op: 'end', id: 'known', status: 'completed' }), { root, now: at + 200 });
  spool(task('s', { op: 'end', id: 'swapped', status: 'completed' }), { root, now: at + 200 });   // async hooks: its end came first
  spool(task('s', start('swapped')), { root, now: at + 199 });
  const sent = [];
  await run(async (c) => { sent.push(c); return ROUTED; });
  assert.equal(sent[0].kind, 'final', 'the turn end first, then what began after it');
  assert.deepEqual(sent.slice(1).map((c) => `${c.task.op} ${c.task.id}`).sort(), ['end known', 'start monitor', 'start moved', 'start open']);
  assert.equal(sent.find((c) => c.task?.id === 'moved').task.background, true);
  assert.equal(spoolPending({ root }), false);
});

test('prompts and answers survive a sender that dies: the next one carries on where the acks stopped', async () => {
  const { root, clock, run } = rig();
  for (let i = 0; i < 6; i++) spool(say('s', `m${i}`, i % 2 ? { kind: 'final' } : {}), { root, now: i });
  const sent = [];
  await assert.rejects(run(async (c) => { if (sent.length === 3) throw new Error('killed'); sent.push(c.text); return ROUTED; }), /killed/);
  spool(say('s', 'm6'), { root, now: 6 });
  // A sender killed outright leaves its lease: it goes stale, then the next one takes it over.
  const lease = path.join(root, 'spool.lease');
  fs.writeFileSync(lease, '1');
  await run(async (c) => { sent.push(c.text); return ROUTED; });
  assert.equal(sent.length, 3, 'a fresh lease: another sender runs');
  const old = new Date(Date.now() - LEASE_STALE_MS - 1000);
  fs.utimesSync(lease, old, old);
  clock.t = 0;
  await run(async (c) => { sent.push(c.text); return ROUTED; });
  assert.deepEqual(sent, ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6'], 'none lost, none twice');
});

/** Count what `fn` reads and writes through fs (appendFileSync writes through writeFileSync), and the largest single write. */
async function io(fn) {
  const real = { readSync: fs.readSync, readFileSync: fs.readFileSync, writeFileSync: fs.writeFileSync };
  const n = { read: 0, written: 0, largest: 0 };
  const wrote = (d) => { const b = Buffer.byteLength(String(d)); n.written += b; n.largest = Math.max(n.largest, b); };
  fs.readSync = (...a) => { const r = real.readSync(...a); n.read += r; return r; };
  fs.readFileSync = (...a) => { const r = real.readFileSync(...a); n.read += r.length; return r; };
  fs.writeFileSync = (f, d, ...a) => { wrote(d); return real.writeFileSync(f, d, ...a); };
  try { await fn(); } finally { Object.assign(fs, real); }
  return n;
}

test('a large backlog is appended to and read from an offset, never rewritten whole', async () => {
  const { root, run } = rig();
  const text = 'x'.repeat(1000);
  const lines = (n, from = 0) => Array.from({ length: n }, (_, i) => JSON.stringify({ at: from + i, call: say('s', text) })).join('\n') + '\n';
  spool(say('s', text), { root, now: 0 });
  const log = logOf(root);
  fs.appendFileSync(log, lines(20_000));   // 20 MB waiting
  const size = fs.statSync(log).size;
  const head = fs.readFileSync(log).subarray(0, 100_000);

  let tries = 0;
  const waiting = await io(() => run(async () => { tries++; return UNROUTED; }));
  assert.ok(tries > 5, `PLANTED CONTROL: ${tries} passes over the waiting session`);
  assert.ok(waiting.read / tries < 20_000, `a pass read ${Math.round(waiting.read / tries)} bytes of a backlog of ${size}`);
  assert.ok(waiting.written < 10_000, `${waiting.written} bytes written while nothing was delivered`);

  const added = await io(async () => { spool(say('s', text), { root, now: 1 }); });
  assert.ok(added.read < 1000 && added.written < 2000, `one more line cost ${added.read} read, ${added.written} written`);

  let sent = 0;
  const flow = await io(() => run(async () => (++sent > 1000 ? UNROUTED : ROUTED)));
  assert.ok(flow.read < 1000 * 20_000 && flow.largest < 1000, `1,000 deliveries read ${flow.read} bytes; the largest write was ${flow.largest}`);
  assert.ok(fs.statSync(log).size >= size, 'the log is only appended to');
  assert.ok(fs.readFileSync(log).subarray(0, 100_000).equals(head), 'and what stands in it is not touched');
});

test('a call waiting for its channel survives past 30 s and is delivered once the session is routable', async () => {
  const { root, clock, run } = rig();
  const a = new ClaudeAdapter();
  const port = await a.listen(0);
  const runtimeFile = path.join(root, 'runtime.json');
  fs.writeFileSync(runtimeFile, JSON.stringify({ port, token: a.token }));
  const prompts = [];
  a.on('prompt', (e) => prompts.push([e.id, e.text]));
  let ch = null, seenAt31 = null;
  const register = () => new Promise((resolve) => {
    ch = net.connect({ host: '127.0.0.1', port }, () => ch.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'register', params: { token: a.token, sessionId: 'boot', cwd: '/repo', claudePid: 4242 } }) + '\n'));
    ch.on('data', () => resolve());
  });
  try {
    // Its claude process is named (CLAUDE_PID) but no channel is registered under it yet.
    spool(say('cleared', 'typed early', { claudePid: 4242 }), { root });
    const sleep = async (ms) => { clock.t += ms; if (clock.t > 31_000 && !ch) { seenAt31 = [...prompts]; await register(); } };
    await run((c) => callHub('mirror', c, { runtimeFile }), { sleep, lifetimeMs: 120_000 });
    assert.deepEqual(seenAt31, [], 'PLANTED CONTROL: nothing routed in the first 31 s');
    assert.deepEqual(prompts, [['boot', 'typed early']], 'delivered once its channel registered');
    assert.equal(spoolPending({ root }), false);
  } finally { ch?.destroy(); await a.close(); }
});

test('one session waiting for its channel never blocks another; a session whose process exited unrouted is held', async () => {
  const { root, run, heldFile } = rig();
  spool(say('waiting', 'w1'), { root, now: 1 });
  spool(say('live', 'l1', { claudePid: 20 }), { root, now: 2 });
  spool(say('waiting', 'w2', { kind: 'final' }), { root, now: 3 });
  spool(say('gone', 'g1', { kind: 'final', claudePid: 30 }), { root, now: 4 });
  spool({ ...task('gone', { op: 'start', id: 't', kind: 'shell', label: '' }), claudePid: 30 }, { root, now: 5 });
  spool(say('live', 'l2', { kind: 'final', claudePid: 20 }), { root, now: 6 });
  const sent = [];
  await run(async (c) => { sent.push(c.text); return c.sessionId === 'live' ? ROUTED : UNROUTED; }, { lifetimeMs: 3000, alive: (pid) => pid !== 30 });
  assert.deepEqual(sent.filter((t) => /^l/.test(t)), ['l1', 'l2'], 'the others flow, in order');
  assert.ok(!sent.includes('w2'), 'a waiting session\'s later call is not tried behind its first');
  assert.match(fs.readFileSync(heldFile, 'utf8'), /"g1"/, 'an exited process\'s unroutable answer is held, not dropped');
  assert.equal(fs.readFileSync(heldFile, 'utf8').trim().split('\n').length, 1, 'its activity is not');
  const [w, ...rest] = waitingSessions({ root });
  assert.deepEqual([w.sessionId, w.waits, w.since, rest.length], ['waiting', 'unrouted', 1, 0], 'who waits, why and since when');
});

test('an entry the daemon refuses, or a torn line, is held, never dropped; the rest flows on, marked as replays', async () => {
  const { root, run, heldFile } = rig();
  spool(say('s', 'a'), { root, now: 1 });
  spool(say('s', 'refused', { kind: 'bogus' }), { root, now: 2 });
  const log = logOf(root);
  fs.appendFileSync(log, '{"at":3,"call":{"kind":"fin\n');
  spool(say('s', 'b'.repeat(20_000)), { root, now: 4 });
  fs.appendFileSync(log, '{"at":5,"call":{"kind":"cut');   // and one whose writer died before its newline
  const sent = [];
  const send = async (c) => (c.kind === 'bogus' ? { error: { code: -32602, message: 'bad kind' } } : (sent.push(c), ROUTED));
  await run(send, { lifetimeMs: 3000 });
  assert.equal(fs.readFileSync(heldFile, 'utf8').includes('"cut'), false, 'a line still being written is waited for');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(log, old, old);
  await run(send, { lifetimeMs: 120_000 });
  assert.deepEqual(sent.map((c) => [c.text[0], c.text.length, c.replay]), [['a', 1, true], ['b', 20_000, true]]);
  const held = fs.readFileSync(heldFile, 'utf8');
  assert.match(held, /"refused"[^\n]*\n[^\n]*"kind":"fin\n[^\n]*"kind":"cut\n$/, 'the refused entry and both torn lines are kept, raw');
  assert.equal(spoolPending({ root }), false);
});

test('a delivered session is removed once its claude process is gone, never while a hook may append to it', async () => {
  const { root, run } = rig();
  for (const [id, claudePid] of [['alive', 1], ['exited', 2]]) spool(say(id, 'x', { claudePid }), { root });
  await run(async () => ROUTED);
  const old = new Date(Date.now() - 3600_000);
  for (const f of files(path.join(root, 'spool'))) { fs.utimesSync(f, old, old); fs.utimesSync(path.dirname(f), old, old); }
  await run(async () => ROUTED, { alive: (pid) => pid === 1 });
  assert.equal(fs.readdirSync(path.join(root, 'spool')).length, 1);
  assert.equal(sessionPending('alive', { root }), false);
  spool(say('alive', 'y', { claudePid: 1 }), { root });
  const sent = [];
  await run(async (c) => { sent.push(c.text); return ROUTED; });
  assert.deepEqual(sent, ['y'], 'the offset still stands');
});

test('a kept backlog: its prompts, answers and notices are queued once, behind what waits; its activity stays behind', async () => {
  const { root, run } = rig();
  const file = path.join(root, 'spool.backlog-1.jsonl');
  const line = (at, call) => JSON.stringify({ at, call }) + '\n';
  fs.writeFileSync(file, line(1, say('a', 'p')) + line(2, task('a', { op: 'end', id: 't', status: 'completed' })) + line(3, say('b', 'f', { kind: 'final' })) +
    line(4, { sessionId: 'a', kind: 'activity', state: 'waiting-input', text: 'n' }) + '{"at":5,"ca\n');
  hold([line(5, say('a', 'h')).trim()], { root });
  spool(say('a', 'newer'), { root, now: 9 });
  assert.deepEqual(keptBacklogs({ root }), [file]);
  assert.deepEqual(queueBacklog(file, { root, dryRun: true }), { queued: 3, activity: 1, damaged: 1, sessions: 2 });
  assert.equal(fs.existsSync(file), true, 'a dry run only counts');
  assert.deepEqual(queueBacklog(file, { root }), { queued: 3, activity: 1, damaged: 1, sessions: 2 });
  assert.deepEqual(keptBacklogs({ root }), [], 'renamed: never queued twice');
  const sent = [];
  await run(async (c) => { sent.push(c.text); return ROUTED; });
  assert.deepEqual(sent.filter((t) => t !== 'f'), ['newer', 'p', 'n']);
  assert.ok(sent.includes('f'));
});

test('one sender at a time: a fresh lease is live, one nobody renews is not', () => {
  const { root } = rig();
  assert.equal(senderLive({ root }), false, 'PLANTED CONTROL: no sender runs');
  fs.writeFileSync(path.join(root, 'spool.lease'), '1');
  assert.equal(senderLive({ root }), true);
  assert.equal(senderLive({ root, now: Date.now() + LEASE_STALE_MS + 1000 }), false);
});
