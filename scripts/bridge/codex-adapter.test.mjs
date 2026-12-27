import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CodexAdapter, CodexHomes, progressLine, probeDaemon, backlogSince, isMainSession, trackItem, execResume } from './codex-adapter.mjs';

/** Fake app-server behind the adapter's transport interface. */
function fakeAppServer({ loaded = ['t1'], threads = {}, beforeReply } = {}) {
  const calls = [];
  const responses = [];
  let onMsg, onClose;
  const t = {
    onOpen: (fn) => setImmediate(fn),
    onMessage: (fn) => { onMsg = fn; },
    onClose: (fn) => { onClose = fn; },
    send: (s) => {
      const m = JSON.parse(s);
      if (m.method === undefined) { responses.push(m); return; }
      calls.push(m);
      if (m.id === undefined) return;
      if (beforeReply?.(m, onMsg)) return;
      const spec = threads[m.params?.threadId];
      // A fresh thread: resume AND read both fail until the rollout exists (real Codex behavior).
      const resumeFails = m.method === 'thread/resume' && spec?.error && (spec.failTimes ?? Infinity) > 0;
      const readFails = m.method === 'thread/read' && spec?.readFails && (spec.failTimes ?? Infinity) > 0;
      const fail = (resumeFails || readFails) && spec.error;
      if (resumeFails && spec.failTimes !== undefined) spec.failTimes--;
      if (fail) { setImmediate(() => onMsg(JSON.stringify({ id: m.id, error: { code: -32600, message: fail } }))); return; }
      const all = threads[m.params?.threadId]?.turns ?? [];
      const at = all.length - 1 - Number(m.params?.cursor ?? 0);   // newest first, one per page
      const result = {
        initialize: { userAgent: 'fake' },
        'thread/loaded/list': { data: loaded, nextCursor: null },
        'thread/resume': { thread: threads[m.params?.threadId] ? { source: 'cli', ...threads[m.params?.threadId], ...(m.params.excludeTurns ? { turns: [] } : {}) } : { id: m.params?.threadId, source: 'cli', cwd: '/w', ephemeral: false, gitInfo: { branch: 'feat/x' }, turns: [] } },
        'thread/turns/list': { data: all[at] ? [{ ...all[at], itemsView: m.params?.itemsView, ...(m.params?.itemsView === 'notLoaded' ? { items: [] } : {}) }] : [],
          nextCursor: at > 0 ? String(all.length - at) : null },
        'thread/read': { thread: { id: m.params?.threadId, ephemeral: spec?.ephemeral ?? false, status: spec?.status ?? { type: 'idle' }, updatedAt: spec?.updatedAt ?? 0 } },
        'thread/unsubscribe': { status: 'unsubscribed' },
        'turn/start': { turn: { id: 'turnA' } },
        'turn/steer': { turnId: 'turnA' },
        'turn/interrupt': {},
        'account/read': { account: { type: 'chatgpt', email: 'c@example.com', planType: 'plus' } },
        'account/rateLimits/read': { rateLimitResetCredits: { availableCount: 1, credits: null }, rateLimits: { limitId: 'codex', primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 9 } } },
      }[m.method];
      setImmediate(() => onMsg(JSON.stringify({ id: m.id, result })));
    },
    close: () => onClose?.(),
  };
  return {
    transport: t, calls, responses,
    push: (method, params) => onMsg(JSON.stringify({ method, params })),
    request: (id, method, params) => onMsg(JSON.stringify({ id, method, params })),
    setLoaded: (l) => { loaded = l; },
  };
}

const tick = () => new Promise((r) => setImmediate(r));

test('local observation runs without a shared daemon and never starts a parallel native turn', async () => {
  const local = new EventEmitter();
  local.has = id => id === 'local';
  local.statusSnapshot = () => ({ state: 'unknown', observationOnly: true });
  local.controlError = () => new Error('observation-only: use local TUI; stop before codc resume local');
  local.refresh = async excluded => {
    assert.deepEqual([...excluded], []);
    local.emit('up', { id: 'local', cwd: '/work', backlog: [] });
  };
  const a = new CodexAdapter({ probe: async () => null, localObserver: local });
  const ups = [];
  a.on('up', e => ups.push(e));
  assert.equal(await a.start(), false);
  await a.refresh();
  assert.equal(ups[0].id, 'local');
  assert.equal(a.statusSnapshot('local').observationOnly, true);
  await assert.rejects(a.inject('local', 'go'), /stop before codc resume/);
  await assert.rejects(a.interrupt('local'), /observation-only/);
  assert.equal(a.rpc, null);
});

test('all loaded IDs stay excluded from local discovery, also during an RPC outage', async () => {
  const local = new EventEmitter();
  const excluded = [];
  local.refresh = async ids => excluded.push([...ids]);
  const srv = fakeAppServer({ loaded: ['main', 'ephemeral'], threads: { ephemeral: { ephemeral: true } } });
  const a = new CodexAdapter({ connect: () => srv.transport, probe: async () => ({}), localObserver: local });
  await a.start(); await a.refresh();
  srv.transport.close();
  await a.refresh();
  assert.deepEqual(excluded, [['main', 'ephemeral'], ['main', 'ephemeral']]);
});

test('disconnect during quota refresh cannot dereference a cleared RPC peer', async () => {
  const srv = fakeAppServer();
  const send = srv.transport.send;
  srv.transport.send = s => {
    if (JSON.parse(s).method === 'account/read') { srv.transport.close(); return; }
    send(s);
  };
  const a = new CodexAdapter({ connect: () => srv.transport, probe: async () => ({}) });
  await a.start();
  await assert.doesNotReject(a.refresh());
  assert.equal(a.rpc, null);
});

test('a shared thread born during local scanning is immediately excluded and refreshes native status', async () => {
  const local = new EventEmitter();
  let scan;
  local.refresh = async ids => { scan = ids; };
  const srv = fakeAppServer({ loaded: [] });
  const a = new CodexAdapter({ connect: () => srv.transport, probe: async () => ({}), localObserver: local });
  const statuses = [];
  a.on('status', e => statuses.push(e.id));
  await a.start(); await a.refresh();
  srv.push('thread/started', { thread: { id: 'new', source: 'vscode' } });
  assert.equal(scan.has('new'), true, 'the exclusion Set stays live while filesystem reads await');
  await tick(); await tick();
  assert.ok(statuses.includes('new'), 'takeover updates an existing observation-only card');
  a.stop();
});

async function started(opts) {
  const srv = fakeAppServer(opts);
  const a = new CodexAdapter({ connect: () => srv.transport, probe: async () => ({ status: 'running' }) });
  const ups = [];
  a.on('up', (s) => ups.push(s));
  assert.equal(await a.start(), true);
  await a.refresh();
  return { a, srv, ups };
}

test('start() returns false when the daemon probe fails, without connecting', async () => {
  let connected = false;
  const a = new CodexAdapter({ connect: () => { connected = true; }, probe: async () => null });
  assert.equal(await a.start(), false);
  assert.equal(connected, false);
});

test('handshake then subscribe every loaded thread via thread/resume', async () => {
  const { srv, ups } = await started();
  assert.deepEqual(srv.calls.map((c) => c.method), ['initialize', 'initialized', 'account/read', 'account/rateLimits/read', 'thread/loaded/list', 'thread/resume', 'thread/turns/list']);
  assert.deepEqual(ups, [{ id: 't1', cwd: '/w', branch: 'feat/x', provider: null, name: null, backlog: [] }]);
});

test('account quota: read on refresh, replaced by pushes for the codex bucket only', async () => {
  const { a, srv } = await started();
  assert.equal(a.quota.limits.primary.usedPercent, 20);
  assert.deepEqual(a.account, { email: 'c@example.com', plan: 'plus' });
  assert.equal(a.quota.resetCredits.availableCount, 1);
  srv.push('account/rateLimits/updated', { rateLimits: { limitId: 'other', primary: { usedPercent: 99 } } });
  assert.equal(a.quota.limits.primary.usedPercent, 20);
  srv.push('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 9 } } });
  assert.equal(a.quota.limits.primary.usedPercent, 30);
  srv.push('account/rateLimits/updated', { rateLimits: { secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 9 }, primary: null } });
  assert.deepEqual([a.quota.limits.primary.usedPercent, a.quota.limits.secondary.usedPercent], [30, 7], 'a partial push keeps the other window');
  await a.refresh();
  assert.equal(srv.calls.filter((c) => c.method === 'account/rateLimits/read').length, 1, 'not re-read within 5 minutes');
});

test('a thread on a non-OpenAI model provider (cods) carries it; OpenAI is the subscription', async () => {
  const th = (id, modelProvider) => ({ id, cwd: '/w', ephemeral: false, modelProvider, turns: [], status: { type: 'idle' }, updatedAt: Date.now() / 1000 });
  const { ups } = await started({ loaded: ['t1', 't2'], threads: { t1: th('t1', 'deepseek'), t2: th('t2', 'openai') } });
  assert.deepEqual(ups.map((u) => [u.id, u.provider]).sort(), [['t1', 'deepseek'], ['t2', null]]);
});

test('status follows Codex\'s own thread status, not the adapter\'s turn bookkeeping', async () => {
  const { a, srv } = await started({ threads: { t1: { id: 't1', cwd: '/w', ephemeral: false, gitInfo: { branch: 'main' }, turns: [], status: { type: 'idle' }, updatedAt: Date.now() / 1000 } } });
  const statuses = [];
  a.on('status', (e) => statuses.push(e.id));
  srv.push('turn/started', { threadId: 't1', turn: { id: 'T' } });   // a turn whose end is never seen
  srv.push('thread/status/changed', { threadId: 't1', status: { type: 'idle' } });
  assert.equal(a.statusSnapshot('t1').state, 'idle', 'native idle wins over a stale turn record');
  srv.push('thread/status/changed', { threadId: 't1', status: { type: 'active', activeFlags: ['waitingOnApproval'] } });
  assert.equal(a.statusSnapshot('t1').state, 'waiting-approval');
  srv.push('thread/status/changed', { threadId: 't1', status: { type: 'active', activeFlags: [] } });
  assert.equal(a.statusSnapshot('t1').state, 'running');
  assert.ok(statuses.length >= 3);
});

test('ephemeral threads are skipped; unloaded threads go down on refresh', async () => {
  const { a, srv, ups } = await started({ loaded: ['t1', 'e1'], threads: { e1: { id: 'e1', ephemeral: true } } });
  assert.deepEqual(ups.map((u) => u.id), ['t1']);
  const downs = [];
  a.on('down', (d) => downs.push(d.id));
  srv.setLoaded([]);
  await a.refresh();
  assert.deepEqual(downs, ['t1']);
});

/** An adapter on a settable clock, attached and refreshed once. */
async function clocked(opts, extra = {}) {
  const srv = fakeAppServer(opts);
  const clock = { t: 1_000_000 };
  const a = new CodexAdapter({ connect: () => srv.transport, probe: async () => ({ status: 'running' }), now: () => clock.t, ...extra });
  const ev = [];
  for (const k of ['up', 'down', 'final', 'prompt']) a.on(k, (e) => ev.push([k, e.id, e.text ?? null]));
  await a.start();
  await a.refresh();
  return { a, srv, clock, ev };
}

test('the account is re-read on its own clock, though quota pushes keep the quota fresh', async () => {
  let email = 'old@example.com';
  const beforeReply = (m, onMsg) => {
    if (m.method !== 'account/read') return false;
    setImmediate(() => onMsg(JSON.stringify({ id: m.id, result: { account: { type: 'chatgpt', email, planType: 'pro' } } })));
    return true;
  };
  const { a, srv, clock } = await clocked({ beforeReply });
  const reads = (method) => srv.calls.filter((c) => c.method === method).length;
  assert.equal(a.account.email, 'old@example.com');
  email = 'new@example.com';
  clock.t += 6 * 60000;
  srv.push('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 9 } } });
  await a.refresh();
  assert.equal(a.account.email, 'new@example.com', 'a quota push does not hide a login change');
  assert.equal(reads('account/rateLimits/read'), 2, 'a changed account re-reads its quota, so the new account is recorded');
  await a.refresh();
  assert.equal(reads('account/read'), 2, 'not re-read within 5 minutes');
});

test('a thread in systemError is released: down, and up again once it is used', async () => {
  const threads = { t1: { id: 't1', cwd: '/w', ephemeral: false, turns: [], status: { type: 'idle' }, updatedAt: 1000 } };
  const { a, srv, ev } = await clocked({ threads });
  srv.push('thread/status/changed', { threadId: 't1', status: { type: 'systemError' } });
  await tick();
  assert.deepEqual(ev, [['up', 't1', null], ['down', 't1', null]]);
  assert.ok(srv.calls.some((c) => c.method === 'thread/unsubscribe' && c.params.threadId === 't1'), 'the bridge lets go of it');
  threads.t1.status = { type: 'systemError' };
  await a.refresh();
  assert.equal(ev.length, 2, 'still broken and unused: stays released');
  threads.t1.status = { type: 'active' };
  await a.refresh();
  assert.deepEqual(ev.at(-1), ['up', 't1', null], 'used again: up');
});

test('presence is activity: quiet 10 min means down, used again means up with what ran meanwhile', async () => {
  const threads = { t1: { id: 't1', cwd: '/w', ephemeral: false, turns: [], status: { type: 'idle' }, updatedAt: 1000 } };
  const { a, srv, clock, ev } = await clocked({ threads });
  clock.t += 9 * 60000;
  await a.refresh();
  assert.deepEqual(ev, [['up', 't1', null]], 'not before 10 min quiet');
  clock.t += 60000;
  await a.refresh();
  assert.deepEqual(ev, [['up', 't1', null], ['down', 't1', null]]);
  assert.equal(srv.calls.filter((c) => c.method === 'thread/unsubscribe').length, 1);
  // Still loaded (Codex never unloads it) and quiet for hours: stays down, never re-subscribed.
  for (let i = 0; i < 8; i++) { clock.t += 30 * 60000; await a.refresh(); }
  assert.equal(srv.calls.filter((c) => c.method === 'thread/resume').length, 1);
  // Someone works in it: up, with the turn that ran while it was released.
  threads.t1.updatedAt = clock.t / 1000;
  threads.t1.status = { type: 'idle' };
  threads.t1.turns = [{ id: 'T9', startedAt: clock.t / 1000 - 1, status: 'completed', items: [{ type: 'agentMessage', id: 'm', text: 'done' }] }];
  const ups = [];
  a.on('up', (u) => ups.push(u));
  await a.refresh();
  assert.equal(ups.length, 1);
  assert.deepEqual(ups[0].backlog.map((b) => [b.kind, b.text]), [['final', 'done']]);
});

test('a thread already quiet when first seen is not a presence: never up', async () => {
  const threads = { t1: { id: 't1', cwd: '/w', ephemeral: false, turns: [], status: { type: 'idle' }, updatedAt: 1 } };
  const { ev } = await clocked({ threads });
  assert.deepEqual(ev, []);
});

test('deltas aggregate; final message is emitted on turn/completed; progress per item', async () => {
  const { a, srv } = await started();
  const finals = [], progress = [];
  a.on('final', (f) => finals.push(f));
  a.on('progress', (p) => progress.push(p.text));
  srv.push('turn/started', { threadId: 't1', turn: { id: 'turnA' } });
  assert.match(a.status('t1'), /in progress/);
  srv.push('item/agentMessage/delta', { threadId: 't1', turnId: 'turnA', itemId: 'i1', delta: 'Hel' }); // spelling-ignore-line: a streamed fragment of Hello
  srv.push('item/agentMessage/delta', { threadId: 't1', turnId: 'turnA', itemId: 'i1', delta: 'lo' });
  srv.push('item/completed', { threadId: 't1', turnId: 'turnA', item: { type: 'commandExecution', id: 'c', command: 'npm test', exitCode: 0 } });
  srv.push('turn/completed', { threadId: 't1', turn: { id: 'turnA', status: 'completed' } });
  assert.deepEqual(progress, []);
  assert.deepEqual(finals, [{ id: 't1', turnId: 'turnA', status: 'completed', text: 'Hello' }]);
  assert.equal(a.status('t1'), 'idle');
});

test('a long history is never asked for: a resume carries no turns, and only the turns since then are read', async () => {
  const turn = (i, status = 'completed') => ({ id: `T${i}`, startedAt: i, status, items: [{ type: 'agentMessage', id: `m${i}`, text: `a${i}` }] });
  const threads = { t1: { id: 't1', cwd: '/w', ephemeral: false, turns: Array.from({ length: 500 }, (_, i) => turn(i + 1)), status: { type: 'idle' }, updatedAt: 1000 } };
  const { a, srv, clock } = await clocked({ threads });
  const resume = srv.calls.find((c) => c.method === 'thread/resume');
  assert.equal(resume.params.excludeTurns, true);
  const read = () => srv.calls.filter((c) => c.method === 'thread/turns/list' && c.params.itemsView === 'full').length;
  assert.equal(read(), 0, 'turns from before the bridge connected are not read');
  clock.t += 10 * 60000;
  await a.refresh();   // quiet: released
  const s = clock.t / 1000;
  threads.t1.turns.push(turn(s + 1), turn(s + 2), turn(s + 3, 'inProgress'));
  threads.t1.updatedAt = s + 3;
  clock.t += 5000;
  const ups = [];
  a.on('up', (u) => ups.push(u));
  await a.refresh();
  assert.deepEqual(ups[0].backlog.map((b) => b.text), [`a${s + 1}`, `a${s + 2}`], 'every turn since it went quiet, oldest first');
  assert.equal(read(), 3);
  assert.match(a.status('t1'), /in progress/);
});

test('a turn too large to arrive comes as its summary, once; events meanwhile follow the up in order', async () => {
  let srv;
  const asked = [];
  const beforeReply = (m, onMsg) => {
    if (m.method !== 'thread/turns/list') return false;
    asked.push(m.params.itemsView);
    if (m.params.itemsView === 'full') {
      srv.push('turn/completed', { threadId: 't1', turn: { id: 'T1', status: 'completed', items: [] } });
      setImmediate(() => onMsg(JSON.stringify({ id: m.id, error: { code: -32000, message: 'timed out' } })));
      return true;
    }
    return false;
  };
  srv = fakeAppServer({ beforeReply, threads: { t1: { id: 't1', cwd: '/w', ephemeral: false, status: { type: 'active' }, turns: [
    { id: 'T1', startedAt: 1, status: 'inProgress', items: [{ type: 'agentMessage', id: 'm', text: 'so far' }] }] } } });
  const a = new CodexAdapter({ connect: () => srv.transport, probe: async () => ({ status: 'running' }) });
  const ev = [];
  a.on('up', (e) => ev.push(['up', e.id]));
  a.on('final', (e) => ev.push(['final', e.text]));
  await a.start();
  await a.refresh();
  await a.refresh();
  assert.deepEqual(asked, ['notLoaded', 'full', 'summary'], 'subscribed once, not asked again at the next poll');
  assert.deepEqual(ev, [['up', 't1'], ['final', 'so far']], 'the end that came during the bring-up is not lost');
});

test('backlogSince replays only turns started after the bridge connected', () => {
  const turns = [
    { startedAt: 100, status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'old' }] }] },
    { id: 'T2', startedAt: 200, status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }, { type: 'agentMessage', text: 'Hello!' }] },
    { id: 'T3', startedAt: 201, status: 'inProgress', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'next' }] }] },
  ];
  assert.deepEqual(backlogSince(turns, 150_000), [
    { kind: 'prompt', text: 'hi', turnId: 'T2' }, { kind: 'final', text: 'Hello!', status: 'completed', turnId: 'T2' }, { kind: 'prompt', text: 'next', turnId: 'T3' }]);
  assert.deepEqual(backlogSince(turns, Infinity), []);
});

test('backlog keeps every message paragraph, commentary included, without duplicate items', () => {
  assert.equal(backlogSince([{ id: 't', startedAt: 2, status: 'completed', items: [
    { type: 'agentMessage', id: 'c', phase: 'commentary', text: 'I will inspect' },
    { type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'First paragraph' },
    { type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'First paragraph' },
    { type: 'agentMessage', id: 'b', phase: 'final_answer', text: 'Second paragraph' },
  ] }], 0)[0].text, 'I will inspect\n\nFirst paragraph\n\nSecond paragraph');
});

test('live commentary is delivered once before turn completion, not repeated in the final', async () => {
  const { a, srv } = await started(); const finals = [], messages = [];
  a.on('final', (f) => finals.push(f));
  a.on('message', (m) => messages.push(m));
  srv.push('turn/started', { threadId: 't1', turn: { id: 't' } });
  for (const item of [
    { type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'First paragraph' },
    { type: 'agentMessage', id: 'b', phase: 'final_answer', text: 'Second paragraph' },
    { type: 'agentMessage', id: 'b', phase: 'final_answer', text: 'Second paragraph' },
    { type: 'agentMessage', id: 'c', phase: 'commentary', text: 'working' },
    { type: 'agentMessage', id: 'c', phase: 'commentary', text: 'working' },
  ]) srv.push('item/completed', { threadId: 't1', turnId: 't', item });
  assert.deepEqual(messages, [{ id: 't1', turnId: 't', itemId: 'c', text: 'working' }]);
  assert.deepEqual(finals, []);
  srv.push('turn/completed', { threadId: 't1', turn: { id: 't', status: 'completed' } });
  assert.equal(finals[0].text, 'First paragraph\n\nSecond paragraph');
});

test('completed turn snapshot supplies lost items and replaces partial streamed text once', async () => {
  const { a, srv } = await started(); const finals = [];
  a.on('final', (f) => finals.push(f));
  srv.push('turn/started', { threadId: 't1', turn: { id: 't' } });
  srv.push('item/agentMessage/delta', { threadId: 't1', turnId: 't', itemId: 'a', delta: 'Partial' });
  srv.push('turn/completed', { threadId: 't1', turn: { id: 't', status: 'completed', items: [
    { type: 'agentMessage', id: 'c', phase: 'commentary', text: 'working' },
    { type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'Complete first paragraph' },
    { type: 'agentMessage', id: 'b', phase: 'final_answer', text: 'Second paragraph' },
  ] } });
  assert.equal(finals[0].text, 'working\n\nComplete first paragraph\n\nSecond paragraph');
});

test('unphased legacy final items are complete and cleared for the next turn', async () => {
  const { a, srv } = await started(); const finals = [];
  a.on('final', (f) => finals.push(f));
  for (const turn of ['one', 'two']) {
    srv.push('turn/started', { threadId: 't1', turn: { id: turn } });
    for (const [id, text] of [['a', 'first'], ['b', 'second']])
      srv.push('item/completed', { threadId: 't1', turnId: turn, item: { type: 'agentMessage', id, text: `${turn} ${text}` } });
    srv.push('turn/completed', { threadId: 't1', turn: { id: turn, status: 'completed' } });
  }
  assert.deepEqual(finals.map((f) => f.text), ['one first\n\none second', 'two first\n\ntwo second']);
});

test('streamed items are complete even when completion notifications are missing', async () => {
  const { a, srv } = await started(); const finals = [];
  a.on('final', (f) => finals.push(f));
  srv.push('turn/started', { threadId: 't1', turn: { id: 't' } });
  for (const [id, phase, text] of [['c', 'commentary', 'working'], ['f', 'final_answer', 'Answer']]) {
    srv.push('item/started', { threadId: 't1', turnId: 't', item: { type: 'agentMessage', id, phase, text: '' } });
    srv.push('item/agentMessage/delta', { threadId: 't1', turnId: 't', itemId: id, delta: text });
  }
  srv.push('turn/completed', { threadId: 't1', turn: { id: 't', status: 'completed' } });
  assert.equal(finals[0].text, 'working\n\nAnswer');
});

test('late old-turn message events never contaminate the current final', async () => {
  const { a, srv } = await started(); const finals = [];
  a.on('final', (f) => finals.push(f));
  srv.push('turn/started', { threadId: 't1', turn: { id: 'new' } });
  srv.push('item/agentMessage/delta', { threadId: 't1', turnId: 'old', itemId: 'old-delta', delta: 'stale delta' });
  srv.push('item/completed', { threadId: 't1', turnId: 'old', item: { type: 'agentMessage', id: 'old-item', text: 'stale item' } });
  srv.push('item/completed', { threadId: 't1', turnId: 'new', item: { type: 'agentMessage', id: 'new-item', text: 'Current answer' } });
  srv.push('turn/completed', { threadId: 't1', turn: { id: 'new', status: 'completed' } });
  assert.equal(finals[0].text, 'Current answer');
});

test('subscribe during a turn preserves answer items already present in native history', async () => {
  const { a, srv } = await started({ threads: { t1: { id: 't1', cwd: '/w', turns: [
    { id: 'running', status: 'inProgress', items: [{ type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'First paragraph' }] },
  ] } } });
  const finals = []; a.on('final', (f) => finals.push(f));
  srv.push('item/completed', { threadId: 't1', turnId: 'running', item: { type: 'agentMessage', id: 'b', phase: 'final_answer', text: 'Second paragraph' } });
  srv.push('turn/completed', { threadId: 't1', turn: { id: 'running', status: 'completed' } });
  assert.equal(finals[0].text, 'First paragraph\n\nSecond paragraph');
});

test('thread/started subscribes at once, once, and carries the backlog', async () => {
  const fresh = { id: 't2', cwd: '/w', ephemeral: false, turns: [
    { startedAt: Math.floor(Date.now() / 1000) + 5, status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }, { type: 'agentMessage', text: 'Hello!' }] }] };
  const { a, srv, ups } = await started({ loaded: [], threads: { t2: fresh } });
  srv.push('thread/started', { thread: { id: 't2', ephemeral: false, source: 'cli' } });
  srv.setLoaded(['t2']);
  await a.refresh();
  await tick(); await tick();
  assert.equal(srv.calls.filter((c) => c.method === 'thread/resume').length, 1, 'resumed once despite the race');
  assert.equal(ups.length, 1);
  assert.deepEqual(ups[0].backlog, [{ kind: 'prompt', text: 'hi', turnId: null }, { kind: 'final', text: 'Hello!', status: 'completed', turnId: null }]);
});

test('an ephemeral thread that cannot be resumed is not retried every poll', async () => {
  const { a, srv } = await started({ loaded: ['eph'], threads: { eph: { ephemeral: true, error: 'no rollout found for thread id eph' } } });
  const warns = [];
  a.on('warn', (w) => warns.push(w));
  await a.refresh(); await a.refresh();
  assert.equal(srv.calls.filter((c) => c.method === 'thread/resume').length, 1);
  assert.deepEqual(warns, []);
});

test('a fresh thread whose rollout is not written yet is retried until it subscribes', async () => {
  const srv = fakeAppServer({ loaded: [], threads: { t3: { failTimes: 1, readFails: true, error: 'no rollout found for thread id t3',
    id: 't3', cwd: '/w', ephemeral: false, turns: [] } } });
  const a = new CodexAdapter({ connect: () => srv.transport, probe: async () => ({ status: 'running' }), resumeRetryMs: 5 });
  const ups = [];
  a.on('up', (s) => ups.push(s.id));
  await a.start(); await a.refresh();
  srv.push('thread/started', { thread: { id: 't3', ephemeral: false, source: 'cli' } });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(ups, ['t3']);
  assert.equal(srv.calls.filter((c) => c.method === 'thread/resume').length, 2);
});

test('an empty rollout (the same race, other wording) is retried without a warning', async () => {
  const err = String.raw`thread/resume: failed to read thread: thread-store internal error: failed to read session metadata C:\x\rollout-t4.jsonl: rollout at C:\x\rollout-t4.jsonl is empty`;
  const srv = fakeAppServer({ loaded: [], threads: { t4: { failTimes: 1, readFails: true, error: err, id: 't4', cwd: '/w', ephemeral: false, turns: [] } } });
  const a = new CodexAdapter({ connect: () => srv.transport, probe: async () => ({ status: 'running' }), resumeRetryMs: 5 });
  const ups = [], warns = [];
  a.on('up', (s) => ups.push(s.id));
  a.on('warn', (w) => warns.push(w));
  await a.start(); await a.refresh();
  srv.push('thread/started', { thread: { id: 't4', ephemeral: false, source: 'cli' } });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual([ups, warns], [['t4'], []]);
});

test('a completed userMessage item is emitted as the prompt text', async () => {
  const { a, srv } = await started();
  const prompts = [];
  a.on('prompt', (p) => prompts.push(p));
  srv.push('item/completed', { threadId: 't1', turnId: 'tu', item: { type: 'userMessage', id: 'u', content: [
    { type: 'text', text: 'fix the build' }, { type: 'image', url: 'x' }] } });
  srv.push('item/completed', { threadId: 't1', item: { type: 'userMessage', id: 'v', content: [{ type: 'image', url: 'x' }] } });
  assert.deepEqual(prompts, [{ id: 't1', turnId: 'tu', text: 'fix the build' }]);
});

test('inject uses turn/start when idle and turn/steer with expectedTurnId mid-turn', async () => {
  const { a, srv } = await started();
  assert.equal(await a.inject('t1', 'hi'), 'started');
  assert.deepEqual(srv.calls.at(-1).params, { threadId: 't1', input: [{ type: 'text', text: 'hi', text_elements: [] }] });
  srv.push('turn/started', { threadId: 't1', turn: { id: 'turnB' } });
  assert.equal(await a.inject('t1', 'more'), 'steered');
  assert.equal(srv.calls.at(-1).method, 'turn/steer');
  assert.equal(srv.calls.at(-1).params.expectedTurnId, 'turnB');
  assert.equal(await a.interrupt('t1'), true);
  assert.deepEqual(srv.calls.at(-1).params, { threadId: 't1', turnId: 'turnB' });
});

test('inbound images use native localImage input for both start and steer', async () => {
  const { a, srv } = await started();
  const images = ['/fixture/photo.png'];
  await a.inject('t1', 'describe image', 'remote', { images });
  assert.deepEqual(srv.calls.at(-1).params.input, [
    { type: 'text', text: 'describe image', text_elements: [] },
    { type: 'localImage', path: images[0] },
  ]);
  srv.push('turn/started', { threadId: 't1', turn: { id: 'turnB' } });
  await a.inject('t1', 'another image', 'remote', { images });
  assert.equal(srv.calls.at(-1).method, 'turn/steer');
  assert.deepEqual(srv.calls.at(-1).params.input.at(-1), { type: 'localImage', path: images[0] });
});

test('approvals are relayed and never answered unless answerApproval is called', async () => {
  const { a, srv } = await started();
  const seen = [], resolved = [];
  a.on('approval', (x) => seen.push(x));
  a.on('approval-resolved', (x) => resolved.push(x.ref));
  srv.request(77, 'item/commandExecution/requestApproval', { threadId: 't1', turnId: 'x', itemId: 'i', command: 'rm -rf build' });
  srv.request(78, 'item/permissions/requestApproval', { threadId: 't1' });
  srv.request(79, 'account/chatgptAuthTokens/refresh', {});
  await tick();
  assert.deepEqual(seen.map((s) => [s.id, s.ref, s.answerable, s.summary]), [['t1', 'c1:77', true, '$ rm -rf build'], ['t1', 'c1:78', false, 'item/permissions/requestApproval']]);
  assert.deepEqual(srv.responses, [], 'nothing answered automatically');
  assert.equal(a.answerApproval('c1:78', true), false, 'non accept/decline shapes are never answered');
  assert.equal(a.answerApproval('c1:77', false), true);
  assert.deepEqual(srv.responses, [{ jsonrpc: '2.0', id: 77, result: { decision: 'decline' } }]);
  srv.request(80, 'item/fileChange/requestApproval', { threadId: 't1' });
  await tick();
  srv.push('serverRequest/resolved', { threadId: 't1', requestId: 80 });
  assert.deepEqual(resolved, ['c1:80']);
  assert.equal(a.answerApproval('c1:80', true), false, 'answered elsewhere first');
});

test('transport close drops every session', async () => {
  const { a, srv } = await started();
  const downs = [];
  a.on('down', (d) => downs.push(d.id));
  srv.transport.close();
  assert.deepEqual(downs, ['t1']);
  assert.equal(a.status('t1'), 'not loaded');
});

test('failed steering never starts or redirects an uncertain input', async () => {
  const { a, srv } = await started({ beforeReply: (m, reply) => {
    if (m.method !== 'turn/steer') return false;
    reply(JSON.stringify({ id: m.id, error: { code: -32600, message: 'turn ended' } }));
    return true;
  } });
  srv.push('turn/started', { threadId: 't1', turn: { id: 'old' } });
  await assert.rejects(a.inject('t1', 'only for old'), /turn ended/);
  assert.equal(srv.calls.some((c) => c.method === 'turn/start'), false);
  await assert.rejects(a.inject('unknown', 'hello'), /not loaded/);
});

test('late old-turn completion does not clear the current steering target', async () => {
  const { a, srv } = await started();
  srv.push('turn/started', { threadId: 't1', turn: { id: 'new' } });
  srv.push('turn/completed', { threadId: 't1', turn: { id: 'old', status: 'completed' } });
  await a.inject('t1', 'current');
  assert.equal(srv.calls.at(-1).method, 'turn/steer');
  assert.equal(srv.calls.at(-1).params.expectedTurnId, 'new');
});

test('disconnect while steering rejects without replaying input after reconnect', async () => {
  let srv;
  const result = await started({ beforeReply: (m) => {
    if (m.method !== 'turn/steer') return false;
    srv.transport.close();
    return true;
  } });
  srv = result.srv;
  srv.push('turn/started', { threadId: 't1', turn: { id: 'old' } });
  await assert.rejects(result.a.inject('t1', 'uncertain'), /connection closed/);
  assert.equal(srv.calls.some((c) => c.method === 'turn/start'), false);
});

test('approval submission stays pending until native resolution and is submitted once', async () => {
  const { a, srv } = await started();
  const seen = [], resolved = [];
  a.on('approval', (x) => seen.push(x));
  a.on('approval-resolved', (x) => resolved.push(x.ref));
  srv.request(90, 'item/fileChange/requestApproval', { threadId: 't1' });
  srv.request(90, 'item/fileChange/requestApproval', { threadId: 't1' });
  assert.equal(seen.length, 1);
  const ref = seen[0].ref;
  assert.equal(a.answerApproval(ref, true), true);
  assert.equal(a.answerApproval(ref, false), false);
  assert.equal(a.approvals.has(ref), true);
  srv.push('serverRequest/resolved', { threadId: 'other', requestId: 90 });
  assert.deepEqual(resolved, []);
  srv.push('serverRequest/resolved', { threadId: 't1', requestId: 90 });
  assert.deepEqual(resolved, [ref]);
});

test('status snapshots reflect native running, pending approval, idle and disconnected states', async () => {
  const { a, srv } = await started(); const events = [];
  a.on('status', (e) => events.push(e));
  assert.equal(a.statusSnapshot('t1').state, 'idle');
  assert.equal(a.statusSnapshot('missing').state, 'disconnected');
  srv.push('turn/started', { threadId: 't1', turn: { id: 't' } });
  assert.equal(a.statusSnapshot('t1').state, 'running');
  srv.request(900, 'item/fileChange/requestApproval', { threadId: 't1', command: 'PRIVATE TOOL TEXT' });
  assert.equal(a.statusSnapshot('t1').state, 'waiting-approval');
  assert.equal(a.answerApproval('c1:900', true), true);
  assert.equal(a.statusSnapshot('t1').state, 'waiting-approval', 'submission is not native resolution');
  assert.equal(a.statusSnapshot('t1').waiting, '$ PRIVATE TOOL TEXT', 'what it waits for is said (bounded), as the Topic already says it');
  srv.push('serverRequest/resolved', { threadId: 't1', requestId: 900 });
  assert.equal(a.statusSnapshot('t1').state, 'running');
  srv.push('turn/completed', { threadId: 't1', turn: { id: 't', status: 'completed' } });
  assert.equal(a.statusSnapshot('t1').state, 'idle');
  assert.deepEqual(events, [{ id: 't1' }, { id: 't1' }, { id: 't1' }, { id: 't1' }]);
  srv.transport.close();
  assert.equal(a.statusSnapshot('t1').state, 'disconnected');
});

test('status stays waiting until every native approval for this session is resolved', async () => {
  const { a, srv } = await started();
  srv.request(901, 'item/fileChange/requestApproval', { threadId: 't1' });
  srv.request(902, 'item/permissions/requestApproval', { threadId: 't1' });
  srv.push('serverRequest/resolved', { threadId: 'other', requestId: 901 });
  assert.equal(a.statusSnapshot('t1').state, 'waiting-approval');
  srv.push('serverRequest/resolved', { threadId: 't1', requestId: 901 });
  assert.equal(a.statusSnapshot('t1').state, 'waiting-approval');
  srv.push('serverRequest/resolved', { threadId: 't1', requestId: 902 });
  assert.equal(a.statusSnapshot('t1').state, 'idle');
});

test('reconnect invalidates old controls despite reused native request ids', async () => {
  const servers = [fakeAppServer(), fakeAppServer()];
  let index = 0;
  const a = new CodexAdapter({ connect: () => servers[index++].transport, probe: async () => ({}) });
  const seen = [], resolved = [];
  a.on('approval', (x) => seen.push(x));
  a.on('approval-resolved', (x) => resolved.push(x.ref));
  await a.start(); await a.refresh();
  servers[0].request(91, 'item/fileChange/requestApproval', { threadId: 't1' });
  const old = seen[0].ref;
  servers[0].transport.close();
  assert.deepEqual(resolved, [old]);
  await a.start(); await a.refresh();
  servers[1].request(91, 'item/fileChange/requestApproval', { threadId: 't1' });
  assert.notEqual(seen[1].ref, old);
  assert.equal(a.answerApproval(old, true), false);
  servers[0].push('serverRequest/resolved', { threadId: 't1', requestId: 91 });
  assert.equal(a.answerApproval(seen[1].ref, true), true);
  servers[1].request(92, 'item/fileChange/requestApproval', { threadId: 'child' });
  assert.equal(seen.length, 2, 'unsubscribed/child requests remain native-only');
});

test('shell commands and execution output never become Telegram progress', () => {
  for (const command of ['powershell -Command secret', "bash -lc 'make'", 'git status']) {
    assert.equal(progressLine({ type: 'commandExecution', command, exitCode: 0, aggregatedOutput: 'private output' }), null);
  }
});

test('progressLine ignores chatter items', () => {
  assert.equal(progressLine({ type: 'reasoning' }), null);
  assert.equal(progressLine({ type: 'fileChange', changes: [{}, {}] }), 'edited 2 files');
});

// Real local app-server: initialize + thread/loaded/list only — no model call, no turn.
test('integration: real codex app-server answers initialize and thread/loaded/list', async (t) => {
  if (process.env.BRIDGE_SKIP_CODEX_IT) return t.skip('BRIDGE_SKIP_CODEX_IT set');
  const v = await probeDaemon();
  if (!v) return t.skip('codex app-server daemon not running (codex app-server daemon version)');
  const a = new CodexAdapter({ clientName: 'cc-config-bridge-test' });
  try {
    assert.equal(await a.start(), true);
    const r = await a.rpc.request('thread/loaded/list', {});
    assert.ok(Array.isArray(r.data));
  } finally { a.stop(); }
});

test('isMainSession: defaults include shared-daemon vscode and cli, never subagents', () => {
  assert.equal(isMainSession({ source: 'cli' }), true);
  assert.equal(isMainSession({ source: 'vscode' }), true);
  assert.equal(isMainSession({ source: 'cli', forkedFromId: 'x' }), true, 'a user fork counts by its source');
  for (const source of ['appServer', 'exec', 'unknown', { custom: 'ide' }, undefined]) {
    assert.equal(isMainSession({ source }), false, JSON.stringify(source));
  }
  assert.equal(isMainSession({ source: 'cli', parentThreadId: 'p' }), false);
  for (const sub of ['review', 'compact', 'memory_consolidation', { thread_spawn: { depth: 1, parent_thread_id: 'p' } }]) {
    assert.equal(isMainSession({ source: { subAgent: sub } }), false, JSON.stringify(sub));
  }
  const sources = ['vscode', 'custom', 'unknown'];
  assert.equal(isMainSession({ source: 'vscode' }, sources), true);
  assert.equal(isMainSession({ source: { custom: 'ide' } }, sources), true);
  assert.equal(isMainSession({}, sources), true, 'an absent source is unknown');
  assert.equal(isMainSession({ source: 'cli' }, sources), false);
  assert.equal(isMainSession({ source: 'vscode', parentThreadId: 'p' }, sources), false);
});

test('non-main threads never come up, are dismissed, and are not resumed again', async () => {
  const sub = { id: 'sub', cwd: '/w', ephemeral: false, parentThreadId: 't1', source: { subAgent: 'review' }, turns: [] };
  const srv = fakeAppServer({ loaded: ['t1', 'sub'], threads: { sub } });
  const a = new CodexAdapter({ connect: () => srv.transport, probe: async () => ({ status: 'running' }) });
  const ups = [], dismissed = [];
  a.on('up', (s) => ups.push(s.id));
  a.on('dismiss', (d) => dismissed.push(d.id));
  await a.start();
  await a.refresh();
  srv.push('thread/started', { thread: { id: 'spawned', ephemeral: false, source: { subAgent: { thread_spawn: { depth: 1, parent_thread_id: 't1' } } } } });
  srv.push('thread/started', { thread: { id: 'execd', ephemeral: false, source: 'exec' } });
  srv.setLoaded(['t1', 'sub', 'spawned', 'execd']);
  await tick(); await tick();
  await a.refresh();
  assert.deepEqual(ups, ['t1']);
  const resumes = srv.calls.filter((c) => c.method === 'thread/resume').map((c) => c.params.threadId);
  assert.deepEqual(resumes, ['t1', 'sub'], 'sub resumed once to learn it is a subagent; started ones never');
  assert.deepEqual(dismissed.sort(), ['execd', 'spawned', 'sub']);
});

test('user-input requests are relayed as questions, answered once, withdrawn when the TUI answers first', async () => {
  const { a, srv } = await started();
  const seen = [], resolved = [];
  a.on('question', (x) => seen.push(x));
  a.on('question-resolved', (x) => resolved.push(x.ref));
  const questions = [{ id: 'q1', header: 'Pick', question: 'Which?', isOther: false, isSecret: false, options: [{ label: 'A', description: 'a' }] },
    { id: 'q2', header: 'Name', question: 'Name it', isOther: true, isSecret: false, options: null }];
  srv.request(55, 'item/tool/requestUserInput', { threadId: 't1', turnId: 'x', itemId: 'i', isBlocking: true, questions });
  srv.request(56, 'item/tool/requestUserInput', { threadId: 'nope', questions });
  await tick();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { id: 't1', ref: 'c1:55', answerable: true, questions: [
    { id: 'q1', header: 'Pick', question: 'Which?', isOther: false, isSecret: false, options: [{ label: 'A', description: 'a' }] },
    { id: 'q2', header: 'Name', question: 'Name it', isOther: true, isSecret: false, options: null }] });
  assert.deepEqual(srv.responses, [], 'never answered automatically');
  assert.equal(a.answerQuestion('c1:55', { q1: ['A'], q2: ['x'] }), true);
  assert.equal(a.answerQuestion('c1:55', { q1: ['A'] }), false, 'submitted once');
  assert.deepEqual(srv.responses, [{ jsonrpc: '2.0', id: 55, result: { answers: { q1: { answers: ['A'] }, q2: { answers: ['x'] } } } }]);
  srv.request(57, 'item/tool/requestUserInput', { threadId: 't1', questions: [{ id: 's', question: 'Token?', isSecret: true, options: null }] });
  await tick();
  assert.equal(seen[1].answerable, false, 'a secret is only ever answered locally');
  assert.equal(a.answerQuestion('c1:57', { s: ['x'] }), false);
  srv.push('serverRequest/resolved', { threadId: 't1', requestId: 57 });
  assert.deepEqual(resolved, ['c1:57']);
});

test('waitingOnUserInput reads as waiting-input; a pending question does before Codex reports status', async () => {
  const { a, srv } = await started();
  srv.request(60, 'item/tool/requestUserInput', { threadId: 't1', questions: [{ id: 'q', question: '?', options: null, isOther: true }] });
  assert.equal(a.statusSnapshot('t1').state, 'waiting-input');
  srv.push('serverRequest/resolved', { threadId: 't1', requestId: 60 });
  assert.equal(a.statusSnapshot('t1').state, 'idle');
  srv.push('thread/status/changed', { threadId: 't1', status: { type: 'active', activeFlags: ['waitingOnUserInput'] } });
  assert.equal(a.statusSnapshot('t1').state, 'waiting-input');
});

test('trackItem: a command runs from its inProgress item to its end; each subagent by its thread, as agentsStates says', async () => {
  const { ActivityBoard } = await import('./activity-board.mjs');
  const b = new ActivityBoard();
  trackItem(b, { type: 'commandExecution', id: 'c1', command: 'npm test', status: 'inProgress' }, 1000);
  trackItem(b, { type: 'commandExecution', id: 'c2', command: 'ls', status: 'completed', durationMs: 50 }, 1200);
  trackItem(b, { type: 'commandExecution', id: 'c1', command: 'npm test', status: 'failed', exitCode: 1 }, 3000);
  trackItem(b, { type: 'commandExecution', id: 'c3', command: 'cargo build', status: 'inProgress' }, 1500);
  trackItem(b, { type: 'collabAgentToolCall', id: 'k1', tool: 'spawnAgent', prompt: 'review the diff', status: 'completed',
    senderThreadId: 'main', receiverThreadIds: ['a1'], agentsStates: { a1: { status: 'running' } } }, 2000);
  trackItem(b, { type: 'agentMessage', id: 'm', text: 'hi' }, 2500);
  assert.deepEqual(b.list(3000).map((t) => [t.id, t.kind, t.label, t.startedAt]), [['c3', 'shell', 'cargo build', 1500], ['a1', 'agent', 'review the diff', 2000]],
    'what runs: a command still in progress, a spawned subagent; ended commands are gone');
  trackItem(b, { type: 'collabAgentToolCall', id: 'k2', tool: 'wait', status: 'completed', agentsStates: { a1: { status: 'completed' } } }, 9000);
  assert.deepEqual(b.list(9000).map((t) => t.id), ['c3'], 'the subagent ended as agentsStates says');
});

test('trackItem: a command run by PowerShell is a PowerShell, labeled by its script; an exec session kept open is in the background', async () => {
  const { ActivityBoard } = await import('./activity-board.mjs');
  const b = new ActivityBoard();
  trackItem(b, { type: 'commandExecution', id: 'p1', status: 'inProgress',
    command: '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "Get-ChildItem -Recurse"' }, 1);
  trackItem(b, { type: 'commandExecution', id: 'p2', status: 'inProgress', command: "pwsh -c 'npm test'" }, 2);
  trackItem(b, { type: 'commandExecution', id: 's1', status: 'inProgress', command: 'npm run dev', source: 'unifiedExecStartup' }, 3);
  trackItem(b, { type: 'commandExecution', id: 's2', status: 'inProgress', command: 'echo powershell' }, 4);
  assert.deepEqual(b.list(5).map((t) => [t.id, t.kind, t.label, t.background]), [
    ['p1', 'powershell', 'Get-ChildItem -Recurse', false], ['p2', 'powershell', 'npm test', false],
    ['s1', 'shell', 'npm run dev', true], ['s2', 'shell', 'echo powershell', false]]);
});

test('tasks: a turn end, however it ended, ends its foreground commands; subagents run on until Codex says they stopped', async () => {
  const threads = { t1: { id: 't1', cwd: '/w', ephemeral: false, turns: [], status: { type: 'active', activeFlags: [] }, updatedAt: 1000 }, a1: { status: { type: 'active' } } };
  const { a, srv, clock } = await clocked({ threads });
  srv.push('turn/started', { threadId: 't1', turn: { id: 'T' } });
  srv.push('item/started', { threadId: 't1', turnId: 'T', item: { type: 'commandExecution', id: 'c1', command: 'npm test', status: 'inProgress' } });
  srv.push('item/started', { threadId: 't1', turnId: 'T', item: { type: 'commandExecution', id: 'c2', command: 'npm run dev', status: 'inProgress', source: 'unifiedExecStartup' } });
  srv.push('item/completed', { threadId: 't1', turnId: 'T', item: { type: 'collabAgentToolCall', id: 'k', tool: 'spawnAgent', prompt: 'review', status: 'completed', agentsStates: { a1: { status: 'running' } } } });
  srv.push('turn/completed', { threadId: 't1', turn: { id: 'T', status: 'interrupted', items: [] } });
  assert.deepEqual(a.statusSnapshot('t1').tasks.map((t) => t.id), ['c2', 'a1'], 'the interrupted command is gone; the exec session and the subagent run on');
  clock.t += 120000;
  await a.refresh();
  assert.deepEqual(a.statusSnapshot('t1').tasks.map((t) => t.id), ['c2', 'a1'], 'the subagent thread is still active');
  threads.a1.status = { type: 'idle' };
  await a.refresh();
  assert.deepEqual(a.statusSnapshot('t1').tasks.map((t) => t.id), ['c2'], 'its thread went idle: it stopped');
});

test('waiting: a pending approval or question is what the thread waits for', async () => {
  const { a, srv } = await started({ threads: { t1: { id: 't1', cwd: '/w', ephemeral: false, turns: [], status: { type: 'idle' }, updatedAt: Date.now() / 1000 } } });
  srv.request(77, 'item/commandExecution/requestApproval', { threadId: 't1', turnId: 'x', itemId: 'i', command: 'rm -rf build' });
  srv.push('thread/status/changed', { threadId: 't1', status: { type: 'active', activeFlags: ['waitingOnApproval'] } });
  assert.deepEqual(a.statusSnapshot('t1'), { state: 'waiting-approval', waiting: '$ rm -rf build' });
  srv.push('serverRequest/resolved', { threadId: 't1', requestId: 77 });
  srv.push('thread/status/changed', { threadId: 't1', status: { type: 'active', activeFlags: [] } });
  assert.equal(a.statusSnapshot('t1').waiting, undefined);
  srv.request(78, 'item/tool/requestUserInput', { threadId: 't1', questions: [{ id: 'q', question: 'Which branch?' }] });
  srv.push('thread/status/changed', { threadId: 't1', status: { type: 'active', activeFlags: ['waitingOnUserInput'] } });
  assert.equal(a.statusSnapshot('t1').waiting, 'Which branch?');
});

test('CodexHomes: one adapter per Codex home, sessions labeled with their home, calls routed to the owning adapter', async () => {
  const made = [];
  const create = (home, refPrefix) => {
    const a = Object.assign(new EventEmitter(), { home, refPrefix, threads: new Map(), quota: { at: 1 }, account: { email: `${home}@x` }, stopped: false,
      start: async () => { if (home === '/bad') throw new Error('no app-server'); return true; }, refresh: async () => {}, stop() { this.stopped = true; },
      inject: async (id) => `${home}:${id}`, interrupt: async () => true, status: () => home, statusSnapshot: () => ({ state: home }),
      answerQuestion: (ref) => `${home}:${ref}`, answerApproval: (ref) => `${home}:${ref}` });
    made.push(a);
    return a;
  };
  let homes = ['/base', '/work'];
  const codex = new CodexHomes({ homes: () => homes, label: (h) => (h === '/base' ? null : h.slice(1)), create });
  const ups = [], warns = [];
  codex.on('up', (e) => ups.push(e));
  codex.on('warn', (w) => warns.push(w));
  await codex.start();
  assert.equal(made.length, 2);
  assert.deepEqual(made.map((a) => a.refPrefix), ['h0.', 'h1.'], 'refs never collide across homes');
  made[0].emit('up', { id: 't0' });
  made[1].emit('up', { id: 't1' });
  assert.deepEqual(ups, [{ id: 't0' }, { id: 't1', seat: 'work' }]);
  made[1].threads.set('t1', {});
  assert.equal(await codex.inject('t1', 'hi'), '/work:t1');
  assert.deepEqual(codex.statusSnapshot('t1'), { state: '/work' });
  assert.equal(codex.answerApproval('h1.c1:5', true), '/work:h1.c1:5');
  assert.equal(codex.answerQuestion('h0.c1:2', {}), '/base:h0.c1:2');
  assert.deepEqual(codex.accounts().map((a) => [a.label, a.account.email]), [[null, '/base@x'], ['work', '/work@x']]);
  homes = ['/base', '/bad'];
  await codex.start();
  assert.equal(made[1].stopped, true, 'a home no longer listed is dropped');
  assert.match(warns.join('\n'), /bad home: no app-server/, 'one home failing does not stop the others');
  assert.equal(made.length, 3);
});

test('isMainSession: a thread on a local-only provider is never bridged', () => {
  const isLocal = (p) => p === 'llamacpp';
  assert.equal(isMainSession({ source: 'cli', modelProvider: 'llamacpp' }, undefined, isLocal), false);
  assert.equal(isMainSession({ source: 'cli', modelProvider: 'deepseek' }, undefined, isLocal), true);
});

/** A fake forge-wake factory: which threads are armed, and a handle to play the await door. */
function fakeWakes() {
  const live = new Map();
  const wake = (o) => ({ ...o, start() { live.set(o.session, this); return this; }, stop() { live.delete(o.session); } });
  return { live, wake };
}

test('forge events start a turn on an idle loaded thread; an active thread is not armed', async () => {
  const threads = { t1: { id: 't1', cwd: '/w', ephemeral: false, turns: [], status: { type: 'idle' }, updatedAt: 1000 } };
  const { live, wake } = fakeWakes();
  const { srv } = await clocked({ threads }, { wake });
  assert.deepEqual([...live.keys()], ['t1'], 'idle: armed under its thread id');
  await live.get('t1').deliver('TASK-HEARS-ITS-FORGE-EVENTS: news: PR #3 merged');
  const start = srv.calls.find((c) => c.method === 'turn/start');
  assert.equal(start.params.threadId, 't1');
  assert.match(start.params.input[0].text, /PR #3 merged/);
  srv.push('thread/status/changed', { threadId: 't1', status: { type: 'active', activeFlags: [] } });
  await tick();
  assert.equal(live.size, 0, 'busy: disarmed, the events wait in its queue');
  srv.push('thread/status/changed', { threadId: 't1', status: { type: 'idle' } });
  await tick();
  assert.deepEqual([...live.keys()], ['t1'], 'idle again: re-armed');
});

test('a released thread stays armed and is woken by codex exec resume', async () => {
  const threads = { t1: { id: 't1', cwd: '/w', ephemeral: false, turns: [], status: { type: 'idle' }, updatedAt: 1000 } };
  const { live, wake } = fakeWakes();
  const resumed = [];
  const { a, clock } = await clocked({ threads }, { wake, resumeOut: async (id, text) => { resumed.push([id, text]); } });
  clock.t += 10 * 60000;
  await a.refresh();
  assert.equal(a.threads.has('t1'), false, 'released');
  assert.deepEqual([...live.keys()], ['t1']);
  await live.get('t1').deliver('news');
  assert.deepEqual(resumed, [['t1', 'news']]);
  a.stop();
  assert.equal(live.size, 0, 'stopping the adapter disarms every wake');
});

test('execResume passes the prompt on stdin, never through the shell, and names a failure', async () => {
  const spawned = [];
  const fakeSpawn = (code) => (args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: (t) => { spawned.push([args, t]); setImmediate(() => { child.stderr.emit('data', code ? 'no thread' : ''); child.emit('close', code); }); } };
    return child;
  };
  await execResume('019a-bc', 'hi; rm -rf /', { spawnFn: fakeSpawn(0) });
  assert.deepEqual(spawned[0], [['exec', 'resume', '019a-bc', '-'], 'hi; rm -rf /']);
  await assert.rejects(execResume('019a-bc', 'x', { spawnFn: fakeSpawn(1) }), /exited 1: no thread/);
  await assert.rejects(execResume('a b', 'x', { spawnFn: fakeSpawn(0) }), /not a thread id/);
});

test('every codex the bridge spawns carries only Codex identity, though the bridge runs under a Claude session', () => {
  const saved = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = 'leak';
  try {
    const a = new CodexAdapter({ home: '/h' });
    assert.equal(a.env.CLAUDE_CODE_SESSION_ID, undefined);
    assert.equal(a.env.HARNESS_AGENT, 'codex');
    assert.equal(a.env.CODEX_HOME, '/h');
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = saved;
  }
});
