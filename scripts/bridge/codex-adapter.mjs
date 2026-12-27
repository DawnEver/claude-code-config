// scripts/bridge/codex-adapter.mjs — the bridge as one more client of the shared Codex
// app-server daemon (docs/harness-architecture.md §4, §11).
//
// Transport: `codex app-server proxy` relays stdio to the daemon's control socket, and the
// socket speaks WebSocket (see ws-stream.mjs), so JSON-RPC messages ride text frames.
// Liveness is probed with `codex app-server daemon version` — never by the socket file,
// which survives a dead daemon.
//
// Live sessions = `thread/loaded/list` (threads the daemon holds in memory). Each is
// subscribed with `thread/resume`, which only works for persisted (non-ephemeral) threads.
// Emits the host-neutral events documented in daemon.mjs.
//
// Method names verified against `codex app-server generate-json-schema` (codex-cli 0.159.3).

import { EventEmitter } from 'events';
import { spawn, execFile } from '../shared/child-process.mjs';
import { ownIdentityEnv } from '../shared/harness-env.mjs';
import { WsStreamClient } from './ws-stream.mjs';
import { JsonRpcPeer } from './jsonrpc.mjs';
import { BRIDGE_DEFAULTS } from './context.mjs';
import { isProvider } from '../shared/dashboard-schema.mjs';
import { ActivityBoard } from './activity-board.mjs';
import { codexHomes, codexHomeKey, codexHomeLabel } from '../shared/codex-home.mjs';
import { isLocalProvider } from '../shared/local-only.mjs';

const COMMAND_END = { completed: 'completed', failed: 'failed', declined: 'stopped' };
// A command run by PowerShell (a path to it, quoted or not, or the bare name), and the script it runs.
const POWERSHELL = /^\s*(?:"[^"]*[\\/])?(?:[^\s"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?"?(?:\s|$)/i;
const POWERSHELL_BODY = /^\s*(?:"[^"]*"|\S+)\s+(?:-\w+\s+)*-(?:Command|c)\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(.+))$/i;
const AGENT_RUNNING = ['pendingInit', 'running'];
const AGENT_END = { completed: 'completed', errored: 'failed', interrupted: 'stopped', shutdown: 'stopped' };

/**
 * A thread item as tasks (activity-board.mjs): a command runs from its `inProgress` item to its last;
 * each subagent a collab call names (spawn, wait, close, ...) by its thread, as `agentsStates`
 * says. A subagent's label is the prompt it was spawned with.
 */
export function trackItem(board, item, at) {
  if (item?.type === 'commandExecution' && typeof item.id === 'string') {
    // Its kind by what runs it: a PowerShell (as Codex runs a command on Windows), else a shell. A
    // unified-exec session is a terminal kept open: it runs in the background of the turn.
    const kind = POWERSHELL.test(item.command ?? '') ? 'powershell' : 'shell';
    // A PowerShell is labeled by the script it runs, not by the path to powershell.exe.
    const body = kind === 'powershell' ? POWERSHELL_BODY.exec(item.command) : null;
    board.start(item.id, { kind, label: body ? body[1] ?? body[2] ?? body[3] : item.command, background: item.source === 'unifiedExecStartup',
      at: item.status === 'inProgress' ? at : at - (item.durationMs ?? 0) });
    if (COMMAND_END[item.status]) board.end(item.id, { status: COMMAND_END[item.status], at });
  }
  if (item?.type === 'collabAgentToolCall') {
    for (const [thread, state] of Object.entries(item.agentsStates ?? {})) {
      // A subagent is not the turn's: it runs on past it, until Codex says it stopped (here, or its thread's status: reconcileAgents).
      board.start(thread, { kind: 'agent', label: item.tool === 'spawnAgent' ? item.prompt ?? '' : '', at, background: true });
      if (!AGENT_RUNNING.includes(state?.status) && AGENT_END[state?.status]) board.end(thread, { status: AGENT_END[state.status], at });
    }
  }
}

/** A subagent thread this young may not have started its first turn: idle then is not stopped. */
const AGENT_GRACE_MS = 60000;
const AGENT_STOPPED = new Set(['idle', 'systemError', 'notLoaded']);

const QUOTA_REFRESH_MS = 5 * 60000;
// Codex keeps a thread in memory ("loaded") long after its last client left (an idle one is
// never unloaded in practice), and says nothing about who holds it: loaded is a cache, not
// presence. Activity is the only presence signal Codex gives. So a thread quiet this long, or
// in systemError, is released: unsubscribed and down. A released thread is watched with
// `thread/read` (no subscription) and comes back up when it is active or updated since.
const IDLE_RELEASE_MS = 10 * 60000;
const isCodexBucket = (l) => Boolean(l) && (l.limitId ?? 'codex') === 'codex';
const dropNulls = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));
const IS_WIN = process.platform === 'win32';

/** Approval requests whose response is `{ decision: 'accept' | 'decline' }`. */
const ANSWERABLE_APPROVALS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
]);
const APPROVAL_RE = /requestApproval$|^(applyPatchApproval|execCommandApproval)$/;

/**
 * Resume an unloaded thread out of a turn with `text` as its prompt: `codex exec resume <thread> -`, the prompt on
 * stdin (never through the shell). Resolves on exit 0, rejects naming the exit and stderr.
 */
export function execResume(threadId, text, { env = process.env, spawnFn = spawnCodex } = {}) {
  return new Promise((resolve, reject) => {
    if (!/^[A-Za-z0-9-]+$/.test(threadId)) { reject(new Error(`not a thread id: ${threadId}`)); return; }
    const child = spawnFn(['exec', 'resume', threadId, '-'], { stdio: ['pipe', 'ignore', 'pipe'], env });
    let err = '';
    child.stderr?.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`codex exec resume exited ${code}: ${err.trim()}`))));
    child.stdin.end(text);
  });
}

/** Spawn `codex <args>`; Windows needs a shell to resolve the npm `.cmd` shim. */
export function spawnCodex(args, opts = {}) {
  return IS_WIN
    ? spawn(['codex', ...args].join(' '), { shell: true, windowsHide: true, ...opts })
    : spawn('codex', args, opts);
}

export function probeDaemon(env = process.env) {
  return new Promise((resolve) => {
    const cmd = IS_WIN ? 'codex app-server daemon version' : 'codex';
    const args = IS_WIN ? [] : ['app-server', 'daemon', 'version'];
    execFile(cmd, args, { shell: IS_WIN, windowsHide: true, timeout: 20000, env }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const v = JSON.parse(stdout);
        resolve(v.status === 'running' ? v : null);
      } catch { resolve(null); }
    });
  });
}

/** Default connector: proxy child + WebSocket framing, to `env`'s CODEX_HOME's app-server. Returns a message transport. */
function connectProxy(env = process.env) {
  const child = spawnCodex(['app-server', 'proxy'], { stdio: ['pipe', 'pipe', 'pipe'], env });
  const ws = new WsStreamClient(child.stdout, child.stdin);
  child.on('exit', () => ws.emit('close'));
  return {
    onOpen: (fn) => ws.once('open', fn),
    onMessage: (fn) => ws.on('message', fn),
    onClose: (fn) => ws.once('close', fn),
    send: (t) => ws.send(t),
    close: () => { ws.close(); child.kill(); },
  };
}

function oneLine(s, max = 160) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** Compact progress line for a completed item, or null for items not worth a line. */
export function progressLine(item) {
  switch (item?.type) {
    case 'commandExecution': return null; // Commands/output stay local; approvals are separate.
    case 'fileChange': {
      const n = Array.isArray(item.changes) ? item.changes.length : 0;
      return `edited ${n || 'some'} file${n === 1 ? '' : 's'}`;
    }
    case 'mcpToolCall': return `tool ${item.server ?? ''}/${item.tool ?? ''}`.trim();
    case 'webSearch': return `search ${oneLine(item.query, 80)}`;
    default: return null;
  }
}

const promptText = (item) => (item.content ?? []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n').trim();

/**
 * Every agent message of the turn, commentary included: what the agent said along the way is
 * part of the conversation. Native item order and IDs are authoritative.
 */
function finalText(items = []) {
  const messages = new Map();
  for (const item of items) {
    if (item?.type !== 'agentMessage') continue;
    messages.set(item.id ?? Symbol(), item);
  }
  return [...messages.values()].map((item) => item.text ?? '').filter((text) => text.trim()).join('\n\n');
}

/**
 * Turns a session ran before the bridge subscribed to it — the opening prompt of a fresh
 * thread lands before the next poll. Only turns that started after the bridge connected
 * count, so a bridge restart never replays a thread's whole history.
 * @returns {{kind: 'prompt'|'final', text: string, status?: string, turnId: string|null}[]}
 */
export function backlogSince(turns = [], sinceMs) {
  const out = [];
  for (const t of turns) {
    if (!t?.startedAt || t.startedAt * 1000 < sinceMs) continue;
    for (const item of t.items ?? []) {
      if (item.type === 'userMessage') { const text = promptText(item); if (text) out.push({ kind: 'prompt', text, turnId: t.id ?? null }); }
    }
    if (t.status !== 'inProgress') out.push({ kind: 'final', text: finalText(t.items), status: t.status, turnId: t.id ?? null });
  }
  return out;
}

/** A SessionSource's kind: the string itself, an object source's key, `unknown` when absent. */
function sourceKind(src) {
  if (typeof src === 'string') return src;
  if (src && typeof src === 'object') return Object.keys(src)[0] ?? 'unknown';
  return 'unknown';
}

/**
 * Only main sessions are bridged: a top-level thread (no `parentThreadId`) whose source kind
 * is allowed by `bridge.codexSources` (default `cli`). A user fork (`forkedFromId`, no
 * parent) counts by its own source.
 */
export function isMainSession(thread, sources = BRIDGE_DEFAULTS.codexSources, isLocal = isLocalProvider) {
  return !thread?.parentThreadId && sources.includes(sourceKind(thread?.source)) && !isLocal(thread?.modelProvider);
}

export class CodexAdapter extends EventEmitter {
  constructor({ connect = connectProxy, probe = probeDaemon, clientName = 'cc-config-bridge', now = Date.now, resumeRetryMs = 3000, sources = BRIDGE_DEFAULTS.codexSources, localObserver = null, isLocalProvider: isLocal = isLocalProvider,
    home = null, refPrefix = '', wake = null, resumeOut = execResume, ownEnv = (env) => ownIdentityEnv('codex', env) } = {}) {
    super();
    // `wake({session, deliver, refused})`: keeps the thread's forge await armed (scripts/shared/forge-wake.mjs) while
    // the thread is idle -- loaded and idle, or released -- so a forge event starts a turn (D319 #3). null: off.
    this.wake = wake;
    this.wakes = new Map();       // threadId -> ForgeWake
    this.resumeOut = resumeOut;
    this.isLocalProvider = isLocal;
    // `home`: the CODEX_HOME whose shared app-server this attaches to (null: the inherited one).
    // Every codex it spawns (probe, proxy, exec resume -- and the daemon a proxy starts, which outlives this bridge)
    // carries only Codex's identity: the bridge itself runs under a Claude session's env (harness-env.mjs).
    this.env = ownEnv(home ? { ...process.env, CODEX_HOME: home } : process.env);
    this.refPrefix = refPrefix;   // keeps approval/question refs unique across adapters (CodexHomes)
    this.sources = sources;
    this.agent = 'codex';
    this.now = now;
    this.resumeRetryMs = resumeRetryMs;
    this.connectedAt = Infinity;
    this.pending = new Map();    // threadId -> the notifications held while it is being subscribed
    this.skipped = new Set();    // ephemeral or non-main threads: never subscribed
    this.connect = connect;
    this.probe = probe;
    this.clientName = clientName;
    this.rpc = null;
    this.connection = 0;
    this.released = new Map();    // threadId -> Codex updatedAt when released: watched, not subscribed
    this.threads = new Map();     // threadId -> { cwd, branch, status, activeTurnId, agentMessages }
    this.approvals = new Map();   // key -> { rpcId, method, threadId }
    this.questions = new Map();   // key -> { rpcId, threadId, answerable, submitted? } (item/tool/requestUserInput)
    this.quota = null;            // { limits: RateLimitSnapshot, at, resetCredits } for the dashboard's quota (quota.mjs)
    this.account = null;          // { email, plan } of the ChatGPT login, for the same report
    this.accountAt = null;        // when `account` was read: its own clock, apart from quota pushes
    this.localObserver = localObserver;
    this.loadedIds = new Set(); // Retained across outages: never mirror shared threads twice.
    for (const kind of ['up', 'down', 'prompt', 'message', 'notice', 'progress', 'final', 'status', 'warn'])
      localObserver?.on(kind, e => this.emit(kind, e));
  }

  /** Attach to the daemon. Resolves false (no throw) when it is not running. */
  async start() {
    if (this.rpc) return true;
    if (!(await this.probe(this.env))) return false;
    const connection = ++this.connection;
    const t = this.connect(this.env);
    const rpc = new JsonRpcPeer((s) => t.send(s), {
      onRequest: (m, p, id) => { if (this.rpc === rpc) return this.#onServerRequest(m, p, id); },
      onNotification: (m, p) => { if (this.rpc === rpc) this.#onNotification(m, p); },
    });
    t.onMessage((s) => rpc.receive(s));
    t.onClose(() => {
      rpc.failAll();
      if (this.rpc !== rpc) return;
      this.rpc = null;
      this.quota = null;   // a dead feed must not look fresh
      this.account = null;
      this.accountAt = null;
      for (const id of [...this.threads.keys()]) this.#drop(id);
      this.pending.clear();
      this.skipped.clear();
      this.released.clear();
      for (const id of [...this.wakes.keys()]) this.#unwake(id);
    });
    await new Promise((resolve) => t.onOpen(resolve));
    await rpc.request('initialize', { clientInfo: { name: this.clientName, version: '1' } });
    if (connection !== this.connection) return false;
    rpc.notify('initialized');
    this.rpc = rpc;
    this.transport = t;
    this.connectedAt = this.now();
    return true;
  }

  stop() { this.transport?.close(); for (const id of [...this.wakes.keys()]) this.#unwake(id); }

  /** Arm the thread's forge wake while it is idle (loaded idle, or released); disarm it otherwise. */
  #syncWake(threadId) {
    if (!this.wake) return;
    const th = this.threads.get(threadId);
    const idle = th ? th.status?.type === 'idle' : this.released.has(threadId);
    if (!idle) { this.#unwake(threadId); return; }
    if (this.wakes.has(threadId)) return;
    this.wakes.set(threadId, this.wake({ session: threadId, deliver: (text) => this.#wakeWith(threadId, text),
      refused: (text) => this.emit('warn', `forge wake ${threadId}: ${text}`) }).start());
  }

  #unwake(threadId) { this.wakes.get(threadId)?.stop(); this.wakes.delete(threadId); }

  /** Forge events out of a turn: a loaded thread starts one through the app-server; a released one is resumed. */
  async #wakeWith(threadId, text) {
    if (this.threads.has(threadId)) { await this.inject(threadId, text); return; }
    await this.resumeOut(threadId, text, { env: this.env });
  }

  /** Reconcile subscriptions with the daemon's loaded threads. */
  async refresh() {
    try { await this.#refreshShared(); }
    finally {
      for (const id of [...this.threads.keys(), ...this.pending.keys(), ...this.skipped, ...this.released.keys()]) this.loadedIds.add(id);
      await this.localObserver?.refresh(this.loadedIds);
    }
  }

  async #refreshShared() {
    const rpc = this.rpc;
    if (!rpc) return;
    // The account is re-read on its own clock: quota pushes keep the quota fresh but say nothing
    // of a login change. A changed account re-reads its quota too, so the change is recorded.
    let changed = false;
    if (this.accountAt === null || this.now() - this.accountAt >= QUOTA_REFRESH_MS) {
      const a = (await rpc.request('account/read', {}).catch(() => null))?.account;
      if (this.rpc !== rpc) return;
      const account = a?.type === 'chatgpt' ? { email: a.email ?? null, plan: a.planType ?? null } : a ? { email: null, plan: a.type } : null;
      changed = JSON.stringify(account) !== JSON.stringify(this.account);
      this.account = account;
      this.accountAt = this.now();
    }
    // Account quota: pushed on change, re-read every few minutes as a backstop.
    if (changed || !this.quota || this.now() - this.quota.at >= QUOTA_REFRESH_MS) {
      const r = await rpc.request('account/rateLimits/read', {}).catch(() => null);
      if (this.rpc !== rpc) return;
      if (isCodexBucket(r?.rateLimits)) this.quota = { limits: r.rateLimits, at: this.now(), resetCredits: r.rateLimitResetCredits ?? null };
    }
    const ids = new Set();
    let cursor = null;
    do {
      const r = await rpc.request('thread/loaded/list', cursor ? { cursor } : {});
      if (this.rpc !== rpc) return;
      for (const id of r.data ?? []) ids.add(id);
      cursor = r.nextCursor;
    } while (cursor);
    this.loadedIds = ids;
    for (const id of [...this.threads.keys()]) if (!ids.has(id)) this.#drop(id);
    await this.#reconcileAgents(rpc);
    if (this.rpc !== rpc) return;
    for (const id of [...this.released.keys()]) if (!ids.has(id)) { this.released.delete(id); this.#syncWake(id); }
    const now = this.now();
    for (const [id, th] of [...this.threads]) if (th.idleSince !== null && now - th.idleSince >= IDLE_RELEASE_MS) this.#release(id, th.updatedAt);
    for (const id of ids) {
      if (this.rpc !== rpc) return;
      if (this.threads.has(id)) continue;
      if (this.released.has(id)) {
        const read = (await this.rpc?.request('thread/read', { threadId: id }).catch(() => null))?.thread;
        if (!read || !(read.status?.type === 'active' || (read.updatedAt ?? 0) > this.released.get(id))) continue;
      }
      await this.#subscribe(id).catch((e) => this.emit('warn', `resume ${id}: ${e.message}`));
    }
  }

  /**
   * Each running subagent asked of Codex itself: a spawned agent's end reaches its parent only
   * when a later collab call reports it, which may never come. Its thread idle (past its first
   * turn), broken or unloaded: it stopped.
   */
  async #reconcileAgents(rpc) {
    const now = this.now();
    for (const th of [...this.threads.values()]) {
      for (const t of th.tasks.list(now)) {
        if (t.kind !== 'agent' || now - t.startedAt < AGENT_GRACE_MS) continue;
        const read = (await rpc.request('thread/read', { threadId: t.id }).catch(() => null))?.thread;
        if (this.rpc !== rpc) return;
        if (read && AGENT_STOPPED.has(read.status?.type)) th.tasks.end(t.id, { status: 'completed', at: now });
      }
    }
  }

  /** No presence left to show: unsubscribed, down, watched until it is used again. */
  #release(threadId, updatedAt) {
    this.released.set(threadId, updatedAt ?? 0);
    this.rpc?.request('thread/unsubscribe', { threadId }).catch(() => {});
    this.#drop(threadId);
    this.#syncWake(threadId);
  }

  async #subscribe(threadId) {
    // thread/started and the poll can race for the same thread; resume it once.
    if (!this.rpc || this.threads.has(threadId) || this.pending.has(threadId) || this.skipped.has(threadId)) return;
    const connection = this.connection;
    this.pending.set(threadId, []);
    try {
      await this.#resume(threadId);
    } catch (e) {
      if (connection !== this.connection || !this.rpc) return;
      if (!/no rollout found|rollout at .* is empty/i.test(e.message)) throw e;
      // No rollout yet is normal for a fresh thread: Codex writes it once the first turn
      // starts, so retry shortly (the poll is the backstop). An ephemeral thread never gets
      // one, so it is skipped for good instead of failing every poll.
      // thread/read fails too before the rollout exists, so only an explicit `ephemeral`
      // answer gives up; anything else is retried.
      const read = await this.rpc?.request('thread/read', { threadId }).catch(() => null);
      if (read?.thread?.ephemeral === true) { this.skipped.add(threadId); return; }
      const t = setTimeout(() => {
        if (connection === this.connection && this.rpc) this.#subscribe(threadId).catch((err) => this.emit('warn', `resume ${threadId}: ${err.message}`));
      }, this.resumeRetryMs);
      t.unref?.();
    } finally {
      if (connection === this.connection) {
        const held = this.pending.get(threadId) ?? [];
        this.pending.delete(threadId);
        for (const [method, p] of held) this.#onNotification(method, p);
      }
    }
  }

  /**
   * The newest turn if it runs, and every turn started since `sinceMs`, oldest first, one per
   * request: a resume that carries the whole history of a long thread is tens of MB, took longer
   * than the request's timeout, and was asked for again at every poll (2026-12-26). A turn too
   * large to arrive in time comes as its summary (its prompt and its last message).
   */
  async #turnsSince(rpc, threadId, sinceMs) {
    const turns = [];
    let cursor = null;
    do {
      const page = (itemsView) => rpc.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView, ...(cursor ? { cursor } : {}) });
      const head = (await page('notLoaded')).data?.[0];
      if (!head || !(head.status === 'inProgress' || (head.startedAt ?? 0) * 1000 >= sinceMs)) break;
      const r = await page('full').catch(() => page('summary'));
      turns.unshift(...(r.data ?? []));
      cursor = r.nextCursor ?? null;
    } while (cursor);
    return turns;
  }

  async #resume(threadId) {
    const rpc = this.rpc;
    if (!rpc) return;
    const r = await rpc.request('thread/resume', { threadId, excludeTurns: true });
    if (this.rpc !== rpc) return;
    const released = this.released.get(threadId);
    this.released.delete(threadId);
    this.#syncWake(threadId);
    const th = r.thread ?? {};
    if (th.ephemeral) return;
    if (!isMainSession(th, this.sources, this.isLocalProvider)) { this.#dismiss(threadId); return; }
    // Quiet since before IDLE_RELEASE_MS (Codex's updatedAt is seconds on this machine's clock), or broken: not a presence.
    if (th.status?.type === 'systemError' || (th.status?.type === 'idle' && (th.updatedAt ?? 0) * 1000 < this.now() - IDLE_RELEASE_MS)) {
      this.released.set(threadId, th.updatedAt ?? 0);
      rpc.request('thread/unsubscribe', { threadId }).catch(() => {});
      return;
    }
    // Back from release: what ran since it went quiet replays (updatedAt is seconds).
    const since = released === undefined ? this.connectedAt : released * 1000;
    let turns;
    try { turns = await this.#turnsSince(rpc, threadId, since); } catch (e) {
      if (released !== undefined && this.rpc === rpc) this.released.set(threadId, released);   // the next poll still knows since when
      throw e;
    }
    if (this.rpc !== rpc) return;
    const running = turns.findLast((t) => t.status === 'inProgress');
    const info = {
      cwd: th.cwd ?? r.cwd,
      branch: th.gitInfo?.branch ?? null,
      // Codex's own thread status (idle | active{activeFlags} | systemError): the one source
      // for what the thread is doing. activeTurnId only addresses steer/interrupt.
      status: th.status ?? null,
      activeTurnId: running?.id ?? null,
      agentMessages: new Map((running?.items ?? []).filter((item) => item.type === 'agentMessage').map((item) => [item.id, item])),
      deliveredMessages: new Set(),
      tasks: this.threads.get(threadId)?.tasks ?? new ActivityBoard(),
      idleSince: th.status?.type === 'idle' ? this.now() : null,
      updatedAt: th.updatedAt ?? 0,
    };
    this.threads.set(threadId, info);
    this.#syncWake(threadId);
    // modelProvider: the [model_providers.<name>] the thread runs on; 'openai' is the subscription.
    const provider = isProvider(th.modelProvider) && th.modelProvider !== 'openai' ? th.modelProvider : null;
    this.emit('up', { id: threadId, cwd: info.cwd, branch: info.branch, provider, name: th.name ?? null, backlog: backlogSince(turns, since) });
    this.emit('status', { id: threadId }); // Refresh an existing observation-only card on RPC takeover.
  }

  /** A non-main thread: never subscribed again; `dismiss` lets the daemon close any Topic it has. */
  #dismiss(threadId) {
    if (this.skipped.has(threadId)) return;
    this.skipped.add(threadId);
    this.emit('dismiss', { id: threadId });
  }

  #drop(threadId) {
    for (const [key, a] of this.approvals) {
      if (a.threadId !== threadId) continue;
      this.approvals.delete(key);
      this.emit('approval-resolved', { ref: key });
    }
    for (const [key, q] of this.questions) {
      if (q.threadId !== threadId) continue;
      this.questions.delete(key);
      this.emit('question-resolved', { ref: key });
    }
    if (!this.threads.delete(threadId)) return;
    this.#syncWake(threadId);
    this.emit('down', { id: threadId });
  }

  #onNotification(method, p = {}) {
    // Between a thread's resume and its turns: its events wait, and follow its `up` in order.
    if (/^(?:item|turn)\/|^thread\/status\//.test(method) && this.pending.has(p.threadId)) { this.pending.get(p.threadId).push([method, p]); return; }
    const th = this.threads.get(p.threadId);
    switch (method) {
      case 'account/rateLimits/updated':
        // A push may carry only the windows that changed: keep the others.
        if (isCodexBucket(p.rateLimits)) this.quota = { limits: { ...this.quota?.limits, ...dropNulls(p.rateLimits) }, at: this.now(), resetCredits: this.quota?.resetCredits ?? null };
        break;
      case 'thread/status/changed':
        if (!th) break;
        if (p.status?.type === 'systemError') { this.#release(p.threadId, th.updatedAt); break; }
        if (p.status?.type !== 'idle') th.idleSince = null;
        else if (th.status?.type !== 'idle') th.idleSince = this.now();
        th.status = p.status ?? null;
        this.#syncWake(p.threadId);
        this.emit('status', { id: p.threadId });
        break;
      case 'turn/started':
        if (th) {
          th.activeTurnId = p.turn?.id ?? null; th.agentMessages.clear(); th.deliveredMessages.clear();
          this.emit('status', { id: p.threadId });
        }
        break;
      case 'item/started':
        if (th) trackItem(th.tasks, p.item, this.now());
        if (th && p.item?.type === 'agentMessage' && (!th.activeTurnId || !p.turnId || th.activeTurnId === p.turnId))
          th.agentMessages.set(p.item.id, { ...th.agentMessages.get(p.item.id), ...p.item });
        break;
      case 'item/agentMessage/delta':
        if (th && (!th.activeTurnId || !p.turnId || th.activeTurnId === p.turnId)) {
          const previous = th.agentMessages.get(p.itemId);
          th.agentMessages.set(p.itemId, { ...previous, id: p.itemId, type: 'agentMessage', text: (previous?.text ?? '') + (p.delta ?? '') });
        }
        break;
      case 'item/completed': {
        const item = p.item ?? {};
        if (th) trackItem(th.tasks, item, this.now());
        if (item.type === 'userMessage') {
          const text = promptText(item);
          if (text) this.emit('prompt', { id: p.threadId, turnId: p.turnId ?? null, text });
        }
        if (item.type === 'agentMessage' && th && (!th.activeTurnId || !p.turnId || th.activeTurnId === p.turnId)) {
          const previous = th.agentMessages.get(item.id);
          th.agentMessages.set(item.id, { ...previous, ...item, text: item.text ?? previous?.text ?? '' });
          const completed = th.agentMessages.get(item.id);
          if (completed.phase === 'commentary' && completed.id && completed.text?.trim() && !th.deliveredMessages.has(completed.id)) {
            th.deliveredMessages.add(completed.id);
            this.emit('message', { id: p.threadId, turnId: p.turnId ?? null, itemId: completed.id, text: completed.text });
          }
        }
        const line = progressLine(item);
        if (line) this.emit('progress', { id: p.threadId, text: line });
        break;
      }
      case 'turn/completed': {
        if (th?.activeTurnId && p.turn?.id && th.activeTurnId !== p.turn.id) break;
        const status = p.turn?.status;
        const snapshot = (p.turn?.items ?? []).filter((item) => item.type === 'agentMessage');
        const ids = new Set(snapshot.map((item) => item.id));
        // A completed snapshot repairs missed notifications and wins over partial deltas.
        const items = [...snapshot, ...[...(th?.agentMessages.values() ?? [])].filter((item) => !ids.has(item.id))];
        const text = finalText(items.filter((item) => !th?.deliveredMessages.has(item.id)));
        if (th) { th.activeTurnId = null; th.agentMessages.clear(); th.deliveredMessages.clear(); }
        // The turn ended, however (completed, interrupted, failed): its items as it reports them, then
        // every foreground command it ran has stopped, its own end seen or not.
        if (th) { for (const item of p.turn?.items ?? []) trackItem(th.tasks, item, this.now()); th.tasks.settleForeground(this.now()); }
        this.emit('final', { id: p.threadId, turnId: p.turn?.id ?? null, status, text });
        if (th) this.emit('status', { id: p.threadId });
        break;
      }
      case 'serverRequest/resolved': {
        for (const [key, a] of this.approvals) {
          if (String(a.rpcId) === String(p.requestId) && (!p.threadId || a.threadId === p.threadId)) {
              this.approvals.delete(key);
              this.emit('approval-resolved', { ref: key });
              this.emit('status', { id: a.threadId });
          }
        }
        // A question answered in the TUI first: withdraw its Telegram controls.
        for (const [key, q] of this.questions) {
          if (String(q.rpcId) === String(p.requestId) && (!p.threadId || q.threadId === p.threadId)) {
            this.questions.delete(key);
            this.emit('question-resolved', { ref: key });
            this.emit('status', { id: q.threadId });
          }
        }
        break;
      }
      case 'thread/started': {
        // Subscribe at once instead of waiting for the next poll; the backlog covers any
        // turn that still slipped in first.
        const id = p.thread?.id;
        if (id) this.loadedIds.add(id); // Also exclude threads born while the rollout scan awaits disk I/O.
        if (id && !isMainSession(p.thread, this.sources, this.isLocalProvider)) { this.#dismiss(id); break; }
        if (id && !this.threads.has(id) && !p.thread.ephemeral) {
          this.#subscribe(id).catch((e) => this.emit('warn', `resume ${id}: ${e.message}`));
        }
        break;
      }
      case 'thread/closed': this.#drop(p.threadId); break;
      // Renamed (/rename, or by any client): the Topic title follows.
      case 'thread/name/updated': if (this.threads.has(p.threadId)) this.emit('name', { id: p.threadId, name: p.threadName ?? null }); break;
      default: break;
    }
  }

  /** Server->client requests. Approvals and questions are relayed, never auto-answered. */
  #onServerRequest(method, p = {}, rpcId) {
    if (method === 'item/tool/requestUserInput') return this.#onQuestion(p, rpcId);
    if (!APPROVAL_RE.test(method)) return undefined;   // leave for the TUI (first answer wins)
    const threadId = p.threadId ?? p.conversationId;
    if (!this.threads.has(threadId)) return undefined;
    const key = `${this.refPrefix}c${this.connection}:${rpcId}`;
    if (this.approvals.has(key)) return undefined;
    const summary = p.command ? `$ ${oneLine(Array.isArray(p.command) ? p.command.join(' ') : p.command, 300)}`
      : p.reason ? oneLine(p.reason, 300) : method;
    this.approvals.set(key, { rpcId, method, threadId: p.threadId ?? p.conversationId, summary });
    this.emit('approval', {
      id: p.threadId ?? p.conversationId, ref: key, summary,
      answerable: ANSWERABLE_APPROVALS.has(method),
    });
    this.emit('status', { id: threadId });
    return undefined;   // answered later via answerApproval, or by another client
  }

  #onQuestion(p, rpcId) {
    const key = `${this.refPrefix}c${this.connection}:${rpcId}`;
    if (!this.threads.has(p.threadId) || this.questions.has(key)) return undefined;
    const questions = (Array.isArray(p.questions) ? p.questions : []).map((q) => ({
      id: String(q?.id ?? ''), header: q?.header ?? '', question: String(q?.question ?? ''),
      isOther: q?.isOther === true, isSecret: q?.isSecret === true,
      options: Array.isArray(q?.options) ? q.options.map((o) => ({ label: String(o?.label ?? ''), description: o?.description ?? '' })) : null,
    }));
    // A secret never travels through Telegram: the whole request is answered locally.
    const answerable = questions.length > 0 && !questions.some((q) => q.isSecret);
    this.questions.set(key, { rpcId, threadId: p.threadId, answerable, text: questions.map((q) => q.question).filter(Boolean).join(' / ') });
    this.emit('question', { id: p.threadId, ref: key, answerable, questions });
    this.emit('status', { id: p.threadId });
    return undefined;   // answered later via answerQuestion, or in the TUI (first answer wins)
  }

  /** Answer a pending question: `answers` maps question id -> chosen strings. */
  answerQuestion(key, answers) {
    const q = this.questions.get(key);
    if (!q || q.submitted || !q.answerable || !this.rpc || !answers) return false;
    q.submitted = true;
    this.rpc.respond(q.rpcId, { answers: Object.fromEntries(Object.entries(answers).map(([id, v]) => [id, { answers: [].concat(v).map(String) }])) });
    return true;
  }

  /** Answer a pending approval. Only call this behind the allowlist opt-in. */
  answerApproval(key, accept) {
    const a = this.approvals.get(key);
    if (!a || a.submitted || !this.rpc || !ANSWERABLE_APPROVALS.has(a.method)) return false;
    a.submitted = true; // Submission is not native resolution; do not replay on uncertainty.
    this.rpc.respond(a.rpcId, { decision: accept ? 'accept' : 'decline' });
    return true;
  }

  /** Inject user text: `turn/steer` mid-turn, `turn/start` when idle. */
  async inject(threadId, text, _user, { images = [] } = {}) {
    if (!this.threads.has(threadId) && this.localObserver?.has(threadId)) throw this.localObserver.controlError(threadId);
    if (!this.rpc) throw new Error('codex app-server not connected');
    const th = this.threads.get(threadId);
    if (!th) throw new Error('codex thread not loaded');
    const rpc = this.rpc;
    const input = [{ type: 'text', text, text_elements: [] }];
    for (const imagePath of images) input.push({ type: 'localImage', path: imagePath });
    if (th?.activeTurnId) {
      await rpc.request('turn/steer', { threadId, expectedTurnId: th.activeTurnId, input });
      return 'steered';
    }
    const r = await rpc.request('turn/start', { threadId, input });
    if (this.rpc === rpc && this.threads.get(threadId) === th && r?.turn?.id) th.activeTurnId = r.turn.id;
    return 'started';
  }

  async interrupt(threadId) {
    if (!this.threads.has(threadId) && this.localObserver?.has(threadId)) throw this.localObserver.controlError(threadId);
    const th = this.threads.get(threadId);
    if (!this.rpc || !th?.activeTurnId) return false;
    await this.rpc.request('turn/interrupt', { threadId, turnId: th.activeTurnId });
    return true;
  }

  status(threadId) {
    if (!this.threads.has(threadId) && this.localObserver?.has(threadId)) return this.localObserver.controlError(threadId).message;
    const th = this.threads.get(threadId);
    if (!th) return 'not loaded';
    return th.activeTurnId ? `turn in progress (${th.activeTurnId})` : 'idle';
  }

  /**
   * The thread's state as Codex itself reports it (thread status, kept current by
   * thread/status/changed). Before Codex has reported one, fall back to the turn and
   * approval records this adapter observed.
   */
  statusSnapshot(threadId) {
    const th = this.threads.get(threadId);
    if (!th && this.localObserver?.has(threadId)) return this.localObserver.statusSnapshot(threadId);
    if (!this.rpc || !th) return { state: 'disconnected' };
    const tasks = th.tasks.list(this.now());
    const st = this.#state(threadId, th);
    // What it waits for: the pending approval's command, or the question.
    const pending = st.state === 'waiting-approval' ? this.approvals : st.state === 'waiting-input' ? this.questions : null;
    const waiting = pending && [...pending.values()].find((x) => x.threadId === threadId);
    const text = waiting?.summary ?? waiting?.text;
    return { ...st, ...(text ? { waiting: text } : {}), ...(tasks.length ? { tasks } : {}) };
  }

  #state(threadId, th) {
    const st = th.status;
    if (st?.type === 'active') {
      const flags = st.activeFlags ?? [];
      return { state: flags.includes('waitingOnApproval') ? 'waiting-approval' : flags.includes('waitingOnUserInput') ? 'waiting-input' : 'running' };
    }
    if (st?.type === 'idle') return { state: 'idle' };
    if (st?.type) return { state: 'unknown' };
    const waiting = [...this.approvals.values()].some((approval) => approval.threadId === threadId);
    const asking = [...this.questions.values()].some((q) => q.threadId === threadId);
    return { state: waiting ? 'waiting-approval' : asking ? 'waiting-input' : th.activeTurnId ? 'running' : 'idle' };
  }
}

// Every event an adapter emits that the daemon's Bridge wires (daemon.mjs #wire).
const CODEX_EVENTS = ['up', 'down', 'dismiss', 'status', 'superseded', 'name', 'prompt', 'message', 'progress', 'final', 'notice',
  'approval', 'approval-resolved', 'question', 'question-resolved', 'warn'];

/**
 * The machine's Codex, one host to the Bridge: a CodexAdapter per Codex home (codex-home.mjs
 * codexHomes — the base home and each home a launch recorded), each attached to its own home's
 * shared app-server and so its own account. A session comes up carrying its home's label as its
 * `seat` (null for the base home), as a Claude session carries its seat; calls route to the
 * adapter that owns the thread, an answer to the one whose ref prefix it carries.
 */
export class CodexHomes extends EventEmitter {
  constructor({ homes = () => codexHomes(), label = (h) => codexHomeLabel(h), create = (home, refPrefix) => new CodexAdapter({ home, refPrefix }) } = {}) {
    super();
    this.agent = 'codex';
    Object.assign(this, { homes, label, create });
    this.members = new Map();   // home key -> {home, label, adapter}
    this.made = 0;
  }

  /** Follow the current list of homes: attach each new one, drop one no longer listed. */
  sync() {
    const now = new Map(this.homes().map((h) => [codexHomeKey(h), h]));
    for (const [key, m] of this.members) if (!now.has(key)) { m.adapter.stop(); this.members.delete(key); }
    for (const [key, home] of now) {
      if (this.members.has(key)) continue;
      const label = this.label(home);
      const adapter = this.create(home, `h${this.made++}.`);
      for (const kind of CODEX_EVENTS) adapter.on(kind, (e) => this.emit(kind, kind === 'up' && label ? { ...e, seat: label } : e));
      this.members.set(key, { home, label, adapter });
    }
    return [...this.members.values()];
  }

  async #each(fn) {
    for (const r of await Promise.allSettled([...this.members.values()].map(async (m) => {
      try { await fn(m.adapter); } catch (e) { throw new Error(`${m.label ?? 'base'} home: ${e.message}`); }
    }))) if (r.status === 'rejected') this.emit('warn', `codex ${r.reason.message}`);
  }

  async start() { this.sync(); await this.#each((a) => a.start()); }
  async refresh() { await this.#each((a) => a.refresh()); }
  stop() { for (const m of this.members.values()) m.adapter.stop(); }

  /** Each home's label, quota and account, for the dashboard's accounts (quota.mjs AccountReader). */
  accounts() { return [...this.members.values()].map(({ home, label, adapter }) => ({ home, label, quota: adapter.quota, account: adapter.account })); }

  #owner(threadId) {
    const all = [...this.members.values()].map((m) => m.adapter);
    return all.find((a) => a.threads.has(threadId)) ?? all.find((a) => a.localObserver?.has(threadId)) ?? all[0];
  }

  #byRef(ref) { return [...this.members.values()].map((m) => m.adapter).find((a) => String(ref).startsWith(a.refPrefix)); }

  answerQuestion(ref, answers) { return this.#byRef(ref)?.answerQuestion(ref, answers) ?? false; }
  answerApproval(ref, accept) { return this.#byRef(ref)?.answerApproval(ref, accept) ?? false; }
  async inject(threadId, ...rest) {
    const a = this.#owner(threadId);
    if (!a) throw new Error('codex app-server not connected');
    return a.inject(threadId, ...rest);
  }
  async interrupt(threadId) { return (await this.#owner(threadId)?.interrupt(threadId)) ?? false; }
  status(threadId) { return this.#owner(threadId)?.status(threadId) ?? 'not loaded'; }
  statusSnapshot(threadId) { return this.#owner(threadId)?.statusSnapshot(threadId) ?? { state: 'disconnected' }; }
}
