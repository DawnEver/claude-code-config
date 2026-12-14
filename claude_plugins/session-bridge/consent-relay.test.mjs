// The consent relay over the session bridge (dev_lab.ops.consent.relay): only a declared six-digit message reaches
// the relay, the agent sees a note instead of the code, and a waiting grant of this session is told once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { createChannelServer, startChannel } from './channel.mjs';
import { isCode, dropCode, readRelayDir, waitingText, watchWaiting, RELAY_DOOR } from './consent-relay.mjs';
import { tempDir } from '../../scripts/shared/temp-dir.mjs';

const DECL = { 'session-bridge': '1001' };
const codeOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'code.json'), 'utf8'));
const relay = () => tempDir('consent-relay-');

test('only six digits and nothing else is a code', () => {
  for (const t of ['123456', ' 123456\n']) assert.ok(isCode(t), t);
  for (const t of ['12345', '1234567', 'code 123456', '12 3456', '', undefined]) assert.ok(!isCode(t), String(t));
});

test('a declared six-digit message goes to the relay and the agent sees only a note', () => {
  const dir = relay();
  const out = [];
  const server = createChannelServer({ write: (m) => out.push(m), link: {}, declared: () => DECL, relay: () => dir });
  server.inbound({ text: '424242', user: 'u', userId: '1001' });
  assert.equal(codeOf(dir).code, '424242');
  assert.ok(Math.abs(codeOf(dir).at - Date.now() / 1000) < 5, 'stamped in epoch seconds');
  assert.equal(out.length, 1);
  assert.ok(!out[0].params.content.includes('424242'), 'the code never reaches the transcript');
  assert.equal(out[0].params.meta.declared, 'true');
});

test('an undeclared sender, a username equal to the id, or no relay never writes a code', () => {
  const dir = relay();
  const out = [];
  const server = createChannelServer({ write: (m) => out.push(m), link: {}, declared: () => DECL, relay: () => dir });
  server.inbound({ text: '424242', user: 'mallory', userId: '2002' });
  server.inbound({ text: '424242', user: '1001' });
  assert.ok(!fs.existsSync(path.join(dir, 'code.json')));
  assert.deepEqual(out.map((m) => [m.params.content, m.params.meta.declared]), [['424242', 'false'], ['424242', 'false']]);
  const off = createChannelServer({ write: (m) => out.push(m), link: {}, declared: () => DECL });
  off.inbound({ text: '424242', user: 'u', userId: '1001' });
  assert.equal(out[2].params.content, '424242', 'without a relay the code stays a plain declared message');
});

test('a waiting grant of this session is told once; another session\'s, or an expired one, never', async () => {
  const dir = relay();
  const told = [];
  const write = (w) => fs.writeFileSync(path.join(dir, 'waiting.json'), JSON.stringify(w));
  const now = () => 1_800_000_000_000;
  write({ who: 'consent grant', about: 'forge.merge #7', deadline: 1_800_000_600, session: 's1', pid: 1 });
  const stop = watchWaiting({ dir, sessionId: 's1', tell: (t) => told.push(t), every: 5, now });
  try {
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(told, ['Consent code wanted: consent grant is READY for forge.merge #7 -- reply here with the six digits within 600 s.']);
    write({ who: 'g', about: 'x', deadline: 1_800_000_600, session: 'other', pid: 2 });
    await new Promise((r) => setTimeout(r, 30));
    write({ who: 'g', about: 'x', deadline: 1_799_999_000, session: 's1', pid: 3 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(told.length, 1);
    write({ who: 'g', about: 'y', deadline: 1_800_000_300, session: '', pid: 4 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(told.length, 2, 'a grant that could not name its session is told');
  } finally { stop(); }
});

test('the channel learns the relay from its probes and watches it only as a main session', async () => {
  const dir = relay();
  const watched = [];
  const out = [];
  const base = { declaration: { channels: DECL, why: null }, table: new Map(), relay: { dir, why: null } };
  const ch = startChannel({ write: (m) => out.push(m), session: { sessionId: 'm1', cwd: '/repo' }, probe: async () => base,
    watch: (w) => watched.push(w), runtimeFile: path.join(dir, 'none.json'), ppid: 1 });
  try {
    await ch.ready;
    assert.equal(watched[0].dir, dir);
    assert.equal(watched[0].sessionId, 'm1');
    ch.inbound({ text: '123456', user: 'u', userId: '1001' });
    assert.equal(codeOf(dir).code, '123456');
  } finally { ch.link.stop(); }
  const nested = startChannel({ write: () => {}, session: { sessionId: 'n1', cwd: '/repo' }, probe: async () => base,
    watch: (w) => watched.push(w), env: { CLAUDE_PID: '999' }, runtimeFile: path.join(dir, 'none.json'), ppid: 1 });
  try { await nested.ready; assert.equal(watched.length, 1, 'a nested session never takes codes'); } finally { nested.link.stop(); }
});

test('the relay directory is read through the dev-lab door, failing closed', () => {
  const seen = [];
  const ok = readRelayDir({ python: 'py', run: (p, a) => (seen.push([p, a]), { status: 0, stdout: `${path.resolve('/r')}\n` }) });
  assert.deepEqual(seen[0], ['py', RELAY_DOOR]);
  assert.equal(ok.dir, path.resolve('/r'));
  assert.equal(readRelayDir({ run: () => ({ status: 2, stderr: 'no\nrefused' }) }).why, 'relay door failed: refused');
  assert.equal(readRelayDir({ run: () => ({ status: 0, stdout: 'relative' }) }).dir, null);
  assert.equal(readRelayDir({ run: () => ({ error: new Error('ENOENT') }) }).dir, null);
});

test('dropCode replaces an earlier code and the text names what waits', () => {
  const dir = relay();
  dropCode(dir, '111111', 1000);
  dropCode(dir, '222222', 2000);
  assert.deepEqual(codeOf(dir), { code: '222222', at: 2 });
  assert.match(waitingText({ who: 'w', about: '', deadline: 10 }, 4000), /\(unnamed request\).*within 6 s/);
});
