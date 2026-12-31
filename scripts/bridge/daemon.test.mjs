import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import { Bridge, cardDetail, cardWho, topicTitle } from './daemon.mjs';
import { tempDir } from '../shared/temp-dir.mjs';

const M = 60000, H = 60 * M;
const isCard = m => m.replyMarkup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('status:');
const HOSTS = ['codex', 'claude'];

test('telemetry-only registry keeps sessions and activity without any Telegram calls or confirmed Topic', async () => {
  const host = fakeHost('codex');
  host.statusSnapshot = () => ({ state: 'running' });
  let at = 1000;
  const bridge = new Bridge({ sessionPrs: () => ({}), displayNames: (ids, m) => Object.fromEntries(ids.map(i => [i, `${m} · ${i.replace(":", " · ")}`])), telegram: new Proxy({}, { get: () => () => assert.fail('Telegram called in telemetry mode') }),
    adapters: [host], config: baseConfig, machine: 'test', telegramEnabled: false, now: () => at,
    resolveContext: () => ({ project: 'proj', branch: 'main' }) });
  await bridge.sessionUp('codex', { id: 'local', cwd: '/proj' });
  at = 2000;
  await bridge.prompt('codex:local', 'do work');
  await bridge.notice('codex:local', 'working');
  assert.deepEqual(bridge.dashboardSessions(), [], 'no Topic, no dashboard row');
});

test('standalone session cards clearly distinguish observation from remote control', async () => {
  const r = make();
  r.hosts.codex.statusSnapshot = () => ({ state: 'unknown', observationOnly: true });
  await live(r, 'codex', 'local');
  assert.match(r.telegram.sent.find(isCard).text, /^Observation only \(local TUI controls\)/);
  r.hosts.codex.statusSnapshot = () => ({ state: 'idle' });
  await r.bridge.updateStatus('codex:local');
  assert.match(r.telegram.edits.at(-1).text, /^Idle/);
});

test('commentary is posted before the final and sends log acknowledgement only after success', async () => {
  const r = make();
  await up(r, 'codex', 'live');
  r.hosts.codex.emit('message', { id: 'live', turnId: 'T', itemId: 'a', text: 'Inspecting the local session' });
  await settle();
  assert.ok(texts(r.telegram).includes('Inspecting the local session'));
  assert.ok(r.logs.some(m => m.includes('send acknowledged codex:live') && /messages=\d/.test(m)));
  const acknowledgements = r.logs.filter(m => m.includes('send acknowledged')).length;
  r.telegram.sendMessage = async () => { throw new Error('transport failed (outcome uncertain)'); };
  r.hosts.codex.emit('message', { id: 'live', text: 'Next update' });
  await settle();
  assert.equal(r.logs.filter(m => m.includes('send acknowledged')).length, acknowledgements);
  assert.ok(r.logs.some(m => m.includes('outcome uncertain')));
});

test('one status card follows native state and authenticates refresh', async () => {
  const r = make();
  let state = 'idle';
  r.hosts.codex.statusSnapshot = () => ({ state });
  await live(r, 'codex', 'card');
  const card = r.telegram.sent.find(m => isCard(m));
  assert.ok(card);
  assert.deepEqual(r.telegram.pinned, [], 'Telegram pins a Topic\'s first message itself');
  assert.match(card.text, /^Idle · since \d\d:\d\d · \w+ on \S+\nChecked \d\d:\d\d$/);
  state = 'running';
  r.hosts.codex.emit('status', { id: 'card' });
  await settle();
  assert.match(r.telegram.edits.at(-1).text, /^Working · since /);
  assert.equal(r.telegram.sent.filter(m => isCard(m)).length, 1);
  const query = { id: 'refresh', from: { id: ALICE }, data: card.replyMarkup.inline_keyboard[0][0].callback_data,
    message: { chat: { id: card.chatId }, message_id: card.message_id, message_thread_id: card.threadId } };
  const count = r.telegram.edits.length;
  await r.bridge.handleUpdate({ callback_query: { ...query, from: { id: MALLORY } } });
  await r.bridge.handleUpdate({ callback_query: { ...query, message: { ...query.message, message_id: 999 } } });
  assert.equal(r.telegram.edits.length, count);
  state = 'idle';
  await r.bridge.handleUpdate({ callback_query: query });
  assert.match(r.telegram.edits.at(-1).text, /^Idle · since /);
  r.bridge.sessionDown('codex:card');
  await settle();
  assert.match(r.telegram.edits.at(-1).text, /^Ended · since /);
  assert.deepEqual(r.telegram.edits.at(-1).replyMarkup.inline_keyboard, []);
  await r.bridge.handleUpdate({ callback_query: query });
  assert.equal(r.telegram.answers.at(-1), 'control inactive');
});

test('status card reuses cached message on restart and status failure does not lose backlog', async () => {
  const dir = tempDir('bridge-status-');
  try {
    const file = path.join(dir, 'topics.json');
    fs.writeFileSync(file, JSON.stringify({ '-100|codex:card': { topicId: 77,
      title: 'host-a · codex · card | proj | main', statusMessageId: 55 } }));
    const r = make({ topicCacheFile: file });
    r.hosts.codex.statusSnapshot = () => ({ state: 'idle' });
    await up(r, 'codex', 'card');
    assert.equal(r.telegram.edits.at(-1).id, 55);
    assert.equal(r.telegram.sent.length, 0);
    const other = make();
    other.hosts.codex.statusSnapshot = () => ({ state: 'running' });
    const send = other.telegram.sendMessage;
    other.telegram.sendMessage = async (chat, text, options) => {
      if (options?.replyMarkup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('status:')) throw new Error('status send rejected');
      return send(chat, text, options);
    };
    await up(other, 'codex', 's', { backlog: [{ kind: 'final', text: 'complete answer', turnId: 'turn' }] });
    assert.ok(texts(other.telegram).includes('complete answer'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reconnect drains the old offline-card write before showing live status', async () => {
  const r = make();
  let state = 'idle';
  r.hosts.codex.statusSnapshot = () => ({ state });
  await live(r, 'codex', 'card');
  let release;
  const edit = r.telegram.editMessageText;
  r.telegram.editMessageText = async (chat, id, text, options) => {
    if (text.startsWith('Ended')) await new Promise(resolve => { release = resolve; });
    return edit(chat, id, text, options);
  };
  r.bridge.sessionDown('codex:card');
  await until(() => release);
  state = 'running';
  const pending = up(r, 'codex', 'card');
  await settle();
  assert.equal(r.bridge.sessions.has('codex:card'), false);
  release(); await pending;
  assert.match(r.telegram.edits.at(-1).text, /^Working · since /);
});

test('Topic titles lead with the session display and use display-only project abbreviations', () => {
  const t = (project, branch, display = 'host-a · codex · abcdef') => topicTitle({ display, project, branch });
  assert.equal(t('plant-studio', 'feat/example'), 'host-a · codex · abcdef | plant | feat/example');
  assert.equal(t('sample lab', 'main'), 'host-a · codex · abcdef | sample | main');
  for (const [repo, name] of [['acme-lab-lib', 'acme-lib'], ['acme-lab-webui', 'acme-webui'], ['lab-tools', 'lab-tools'], ['acme-lab', 'acme']])
    assert.equal(t(repo, 'main', 'h · claude · 3883c6'), `h · claude · 3883c6 | ${name} | main`);
  const title = t('proj', 'x'.repeat(200));
  assert.ok(Array.from(title).length <= 128);
  assert.ok(title.startsWith('host-a · codex · abcdef | proj | xxx') && title.endsWith('x…'));
  assert.ok(Array.from(topicTitle({ name: 'n'.repeat(200), display: 'm'.repeat(200), project: 'p'.repeat(200), branch: 'b'.repeat(200) })).length <= 128);
});

test('projectInTitle drops the project name per group', () => {
  const t = (branch, projectInTitle) => topicTitle({ display: 'host-a · claude · 3883c6', project: 'acme', branch, projectInTitle });
  assert.equal(t('feat/solver', 'main'), 'host-a · claude · 3883c6 | feat/solver');
  assert.equal(t('main', 'main'), 'host-a · claude · 3883c6 | acme | main');
  assert.equal(t('main', 'never'), 'host-a · claude · 3883c6 | main');
  assert.equal(t('feat/x', 'always'), 'host-a · claude · 3883c6 | acme | feat/x');
});

test('the display comes from dev-lab for every live session in the group; a failing door is logged and drops the suffix', async () => {
  const calls = [];
  const r = make();
  r.bridge.displayNames = (ids, m) => { calls.push([...ids]); return Object.fromEntries(ids.map(i => [i, `${m} · ${i.split(':')[0]} · d-${i.split(':')[1]}`])); };
  await live(r, 'codex', 't1');
  await live(r, 'codex', 't2');
  assert.deepEqual(calls.at(-1).sort(), ['codex:t1', 'codex:t2']);
  assert.equal(r.telegram.topics[1][1], 'host-a · codex · d-t2 | proj | main');
  assert.equal(r.bridge.dashboardSessions()[1].display, 'host-a · codex · d-t2');
  r.bridge.displayNames = () => { throw new Error('session display failed: boom; door: X'); };
  await live(r, 'claude', 'c');
  assert.equal(r.telegram.topics.at(-1)[1], 'host-a · claude | proj | main');
  assert.ok(r.logs.some(l => /boom; door: X/.test(l)));
});

test('the work item is the session PR from dev-lab in one batched call; a failing door is logged once and falls back to the branch', async () => {
  const calls = [];
  const r = make();
  r.bridge.sessionPrs = (ids) => { calls.push([...ids]); return { 'codex:t1': [{ repo: 'h/o/dev-lab', number: 1164, branch: 'b', at: 1 }] }; };
  await live(r, 'codex', 't1');
  assert.deepEqual(calls.at(-1), ['codex:t1']);
  assert.equal(r.telegram.topics.at(-1)[1], 'host-a · codex · t1 | proj | dev-lab#1164');
  r.bridge.sessionPrs = () => { throw new Error('session PRs failed: boom; door: Y'); };
  await live(r, 'codex', 't2');
  await live(r, 'codex', 't3');
  assert.equal(r.telegram.topics.at(-1)[1], 'host-a · codex · t3 | proj | main');
  assert.equal(r.logs.filter(l => /boom; door: Y/.test(l)).length, 1);
});

test('cached active Topics are renamed without replacing their Topic identity', async () => {
  const dir = tempDir('bridge-title-');
  try {
    const file = path.join(dir, 'topics.json');
    fs.writeFileSync(file, JSON.stringify({ '-100|codex:s': { topicId: 77, title: 'host-a/codex/main #4' } }));
    const r = make({ topicCacheFile: file });
    await up(r, 'codex', 's');
    assert.deepEqual(r.telegram.renamed, [[-100, 77, 'host-a · codex · s | proj | main']]);
    assert.equal(r.bridge.sessions.get('codex:s').topicId, 77);
    assert.equal(r.telegram.topics.length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('attachments are session scoped and reject files outside the workspace', async () => {
  const r = make();
  const dir = tempDir('bridge-upload-');
  try {
    const file = path.join(dir, 'result.txt');
    fs.writeFileSync(file, 'safe fixture');
    await r.bridge.sessionUp('claude', { id: 'upload', cwd: dir });
    const calls = [];
    r.telegram.sendAttachment = async (...args) => { calls.push(args); return { message_id: 10 }; };
    await r.bridge.sendAttachment('claude:upload', { path: file, kind: 'document' });
    assert.equal(calls[0][0], -999);
    assert.equal(calls[0][2].threadId, 100);
    await assert.rejects(r.bridge.sendAttachment('claude:upload', { path: path.join(dir, '..', 'outside.txt') }));
    await assert.rejects(r.bridge.sendAttachment('claude:missing', { path: file }));
    fs.writeFileSync(path.join(dir, '.env'), 'secret fixture');
    await assert.rejects(r.bridge.sendAttachment('claude:upload', { path: path.join(dir, '.env') }));
    assert.equal(calls.length, 1);
    // A Claude Code worktree is a working copy: its files go; .claude itself and secrets in a worktree do not.
    const tree = path.join(dir, '.claude', 'worktrees', 'agent-1');
    fs.mkdirSync(path.join(tree, 'output'), { recursive: true });
    fs.writeFileSync(path.join(tree, 'output', 'plot.png'), 'png fixture');
    fs.writeFileSync(path.join(tree, '.env'), 'secret fixture');
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{}');
    await r.bridge.sendAttachment('claude:upload', { path: path.join(tree, 'output', 'plot.png'), kind: 'photo' });
    assert.equal(calls.length, 2, 'a worktree file is a workspace file');
    await assert.rejects(r.bridge.sendAttachment('claude:upload', { path: path.join(tree, '.env') }), /non-sensitive/);
    await assert.rejects(r.bridge.sendAttachment('claude:upload', { path: path.join(dir, '.claude', 'settings.json') }), /non-sensitive/);
    assert.equal(calls.length, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function fakeTelegram() {
  const t = { sent: [], edits: [], topics: [], renamed: [], answers: [], closed: [], reopened: [], deleted: [], pinned: [] };
  let nextTopic = 100, nextMsg = 1;
  Object.assign(t, {
    createForumTopic: async (chatId, name) => { t.topics.push([chatId, name]); return { message_thread_id: nextTopic++ }; },
    editForumTopic: async (chatId, threadId, name) => { t.renamed.push([chatId, threadId, name]); return true; },
    sendMessage: async (chatId, text, opts = {}) => { const message_id = nextMsg++; t.sent.push({ chatId, text, ...opts, message_id }); return [{ message_id }]; },
    editMessageText: async (chatId, id, text, options = {}) => { t.edits.push({ chatId, id, text, ...options }); },
    answerCallbackQuery: async (id, text) => { t.answers.push(text); },
    closeForumTopic: async (c, id) => { t.closed.push([c, id]); return true; },
    reopenForumTopic: async (c, id) => { t.reopened.push([c, id]); return true; },
    deleteForumTopic: async (c, id) => { t.deleted.push([c, id]); return true; },
    deleteMessage: async (c, id) => { (t.deletedMessages ??= []).push([c, id]); return true; },
    pinChatMessage: async (c, id) => { t.pinned.push([c, id]); return true; },
  });
  return t;
}

function fakeHost(agent, { interrupt = agent === 'codex' } = {}) {
  const h = new EventEmitter();
  h.agent = agent;
  h.injected = []; h.answered = []; h.senderIds = [];
  h.inject = async (id, text, user, opts) => { h.injected.push([id, text, user]); h.senderIds.push(opts?.userId); };
  h.status = () => 'idle';
  h.answerApproval = (ref, yes, id) => { h.answered.push([ref, yes, id]); return true; };
  h.questionAnswers = []; h.released = [];
  h.answerQuestion = (ref, answers, id) => { h.questionAnswers.push([ref, answers, id]); return true; };
  h.releaseQuestion = (ref, id) => { h.released.push([ref, id]); return true; };
  if (interrupt) h.interrupt = async () => true;
  return h;
}

const ALICE = 42, MALLORY = 666;
const baseConfig = { projects: { proj: { chatId: -100 } }, fallbackChatId: -999, allowedUserIds: [ALICE],
  approvalsFromTelegram: false, idleCloseMinutes: 30, deleteClosedAfterHours: 24 };

function make({ config = {}, topicCacheFile = null, alertGraceMs = 20, onAlert = null } = {}) {
  const telegram = fakeTelegram();
  const hosts = { codex: fakeHost('codex'), claude: fakeHost('claude') };
  const logs = [];
  let t = 0;
  const bridge = new Bridge({ sessionPrs: () => ({}), displayNames: (ids, m) => Object.fromEntries(ids.map(i => [i, `${m} · ${i.replace(":", " · ")}`])),
    telegram, adapters: Object.values(hosts), machine: 'host-a', config: { ...baseConfig, ...config }, topicCacheFile,
    resolveContext: (cwd, h) => ({ project: cwd === '/proj' ? 'proj' : 'other', branch: h.branch ?? 'main' }),
    log: (m) => logs.push(m), now: () => t, alertGraceMs, onAlert,
  });
  return { bridge, telegram, hosts, logs, at: (v) => { t = v; } };
}

const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 5)); }
};
const settle = () => new Promise((r) => setTimeout(r, 20));
const msg = (from, text, thread = 100, chat = -100) => ({ message: { chat: { id: chat }, from: { id: from, username: 'u' }, text, is_topic_message: true, message_thread_id: thread } });
const up = (r, agent, id, extra = {}) => r.bridge.sessionUp(agent, { id, cwd: '/proj', ...extra });
// A Topic is created lazily: bring the session up, then type one prompt (its first post).
const live = async (r, agent, id, extra = {}) => { await up(r, agent, id, extra); await r.bridge.prompt(`${agent}:${id}`, 'go'); };
const texts = (t) => t.sent.map((s) => s.text);
const approvalCallback = (post, from = ALICE, accept = true) => ({ callback_query: {
  id: 'q', from: { id: from }, data: post.replyMarkup.inline_keyboard[0][accept ? 0 : 1].callback_data,
  message: { chat: { id: post.chatId }, message_id: post.message_id, message_thread_id: post.threadId, text: post.text },
} });

test('approval buttons cannot be reused across daemon restarts or wrong origins', async () => {
  const old = make({ config: { approvalsFromTelegram: true } });
  await up(old, 'codex', 'old');
  await old.bridge.approval('codex:old', { ref: 'old-ref', summary: 'old', answerable: true });
  const current = make({ config: { approvalsFromTelegram: true } });
  await up(current, 'codex', 'new');
  await current.bridge.approval('codex:new', { ref: 'new-ref', summary: 'new', answerable: true });
  await current.bridge.handleUpdate(approvalCallback(old.telegram.sent.at(-1)));
  assert.deepEqual(current.hosts.codex.answered, [], 'old button must not approve a new request');
  const post = current.telegram.sent.at(-1);
  for (const field of ['chat', 'message_id', 'message_thread_id']) {
    const q = approvalCallback(post);
    q.callback_query.message[field] = field === 'chat' ? { id: -200 } : 999;
    await current.bridge.handleUpdate(q);
  }
  const missing = approvalCallback(post); delete missing.callback_query.message;
  await current.bridge.handleUpdate(missing);
  assert.deepEqual(current.hosts.codex.answered, [], 'wrong or missing origin must not dispatch');
  await current.bridge.handleUpdate(approvalCallback(post));
  assert.deepEqual(current.hosts.codex.answered, [['new-ref', true, 'new']]);
  assert.equal(current.telegram.answers.at(-1), 'submitted', 'submission is not proof of native acceptance');
});

test('a message in the General topic is dropped, even while a session has no Topic yet', async () => {
  const r = make();
  await up(r, 'codex', 'x');   // up, but no Topic until its first activity: topicId is null
  const general = msg(ALICE, 'hello');
  delete general.message.is_topic_message; delete general.message.message_thread_id;
  await r.bridge.handleUpdate(general);
  assert.deepEqual(r.hosts.codex.injected, []);
});

for (const agent of HOSTS) {
  test(`${agent}: ended sessions and failed sends invalidate approval controls`, async () => {
    const r = make({ config: { approvalsFromTelegram: true } });
    await up(r, agent, 'x');
    await r.bridge.approval(`${agent}:x`, { ref: 'r', summary: 'perm', answerable: true });
    const post = r.telegram.sent.at(-1);
    r.bridge.sessionDown(`${agent}:x`);
    await r.bridge.handleUpdate(approvalCallback(post));
    assert.deepEqual(r.hosts[agent].answered, []);
    assert.equal(r.bridge.approvals.size, 0);
    await up(r, agent, 'y');
    r.telegram.sendMessage = async () => { throw new Error('offline'); };
    await r.bridge.approval(`${agent}:y`, { ref: 'failed', summary: 'perm', answerable: true });
    assert.equal(r.bridge.approvals.size, 0, 'undelivered controls have no pending correlation');
  });
}

test('approval binds the last chunk and cannot revive a request resolved during delivery', async () => {
  const r = make({ config: { approvalsFromTelegram: true } });
  await up(r, 'codex', 'x');
  const send = r.telegram.sendMessage;
  r.telegram.sendMessage = async (...args) => {
    const messages = await send(...args);
    return [{ message_id: 999 }, ...messages];
  };
  await r.bridge.approval('codex:x', { ref: 'multi', summary: 'long', answerable: true });
  await r.bridge.handleUpdate(approvalCallback(r.telegram.sent.at(-1)));
  assert.deepEqual(r.hosts.codex.answered, [['multi', true, 'x']]);
  r.telegram.sendMessage = async (...args) => {
    r.hosts.codex.emit('approval-resolved', { ref: 'race' });
    return send(...args);
  };
  await r.bridge.approval('codex:x', { ref: 'race', summary: 'race', answerable: true });
  await r.bridge.handleUpdate(approvalCallback(r.telegram.sent.at(-1)));
  assert.equal(r.hosts.codex.answered.length, 1);
  assert.equal(r.bridge.approvals.size, 0);
});

test('failed Topic creation never posts into the shared general chat', async () => {
  const r = make();
  r.telegram.createForumTopic = async () => { throw new Error('create outcome unknown'); };
  await up(r, 'codex', 'x');
  await r.bridge.final('codex:x', 'private answer');
  assert.deepEqual(r.telegram.sent, []);
  assert.ok(r.logs.some((line) => /not delivered/.test(line)), 'failure remains visible locally');
});

test('definite Topic creation rejection retries on later activity, uncertain creation does not', async () => {
  for (const uncertain of [false, true]) {
    const r = make();
    const create = r.telegram.createForumTopic;
    let calls = 0;
    r.telegram.createForumTopic = async (...args) => {
      if (calls++ === 0) throw Object.assign(new Error('creation failed'), uncertain ? { uncertain: true } : { code: 400 });
      return create(...args);
    };
    await up(r, 'codex', 'x');
    await r.bridge.final('codex:x', 'answer');
    await r.bridge.final('codex:x', 'again');
    assert.equal(calls, uncertain ? 1 : 2);
    assert.equal(r.telegram.sent.length, uncertain ? 0 : 1);
  }
});

test('native resolution withdraws approvals held during Topic creation', async () => {
  const r = make({ config: { approvalsFromTelegram: true } });
  const create = r.telegram.createForumTopic;
  r.telegram.createForumTopic = async (...args) => {
    r.hosts.codex.emit('approval', { id: 'x', ref: 'race', summary: 'race', answerable: true });
    r.hosts.codex.emit('approval-resolved', { ref: 'race' });
    return create(...args);
  };
  await up(r, 'codex', 'x', { backlog: [{ kind: 'prompt', text: 'hi' }] });   // creation during bring-up
  assert.equal(r.bridge.approvals.size, 0);
  assert.deepEqual(texts(r.telegram), ['> hi'], 'resolved held request never gets buttons');
});

test('same native refs in two sessions withdraw independently and repeated clicks submit once', async () => {
  const r = make({ config: { approvalsFromTelegram: true } });
  await up(r, 'claude', 'x'); await up(r, 'claude', 'y');
  await r.bridge.approval('claude:x', { ref: 'same', summary: 'x', answerable: true });
  const old = r.telegram.sent.at(-1);
  await r.bridge.approval('claude:y', { ref: 'same', summary: 'y', answerable: true });
  const current = r.telegram.sent.at(-1);
  r.hosts.claude.emit('approval-resolved', { id: 'x', ref: 'same', reason: 'correlation-withdrawn' });
  await r.bridge.handleUpdate(approvalCallback(old));
  let resolve;
  r.hosts.claude.answerApproval = (ref, yes, id) => {
    r.hosts.claude.answered.push([ref, yes, id]);
    return new Promise((r) => { resolve = r; });
  };
  const first = r.bridge.handleUpdate(approvalCallback(current));
  await r.bridge.handleUpdate(approvalCallback(current));
  assert.deepEqual(r.hosts.claude.answered, [['same', true, 'y']]);
  resolve(true); await first;
  assert.equal(r.telegram.answers.at(-1), 'submitted');
});

test('topics: <display> | <project> | <branch> in the project group, fallback otherwise', async () => {
  const r = make();
  await live(r, 'codex', 't1', { branch: 'feat/x' });
  await r.bridge.sessionUp('claude', { id: 's1', cwd: '/elsewhere' });
  await r.bridge.prompt('claude:s1', 'go');
  await live(r, 'codex', 't2', { branch: 'feat/x' });
  assert.deepEqual(r.telegram.topics.slice(0, 3), [[-100, 'host-a · codex · t1 | proj | feat/x'], [-999, 'host-a · claude · s1 | other | main'],
    [-100, 'host-a · codex · t2 | proj | feat/x']]);
  assert.deepEqual(r.telegram.pinned, []);
});

for (const agent of HOSTS) {
  test(`${agent}: the whole lifecycle — up, mirror, idle close, reopen same Topic, end, delete`, async () => {
    const dir = tempDir('br-');
    const topicCacheFile = path.join(dir, 'topics.json');
    const cache = () => JSON.parse(fs.readFileSync(topicCacheFile, 'utf8'));
    try {
      const r = make({ topicCacheFile });
      const host = r.hosts[agent];
      await up(r, agent, 'x');
      host.emit('prompt', { id: 'x', text: 'hi' });
      host.emit('final', { id: 'x', text: 'Hello!' });
      await until(() => r.telegram.sent.length === 2);
      assert.deepEqual(texts(r.telegram), ['> hi', 'Hello!']);

      r.at(29 * M); await r.bridge.closeIdle();
      assert.deepEqual(r.telegram.closed, [], '29m: still open');
      r.at(30 * M); await r.bridge.closeIdle(); await r.bridge.closeIdle();
      assert.deepEqual(r.telegram.closed, [[-100, 100]], 'closed once, quietly');
      assert.equal(r.telegram.sent.length, 2, 'no message on idle close');
      assert.equal(cache()[`-100|${agent}:x`].closedAt, 30 * M);

      r.at(30 * M + 23 * H); await r.bridge.sweepClosedTopics();
      assert.deepEqual(r.telegram.deleted, [], 'not yet due');

      await r.bridge.handleUpdate(msg(ALICE, 'wake up'));
      await until(() => r.telegram.reopened.length === 1);
      assert.deepEqual(r.telegram.reopened, [[-100, 100]], 'same Topic');
      assert.deepEqual(host.injected, [['x', 'wake up', 'u']]);
      assert.deepEqual(host.senderIds, [String(ALICE)], 'the numeric sender id travels beside the username');
      assert.equal(cache()[`-100|${agent}:x`].closedAt, undefined, 'closedAt cleared');
      host.emit('prompt', { id: 'x', text: 'wake up' });   // the echo of the inject
      host.emit('final', { id: 'x', text: 'awake' });
      await until(() => r.telegram.sent.length === 3);
      await settle();
      assert.deepEqual(texts(r.telegram).slice(2), ['awake'], 'inject not echoed');
      assert.equal(r.telegram.topics.length, 1);

      r.at(40 * H);
      host.emit('down', { id: 'x' });
      await until(() => r.telegram.closed.length === 2);
      assert.equal(r.telegram.sent.length, 3, 'no message on end');
      r.at(40 * H + 23 * H); await r.bridge.sweepClosedTopics();
      assert.deepEqual(r.telegram.deleted, []);
      r.at(40 * H + 24 * H); await r.bridge.sweepClosedTopics();
      assert.deepEqual(r.telegram.deleted, [[-100, 100]]);
      assert.deepEqual(cache(), {});
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`${agent}: a restarted bridge re-attaches to the cached Topic; a closed one is reopened on resume`, async () => {
    const dir = tempDir('br-');
    const topicCacheFile = path.join(dir, 'topics.json');
    try {
      const a = make({ topicCacheFile });
      await live(a, agent, 'x');
      a.hosts[agent].emit('down', { id: 'x' });
      await until(() => a.telegram.closed.length === 1);
      const b = make({ topicCacheFile });
      await up(b, agent, 'x');
      b.hosts[agent].emit('final', { id: 'x', text: 'back' });
      await until(() => b.telegram.sent.length === 1);
      assert.deepEqual(b.telegram.topics, [], 'no new Topic');
      assert.deepEqual(b.telegram.reopened, [[-100, 100]]);
      assert.deepEqual([b.telegram.sent[0].text, b.telegram.sent[0].threadId], ['back', 100]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`${agent}: live events during bring-up wait for the backlog, minus turns it already had`, async () => {
    const r = make();
    let open;
    r.telegram.createForumTopic = () => new Promise((res) => { open = () => res({ message_thread_id: 100 }); });
    const host = r.hosts[agent];
    host.emit('up', { id: 'x', cwd: '/proj', backlog: [{ kind: 'prompt', text: 'hi', turnId: 'T1' }] });
    host.emit('prompt', { id: 'x', turnId: 'T1', text: 'hi' });
    host.emit('final', { id: 'x', turnId: 'T1', text: 'Hello!' });
    await until(() => open);
    open();
    await until(() => r.telegram.sent.length === 2);
    await settle();
    assert.deepEqual(texts(r.telegram), ['> hi', 'Hello!']);
  });

  test(`${agent}: an idle session up->down makes no Telegram call; the first activity creates the Topic`, async () => {
    const r = make();
    await up(r, agent, 'old');
    r.at(1000 * M); await r.bridge.closeIdle();
    r.hosts[agent].emit('down', { id: 'old' });
    await settle();
    assert.deepEqual([r.telegram.topics, r.telegram.sent, r.telegram.closed], [[], [], []]);
    await up(r, agent, 'idle');
    r.hosts[agent].emit('prompt', { id: 'idle', text: 'back again' });
    await until(() => r.telegram.sent.length === 1);
    assert.deepEqual(texts(r.telegram), ['> back again']);
    assert.equal(r.telegram.topics.length, 1);
  });

  test(`${agent}: the first activity creates the Topic with the status card as its first message, no explicit pin`, async () => {
    const r = make();
    r.hosts[agent].statusSnapshot = () => ({ state: 'running' });
    await up(r, agent, 'x');
    assert.deepEqual([r.telegram.topics, r.telegram.sent], [[], []], 'up alone stays silent');
    r.hosts[agent].emit('prompt', { id: 'x', text: 'hi' });
    await until(() => r.telegram.sent.length === 2);
    assert.equal(r.telegram.topics.length, 1);
    assert.ok(isCard(r.telegram.sent[0]), 'card first');
    assert.equal(r.telegram.sent[0].threadId, 100);
    assert.equal(r.telegram.sent[1].text, '> hi');
    assert.deepEqual(r.telegram.pinned, []);
    r.bridge.sessionDown(`${agent}:x`);
    await until(() => r.telegram.closed.length === 1);
    assert.match(r.telegram.edits.at(-1).text, /^Ended · since /);
    assert.equal(r.telegram.sent.length, 2, 'end is an edit, not a message');
  });

  test(`${agent}: approvals are notices by default; opt-in buttons honor only the allowlist`, async () => {
    const off = make({ alertGraceMs: 60000 });
    await live(off, agent, 'x');
    off.hosts[agent].emit('approval', { id: 'x', ref: 'r1', summary: '$ rm x', answerable: true });
    await until(() => off.telegram.sent.length === 2);
    assert.match(texts(off.telegram)[1], /answer locally or via official remote/);
    await off.bridge.handleUpdate({ callback_query: { id: 'q', data: 'ap:1:y', from: { id: ALICE } } });
    assert.deepEqual(off.hosts[agent].answered, []);

    const on = make({ config: { approvalsFromTelegram: true }, alertGraceMs: 60000 });
    await live(on, agent, 'x');
    on.hosts[agent].emit('approval', { id: 'x', ref: 'r1', summary: '$ rm x', answerable: true });
    await until(() => on.telegram.sent.length === 2);
    const post = on.telegram.sent[1];
    assert.match(post.replyMarkup.inline_keyboard[0][0].callback_data, /^ap:[a-f0-9]{32}:y$/);
    await on.bridge.handleUpdate(approvalCallback(post, MALLORY));
    assert.equal(on.telegram.answers.at(-1), 'not allowed');
    await on.bridge.handleUpdate(approvalCallback(post, ALICE, false));
    assert.deepEqual(on.hosts[agent].answered, [['r1', false, 'x']]);
    await on.bridge.handleUpdate(approvalCallback(post));
    assert.equal(on.telegram.answers.at(-1), 'control inactive');
    on.hosts[agent].emit('approval', { id: 'x', ref: 'r2', summary: 'perm', answerable: false });
    await until(() => on.telegram.sent.length === 3);
    assert.equal(on.telegram.sent[2].replyMarkup, undefined, 'unanswerable kinds never get buttons');
  });

  test(`${agent}: posts are silent; one still waiting after the grace mentions the human once`, async () => {
    const r = make();
    await live(r, agent, 'x');
    r.hosts[agent].emit('final', { id: 'x', text: 'done' });
    r.hosts[agent].emit('approval', { id: 'x', ref: 'r1', summary: '$ rm x', answerable: true });
    r.hosts[agent].emit('final', { id: 'x', text: 'boom', status: 'failed' });
    await until(() => r.telegram.sent.length === 5);
    assert.deepEqual(r.telegram.sent.slice(1).map((m) => m.alert ?? null), [null, null, null, [ALICE]]);
    assert.equal(r.telegram.sent.at(-1).text, 'waiting for you');
  });

  test(`${agent}: a failed turn is a plain line in the Topic and one alert for the dashboard bot's chat`, async () => {
    const alerts = [];
    const r = make({ onAlert: (a) => alerts.push(a) });
    await live(r, agent, 'x');
    r.hosts[agent].emit('final', { id: 'x', text: 'overloaded_error: 529', status: 'failed' });
    await until(() => alerts.length === 1);
    await new Promise((done) => setTimeout(done, 60));
    const post = r.telegram.sent.at(-1);
    assert.equal(post.text, '[failed] overloaded_error: 529');
    assert.equal(r.telegram.sent.some((m) => m.alert), false, 'nobody is mentioned in the Topic');
    assert.deepEqual(alerts, [{ kind: 'turn-failed', agent, project: 'proj', session: alerts[0].session, error: 'overloaded_error: 529',
      topic: { chatId: post.chatId, topicId: post.threadId, messageId: post.message_id } }]);
  });

  test(`${agent}: handled at the machine within the grace, nobody is mentioned`, async () => {
    const r = make({ alertGraceMs: 40 });
    await live(r, agent, 'x');
    r.hosts[agent].emit('approval', { id: 'x', ref: 'r1', summary: '$ rm x', answerable: true });
    r.at(10);
    r.hosts[agent].emit('final', { id: 'x', text: 'ran it' });
    await new Promise((done) => setTimeout(done, 80));
    assert.equal(r.telegram.sent.some((m) => m.alert), false);
  });
}

test('strangers are dropped; /status, /interrupt go through the host interface', async () => {
  const r = make();
  await live(r, 'codex', 't1');                         // topic 100
  await live(r, 'claude', 's1', { branch: 'dev' });     // topic 101
  const before = r.telegram.sent.length;
  await r.bridge.handleUpdate(msg(MALLORY, 'rm -rf /'));
  assert.deepEqual(r.hosts.codex.injected, []);
  assert.equal(r.telegram.sent.length, before);
  await r.bridge.handleUpdate(msg(ALICE, '/status@my_bot', 100));
  await until(() => texts(r.telegram).at(-1) === 'host-a · codex · t1 | proj | main: idle');
  await r.bridge.handleUpdate(msg(ALICE, '/interrupt', 100));
  await until(() => texts(r.telegram).at(-1) === 'interrupt sent');
  await r.bridge.handleUpdate(msg(ALICE, '/interrupt', 101));
  await until(() => /not available for claude/.test(texts(r.telegram).at(-1)));
});

test('an inject that fails is reported in the Topic', async () => {
  const r = make();
  r.hosts.claude.inject = async () => { throw new Error('channel disconnected'); };
  await live(r, 'claude', 's1');
  await r.bridge.handleUpdate(msg(ALICE, 'hello'));
  await until(() => texts(r.telegram).at(-1) === 'inject failed: channel disconnected');
});

test('a superseded session hands its Topic to the relaunch; the relaunch\'s own Topic is closed', async () => {
  const dir = tempDir('bridge-supersede-');
  try {
    const file = path.join(dir, 'topics.json');
    const r = make({ topicCacheFile: file });
    await live(r, 'claude', 'y');                     // topic 100
    await live(r, 'claude', 'x');                     // topic 101
    r.hosts.claude.emit('superseded', { id: 'x', from: 'y' });
    await until(() => r.logs.includes('supersede claude:y -> claude:x topic=100'));
    assert.equal(r.bridge.sessions.has('claude:y'), false);
    await until(() => r.telegram.closed.some(([, t]) => t === 101));
    await r.bridge.handleUpdate(msg(ALICE, 'hi after switch', 100));
    assert.deepEqual(r.hosts.claude.injected.at(-1), ['x', 'hi after switch', 'u']);
    await r.bridge.final('claude:x', 'answer');
    assert.equal(r.telegram.sent.at(-1).threadId, 100);
    const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(cache['-100|claude:x'].topicId, 100);
    assert.equal(cache['-100|claude:y'], undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an injected prompt that never echoes back is forgotten after 10 minutes', async () => {
  const r = make();
  await up(r, 'claude', 's1');
  await r.bridge.handleUpdate(msg(ALICE, 'yes'));
  r.at(11 * M);
  r.hosts.claude.emit('prompt', { id: 's1', text: 'yes' });
  await until(() => texts(r.telegram).at(-1) === '> yes');
});

test('notices post as plain messages; only those asking for the human alert', async () => {
  const r = make();
  await live(r, 'claude', 'x');
  r.hosts.claude.emit('notice', { id: 'x', text: 'Claude needs your permission to use Bash', alert: true });
  r.hosts.claude.emit('notice', { id: 'x', text: 'answered locally: Q? -> A' });
  await until(() => r.telegram.sent.length === 4);
  assert.deepEqual(texts(r.telegram).slice(1), ['Claude needs your permission to use Bash', 'answered locally: Q? -> A', 'waiting for you']);
  assert.deepEqual(r.telegram.sent.slice(1).map((m) => m.alert ?? null), [null, null, [ALICE]]);
});

test('progress lines post nothing; final is a new message', async () => {
  const r = make();
  await live(r, 'codex', 't1');
  const before = r.telegram.sent.length;
  r.at(10000); r.hosts.codex.emit('progress', { id: 't1', text: '$ ls' });
  r.at(20000); r.hosts.codex.emit('progress', { id: 't1', text: '$ npm test' });
  r.hosts.codex.emit('final', { id: 't1', text: 'All green', status: 'completed' });
  r.hosts.codex.emit('final', { id: 't1', text: '', status: 'interrupted' });
  await until(() => r.telegram.sent.length === before + 2);
  assert.equal(r.telegram.edits.length, 0);
  assert.deepEqual(texts(r.telegram).slice(before), ['All green', '[interrupted] (turn interrupted, no message)']);
});

test('Telegram drift: a Topic closed by hand is reopened, a deleted one recreated, then the post is resent', async () => {
  const r = make();
  await up(r, 'codex', 't1');
  const send = r.telegram.sendMessage;
  let fail = 'Bad Request: TOPIC_CLOSED';
  r.telegram.sendMessage = async (...a) => { if (fail) { const m = fail; fail = null; throw new Error(m); } return send(...a); };
  r.hosts.codex.emit('final', { id: 't1', text: 'one' });
  await until(() => texts(r.telegram).at(-1) === 'one');
  assert.deepEqual(r.telegram.reopened, [[-100, 100]]);
  fail = 'Bad Request: message thread not found';
  r.hosts.codex.emit('final', { id: 't1', text: 'two' });
  await until(() => texts(r.telegram).at(-1) === 'two');
  assert.equal(r.telegram.sent.at(-1).threadId, 101, 'posted in the recreated Topic');
});

test('sweep: rights errors logged once per distinct message, entry kept; 0 = never; untouched without closedAt', async () => {
  const dir = tempDir('br-');
  const topicCacheFile = path.join(dir, 'topics.json');
  try {
    fs.writeFileSync(topicCacheFile, JSON.stringify({
      '-100|codex:a': { topicId: 1, title: 'a', closedAt: 0 },
      '-100|codex:open': { topicId: 2, title: 'b' },
    }));
    const r = make({ topicCacheFile });
    let err = 'not enough rights';
    r.telegram.deleteForumTopic = async (c, id) => { if (err) throw new Error(err); r.telegram.deleted.push(id); return true; };
    r.at(25 * H);
    await r.bridge.sweepClosedTopics(); await r.bridge.sweepClosedTopics();
    err = 'fetch failed'; await r.bridge.sweepClosedTopics();
    assert.equal(r.logs.filter((l) => l.startsWith('deleteForumTopic')).length, 2);
    err = null; await r.bridge.sweepClosedTopics();
    assert.deepEqual(r.telegram.deleted, [1]);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(topicCacheFile, 'utf8'))), ['-100|codex:open']);
    const never = make({ topicCacheFile, config: { deleteClosedAfterHours: 0 } });
    assert.equal(await never.bridge.sweepClosedTopics(), 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a re-attach never binds to a Topic whose deletion is in flight', async () => {
  const dir = tempDir('br-');
  const topicCacheFile = path.join(dir, 'topics.json');
  try {
    fs.writeFileSync(topicCacheFile, JSON.stringify({ '-100|claude:s1': { topicId: 55, title: 't', closedAt: 0 } }));
    const r = make({ topicCacheFile });
    let release;
    r.telegram.deleteForumTopic = () => new Promise((res) => { release = res; });
    r.at(25 * H);
    const sweeping = r.bridge.sweepClosedTopics();
    await until(() => release);
    await up(r, 'claude', 's1');
    assert.notEqual(r.bridge.sessions.get('claude:s1').topicId, 55);
    await r.bridge.final('claude:s1', 'new answer');
    assert.equal(r.telegram.sent.at(-1).threadId, 100);
    release(true);
    await sweeping;
    assert.equal(r.bridge.sessions.get('claude:s1').topicId, 100);
    assert.equal(r.bridge.topics.get('-100|claude:s1').topicId, 100, 'old delete cannot remove replacement cache');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('failed in-flight deletion retains the old Topic retry without replacing the live binding', async () => {
  const dir = tempDir('br-');
  try {
    const topicCacheFile = path.join(dir, 'topics.json');
    fs.writeFileSync(topicCacheFile, JSON.stringify({ '-100|claude:s1': { topicId: 55, title: 'old', closedAt: 0 } }));
    const r = make({ topicCacheFile });
    let reject;
    r.telegram.deleteForumTopic = () => new Promise((res, rej) => { reject = rej; });
    r.at(25 * H);
    const sweeping = r.bridge.sweepClosedTopics();
    await until(() => reject);
    await live(r, 'claude', 's1');
    reject(new Error('offline')); await sweeping;
    r.telegram.deleteForumTopic = async (c, id) => { r.telegram.deleted.push([c, id]); };
    await r.bridge.sweepClosedTopics();
    assert.deepEqual(r.telegram.deleted, [[-100, 55]], 'failed cleanup remains retryable');
    assert.equal(r.bridge.topics.get('-100|claude:s1').topicId, 100);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a dismissed (non-main) session never gets a Topic; one it already had is closed quietly', async () => {
  const dir = tempDir('br-');
  const topicCacheFile = path.join(dir, 'topics.json');
  try {
    fs.writeFileSync(topicCacheFile, JSON.stringify({ '-100|codex:sub': { topicId: 77, title: 'host-a/codex/main #3' } }));
    const r = make({ topicCacheFile });
    r.at(5);
    r.hosts.codex.emit('dismiss', { id: 'sub' });
    r.hosts.codex.emit('dismiss', { id: 'never-had-one' });
    await until(() => r.telegram.closed.length === 1);
    await settle();
    assert.deepEqual([r.telegram.closed, r.telegram.sent], [[[-100, 77]], []]);
    assert.deepEqual(JSON.parse(fs.readFileSync(topicCacheFile, 'utf8'))['-100|codex:sub'], { topicId: 77, title: 'host-a/codex/main #3', closedAt: 5 });
    r.at(5 + 24 * H); await r.bridge.sweepClosedTopics();
    assert.deepEqual(r.telegram.deleted, [[-100, 77]], 'then deleted like any ended session');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('dashboardSessions lists only sessions with a Topic, by their name', async () => {
  const r = make();
  r.hosts.codex.statusSnapshot = () => ({ state: 'running' });
  await up(r, 'codex', 'quiet');
  await live(r, 'codex', 'busy', { name: 'G-integrator' });
  await live(r, 'codex', 'unnamed');
  const rows = Object.fromEntries(r.bridge.dashboardSessions().map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(rows).sort(), ['busy', 'unnamed'], 'a session without a Topic is not listed');
  assert.ok(Object.values(rows).every((x) => x.status === 'working'));
  assert.equal(rows.busy.name, 'G-integrator', 'the session name');
  const unnamed = r.bridge.sessions.get('codex:unnamed');
  assert.equal(rows.unnamed.name, unnamed.title, 'no name: the Topic title, never null');
  assert.notEqual(rows.unnamed.name, 'proj');
  await r.bridge.rename('codex:busy', 'G-renamed');
  assert.equal(r.bridge.dashboardSessions().find((s) => s.id === 'busy').name, 'G-renamed', 'a rename shows');
});

test('a Claude session seat names its dashboard entry, not its Topic title', async () => {
  const r = make();
  await live(r, 'claude', 'seated', { seat: 'team-b' });
  assert.equal(r.bridge.sessions.get('claude:seated').title, 'host-a · claude · seated | proj | main');
  assert.equal(r.bridge.dashboardSessions()[0].seat, 'team-b');
  await live(r, 'claude', 'base');
  assert.equal(r.bridge.dashboardSessions()[1].seat, null);
});

test('a failed Topic rename keeps the cached title and session, and is logged', async () => {
  const dir = tempDir('bridge-title-');
  try {
    const file = path.join(dir, 'topics.json');
    fs.writeFileSync(file, JSON.stringify({ '-100|codex:s': { topicId: 77, title: 'host-a/codex/main #4' } }));
    const r = make({ topicCacheFile: file });
    r.telegram.editForumTopic = async () => { throw new Error('not enough rights'); };
    await up(r, 'codex', 's');
    const s = r.bridge.sessions.get('codex:s');
    assert.deepEqual([s.topicId, s.title], [77, 'host-a/codex/main #4']);
    assert.ok(r.logs.some((l) => /editForumTopic: not enough rights/.test(l)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const QS = [{ id: 'q1', header: 'Color', question: 'Which color?', isOther: false, isSecret: false, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: '' }] },
  { id: 'q2', header: 'Name', question: 'Name it', isOther: true, isSecret: false, options: null }];
const tap = (post, from = ALICE, i = 0) => ({ callback_query: { id: 'q', from: { id: from }, data: post.replyMarkup.inline_keyboard[i][0].callback_data,
  message: { chat: { id: post.chatId }, message_id: post.message_id, message_thread_id: post.threadId, text: post.text } } });

for (const agent of HOSTS) {
  test(`${agent}: questions get one button per option and text replies, without the approvals opt-in`, async () => {
    const r = make();
    await live(r, agent, 'x');
    await r.bridge.question(`${agent}:x`, { ref: 'ref1', questions: QS, answerable: true });
    const [first, second] = r.telegram.sent.slice(-2);
    assert.match(first.text, /Which color?/);
    assert.deepEqual(first.replyMarkup.inline_keyboard.map((row) => row[0].text), ['Red', 'Blue']);
    assert.equal(first.alert, undefined, 'silent: the mention follows only if still unanswered');
    assert.match(second.text, /Name it\n\(reply with text to answer\)$/);
    assert.equal(second.replyMarkup, undefined);
    await r.bridge.handleUpdate(tap(first, MALLORY, 1));
    await r.bridge.handleUpdate({ callback_query: { ...tap(first, ALICE, 1).callback_query, message: { ...tap(first).callback_query.message, message_id: 999 } } });
    assert.deepEqual(r.telegram.answers, ['not allowed', 'control inactive']);
    await r.bridge.handleUpdate(tap(first, ALICE, 1));
    assert.equal(r.telegram.answers.at(-1), 'answered');
    assert.match(r.telegram.edits.at(-1).text, /-> Blue/);
    assert.deepEqual(r.hosts[agent].questionAnswers, [], 'sent only once every question is answered');
    await r.bridge.handleUpdate(msg(ALICE, 'Fido'));
    assert.deepEqual(r.hosts[agent].questionAnswers, [['ref1', { q1: ['Blue'], q2: ['Fido'] }, 'x']]);
    assert.deepEqual(r.hosts[agent].injected, [], 'a text answer is not a prompt');
    await r.bridge.handleUpdate(tap(first, ALICE, 0));
    assert.equal(r.telegram.answers.at(-1), 'control inactive', 'answered once');
    await r.bridge.handleUpdate(msg(ALICE, 'next task'));
    assert.equal(r.hosts[agent].injected.length, 1);
  });
}

test('a button answer is the human acting: it deletes the standing mention', async () => {
  const r = make();
  await live(r, 'claude', 'x');
  await r.bridge.question('claude:x', { ref: 'ref1', questions: [QS[0]], answerable: true });
  const post = r.telegram.sent.at(-1);
  await until(() => r.telegram.sent.at(-1).text === 'waiting for you');
  const nudge = r.telegram.sent.at(-1);
  await r.bridge.handleUpdate(tap(post, ALICE, 1));
  assert.equal(r.telegram.answers.at(-1), 'answered');
  assert.deepEqual(r.telegram.deletedMessages, [[nudge.chatId, nudge.message_id]]);
  assert.equal(r.bridge.dashboardSessions()[0].mention, false);
});

test('a button answer within the grace cancels the mention', async () => {
  const r = make({ alertGraceMs: 40 });
  await live(r, 'claude', 'x');
  await r.bridge.question('claude:x', { ref: 'ref1', questions: [QS[0]], answerable: true });
  await r.bridge.handleUpdate(tap(r.telegram.sent.at(-1), ALICE, 0));
  await new Promise((done) => setTimeout(done, 80));
  assert.equal(r.telegram.sent.some((m) => m.alert), false);
});

test('a question only answerable locally is posted without controls; replies stay prompts', async () => {
  const r = make();
  await live(r, 'claude', 'x');
  await r.bridge.question('claude:x', { ref: 'r', questions: QS, answerable: false });
  const post = r.telegram.sent.at(-1);
  assert.match(post.text, /answer it in the terminal/);
  assert.doesNotMatch(post.text, /@/, "info-only notice mentions nobody");
  assert.match(post.text, /Which color\?\n- Red: warm\n- Blue\n\n\[Name\] Name it$/);
  assert.equal(post.replyMarkup, undefined);
  await r.bridge.handleUpdate(msg(ALICE, 'hello'));
  assert.equal(r.hosts.claude.injected.length, 1);
});

test('a question answered locally first withdraws its controls; an undeliverable one is released', async () => {
  const r = make();
  await live(r, 'codex', 'x');
  await r.bridge.question('codex:x', { ref: 'r', questions: QS.slice(0, 1), answerable: true });
  const post = r.telegram.sent.at(-1);
  r.hosts.codex.emit('question-resolved', { ref: 'r' });
  await r.bridge.handleUpdate(tap(post));
  assert.equal(r.telegram.answers.at(-1), 'control inactive');
  const quiet = make({ config: { fallbackChatId: null } });
  await quiet.bridge.sessionUp('claude', { id: 'y', cwd: '/elsewhere' });
  await quiet.bridge.question('claude:y', { ref: 'r2', questions: QS, answerable: true });
  assert.deepEqual(quiet.hosts.claude.released, [['r2', 'y']]);
});

test('waiting-input reads Needs input', async () => {
  const r = make();
  r.hosts.codex.statusSnapshot = () => ({ state: 'waiting-input' });
  await live(r, 'codex', 'q');
  assert.equal(r.bridge.dashboardSessions()[0].status, 'needs_input');
});

test('sweep: an open Topic no registered session holds is closed as an orphan, then ages out', async () => {
  const dir = tempDir('br-');
  const topicCacheFile = path.join(dir, 'topics.json');
  try {
    fs.writeFileSync(topicCacheFile, JSON.stringify({
      '-100|claude:dead': { topicId: 8, title: 'dead' },
      '-100|claude:s1': { topicId: 9, title: 'live' },
    }));
    const r = make({ topicCacheFile });
    await up(r, 'claude', 's1');
    r.at(H);
    await r.bridge.sweepClosedTopics();
    assert.deepEqual(r.telegram.closed, [], 'startup sweep leaves orphans alone: sessions still re-registering');
    await r.bridge.sweepClosedTopics({ orphans: true });
    await until(() => r.telegram.closed.length === 1);
    assert.deepEqual(r.telegram.closed, [[-100, 8]]);
    assert.equal(r.bridge.topics.get('-100|claude:dead').closedAt, H);
    assert.equal(r.bridge.topics.get('-100|claude:s1').closedAt, undefined, 'a held Topic is not an orphan');
    r.at(25 * H); await r.bridge.sweepClosedTopics({ orphans: true });
    assert.deepEqual(r.telegram.deleted, [[-100, 8]]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sweep: an idle-closed Topic of a still-registered session is deleted too; new activity makes a fresh one', async () => {
  const r = make();
  await up(r, 'codex', 't1');
  await r.bridge.final('codex:t1', 'hello');
  r.at(31 * M); await r.bridge.closeIdle();
  await until(() => r.telegram.closed.length === 1);
  r.at(31 * M + 24 * H);
  assert.equal(await r.bridge.sweepClosedTopics(), 1);
  assert.deepEqual(r.telegram.deleted, [[-100, 100]]);
  await r.bridge.final('codex:t1', 'back');
  assert.equal(r.telegram.sent.at(-1).threadId, 101);
  assert.deepEqual(r.telegram.reopened, []);
});

test('fleet snapshot: native status, Topic only once confirmed, no cwd, ended sessions gone', async () => {
  const r = make();
  r.hosts.codex.statusSnapshot = () => ({ state: 'waiting-approval' });
  await up(r, 'codex', 'lazy');
  await live(r, 'codex', 'quiet');
  await live(r, 'claude', 'busy', { seat: 'team-a' });
  const snap = Object.fromEntries(r.bridge.dashboardSessions().map((s) => [s.id, s]));
  assert.equal(snap.lazy, undefined, 'lazy Topic: not listed before activity');
  assert.equal(snap.quiet.status, 'needs_approval');
  assert.equal(snap.busy.seat, 'team-a');
  assert.equal(snap.busy.status, 'unknown', 'a host without a snapshot is not guessed');
  assert.deepEqual(snap.busy.topic, { chatId: -100, topicId: r.bridge.sessions.get('claude:busy').topicId, closed: false, lastPost: r.telegram.sent.at(-1).message_id });
  assert.ok(!JSON.stringify(snap).includes('/proj'), 'no cwd');
  r.hosts.codex.statusSnapshot = () => null;
  assert.equal(r.bridge.dashboardSessions().find((s) => s.id === 'quiet').status, 'unknown', 'a missing snapshot does not break the export');
  r.bridge.sessionDown('codex:quiet');
  assert.deepEqual(r.bridge.dashboardSessions().map((s) => s.id), ['busy']);
});

test('the session name leads the Topic title and a rename retitles the Topic', async () => {
  assert.equal(topicTitle({ name: 'fix login', display: 'host-a · codex · x', project: 'proj', branch: 'main' }), 'fix login | host-a · codex · x | proj | main');
  assert.equal(topicTitle({ name: '  ', display: 'host-a · codex · x', project: 'proj', branch: 'main' }), 'host-a · codex · x | proj | main');
  const r = make();
  await live(r, 'codex', 'x', { name: 'first' });
  assert.equal(r.telegram.topics.at(-1)[1], 'first | host-a · codex · x | proj | main');
  r.hosts.codex.emit('name', { id: 'x', name: 'second\nline' });
  await until(() => r.telegram.renamed.length === 1);
  assert.equal(r.telegram.renamed[0][2], 'second line | host-a · codex · x | proj | main');
  assert.equal(r.bridge.dashboardSessions()[0].name, 'second line');
});

test('unread counts what reached the Topic since the human spoke; a mention is deleted once followed', async () => {
  const r = make();
  await live(r, 'codex', 'x');   // the prompt typed at the machine: read
  assert.equal(r.bridge.dashboardSessions()[0].unread, 0);
  r.hosts.codex.emit('final', { id: 'x', text: 'boom', status: 'failed' });
  await until(() => r.telegram.sent.at(-1).text === 'waiting for you');
  const nudge = r.telegram.sent.at(-1);
  assert.equal(r.bridge.dashboardSessions()[0].unread, 1, 'the mention is the @, not a message to read');
  assert.equal(r.bridge.dashboardSessions()[0].mention, true);
  r.hosts.codex.emit('final', { id: 'x', text: 'recovered' });
  await until(() => r.telegram.deletedMessages?.length === 1);
  assert.deepEqual(r.telegram.deletedMessages[0], [nudge.chatId, nudge.message_id]);
  assert.equal(r.bridge.dashboardSessions()[0].mention, false);
  assert.equal(r.bridge.dashboardSessions()[0].unread, 2);
  await r.bridge.handleUpdate(msg(ALICE, 'thanks', r.bridge.sessions.get('codex:x').topicId));
  assert.equal(r.bridge.dashboardSessions()[0].unread, 0);
  assert.ok(!('last' in r.bridge.dashboardSessions()[0]), 'no message text leaves the host');
});

test('a report replaces the one before it, and an answer or a prompt ends the row', async () => {
  const r = make();
  await live(r, 'codex', 'x');
  const say = async (text, unasked) => {
    r.hosts.codex.emit('final', { id: 'x', text, unasked });
    await until(() => r.telegram.sent.at(-1).text === text);
    await settle();
    return [-100, r.telegram.sent.at(-1).message_id];
  };
  const gone = () => (r.telegram.deletedMessages ?? []).map(([, id]) => id);
  const [, one] = await say('woken once', true);
  const [, two] = await say('woken twice', true);
  assert.deepEqual(gone(), [one]);
  const s = r.bridge.dashboardSessions()[0];
  assert.deepEqual([s.unread, s.topic.firstUnread], [1, two], 'one message to read, and it exists');
  await say('the answer to a person', false);
  await say('woken again', true);
  assert.deepEqual(gone(), [one], 'PLANTED CONTROL: neither the answer nor the report before it is deleted');
});

test('the dashboard can open a Topic at its first unread post or its latest, and knows when it last posted', async () => {
  const r = make();
  await live(r, 'codex', 'x');
  const first = r.bridge.dashboardSessions()[0];
  assert.equal(first.topic.firstUnread, undefined, 'the prompt at the machine is read');
  assert.equal(first.topic.lastPost, r.telegram.sent.at(-1).message_id);
  r.hosts.codex.emit('final', { id: 'x', text: 'one' });
  await until(() => r.telegram.sent.at(-1).text === 'one');
  const one = r.telegram.sent.at(-1).message_id;
  r.hosts.codex.emit('final', { id: 'x', text: 'two' });
  await until(() => r.telegram.sent.at(-1).text === 'two');
  const s = r.bridge.dashboardSessions()[0];
  assert.deepEqual([s.topic.firstUnread, s.topic.lastPost, s.unread, s.posted], [one, r.telegram.sent.at(-1).message_id, 2, 2]);
  assert.ok(Number.isFinite(Date.parse(s.lastPostAt)));
  const thanks = msg(ALICE, 'thanks', r.bridge.sessions.get('codex:x').topicId);
  thanks.message.message_id = 9999;
  await r.bridge.handleUpdate(thanks);
  const read = r.bridge.dashboardSessions()[0];
  assert.deepEqual([read.topic.firstUnread, read.unread, read.posted], [undefined, 0, 2], 'posted only grows');
  assert.equal(read.topic.lastPost, 9999, 'a message the human wrote in the Topic is the latest');
});

test('a standing mention and the unread count survive a daemon restart', async () => {
  const dir = tempDir('bridge-mention-');
  try {
    const file = path.join(dir, 'topics.json');
    const a = make({ topicCacheFile: file });
    await live(a, 'codex', 'x');
    a.hosts.codex.emit('final', { id: 'x', text: 'boom', status: 'failed' });
    await until(() => a.telegram.sent.at(-1).text === 'waiting for you');
    const nudge = a.telegram.sent.at(-1);
    await settle();
    const b = make({ topicCacheFile: file });   // the replacement daemon
    await up(b, 'codex', 'x');
    assert.deepEqual([b.bridge.dashboardSessions()[0].unread, b.bridge.dashboardSessions()[0].mention], [1, true]);
    b.hosts.codex.emit('final', { id: 'x', text: 'recovered' });
    await until(() => b.telegram.deletedMessages?.length === 1);
    assert.deepEqual(b.telegram.deletedMessages[0], [nudge.chatId, nudge.message_id], 'the old daemon\'s mention is still deleted');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const [how, act] of [
  ['the session runs again (handled at the machine)', (r, set) => { set('running'); r.hosts.codex.emit('status', { id: 'x' }); }],
  ['the session ends', (r) => r.bridge.sessionDown('codex:x')],
]) {
  test(`a standing mention is deleted when ${how}, before anything new is posted`, async () => {
    const r = make();
    let state = 'idle';
    r.hosts.codex.statusSnapshot = () => ({ state });
    await live(r, 'codex', 'x');
    r.hosts.codex.emit('final', { id: 'x', text: 'boom', status: 'failed' });
    await until(() => r.telegram.sent.at(-1).text === 'waiting for you');
    const nudge = r.telegram.sent.at(-1);
    const posts = r.telegram.sent.length;
    act(r, (v) => { state = v; });
    await until(() => r.telegram.deletedMessages?.length === 1);
    assert.deepEqual(r.telegram.deletedMessages[0], [nudge.chatId, nudge.message_id]);
    assert.equal(r.telegram.sent.length, posts, 'nothing new was posted');
  });
}

test('cardWho: agent, seat when set, machine — the part the pin bar shows', () => {
  assert.equal(cardWho({ agent: 'claude', seat: 'w' }, 'm'), 'claude w on m');
  assert.equal(cardWho({ agent: 'codex', seat: null }, 'm'), 'codex on m');
  assert.equal(cardWho({ agent: 'claude', seat: null, provider: 'deepseek' }, 'm'), 'claude via deepseek on m');
});

test('cardDetail: the pinned card names the account and its use, and the machine load', () => {
  const accounts = [{ key: 'k', agent: 'claude', aliases: ['w'], email: 'a@example.com', windows: [{ k: '5h', used: 40.4 }, { k: '7d', used: 12 }] }];
  const resources = { cpu: 30, mem: { used: 8 * 1024 ** 3, total: 32 * 1024 ** 3 }, gpus: [{ util: 5, memUsed: 1024 ** 3, memTotal: 24 * 1024 ** 3 }] };
  assert.deepEqual(cardDetail({ agent: 'claude', seat: 'w' }, { accounts, resources }),
    ['Account: a@example.com · used 5h 40% · 7d 12%', 'Machine: CPU 30% · RAM 8.0/32 GB · GPU 5% 1.0/24 GB']);
  assert.deepEqual(cardDetail({ agent: 'codex', seat: null }, { accounts }), []);
  // ccds spends the DeepSeek balance, not the Claude seat of its config dir.
  const balance = { key: 'api:deepseek:default', kind: 'balance', provider: 'deepseek', label: null, error: null, balances: [{ currency: 'CNY', amount: 457.2 }] };
  assert.deepEqual(cardDetail({ agent: 'claude', seat: 'w', provider: 'deepseek' }, { accounts: [...accounts, balance] }),
    ['Account: deepseek · 457.20 CNY']);
});

test('the dashboard hears what a waiting session waits for', async () => {
  const r = make();
  r.hosts.codex.statusSnapshot = () => ({ state: 'waiting-approval', waiting: '$ rm -rf build' });
  await live(r, 'codex', 'x');
  const [s] = r.bridge.dashboardSessions();
  assert.equal(s.status, 'needs_approval');
  assert.equal(s.waiting, '$ rm -rf build');
});

// The daemon's change check compares bridgeConfigRevision() -- the SETTINGS -- against the
// fingerprint it started with; ensure.mjs compares the same against runtime.json. Fingerprinting
// the merged config (which also carries the allowlist from the channel declaration) at start read
// as a change every minute: the live daemon handed itself over every minute (2026-11-17), losing
// whatever it held in memory each time.
test('the daemon fingerprints its config exactly as its change check and ensure.mjs do', () => {
  const src = fs.readFileSync(new URL('./daemon.mjs', import.meta.url), 'utf8');
  const fingerprints = [...src.matchAll(/bridgeConfigRevision\(([^)]*)\)/g)].map((m) => m[1].trim());
  assert.ok(fingerprints.length >= 2, 'PLANTED CONTROL: the scan sees the start fingerprint and the check');
  assert.deepEqual(fingerprints.filter(Boolean), [], `every fingerprint is bridgeConfigRevision() of the settings, never of a merged config: ${fingerprints.join(' | ')}`);
  assert.match(src, /configRevision: startConfig/, 'runtime.json carries the same fingerprint the check compares');
});
