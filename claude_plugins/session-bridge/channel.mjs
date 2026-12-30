// session-bridge channel worker -- the bridge logic of one live Claude session: the daemon link,
// the channel declaration and the declared/undeclared tagging of every Telegram message. It runs
// as the forked child of the stable stdio front (server.mjs, what Claude Code spawns), which owns
// the MCP connection, answers initialize, and restarts this worker with fresh code on a crash, a
// code or declaration change, or `bridge restart` (scripts/bridge/channel-fronts.mjs).
//
// Claude Code <-> front <-> this worker: MCP JSON-RPC, relayed over the fork's IPC channel.
//   in:  tools/call reply | send_attachment | mail_send, notifications/claude/channel/permission_request
//   out: notifications/claude/channel                     (Telegram text from the daemon)
//        notifications/claude/channel/permission          (verdict from the daemon)
// This worker <-> daemon: newline JSON-RPC over TCP 127.0.0.1:<port>, port + token read
// from ~/.claude/bridge/runtime.json. The daemon owns Telegram and the sender allowlist;
// every text forwarded here already passed it.

import fs from 'fs';
import net from 'net';
import path from 'path';
import { lineSplitter } from '../../scripts/bridge/jsonrpc.mjs';
import { RUNTIME_FILE } from '../../scripts/bridge/runtime-paths.mjs';
import { isMain } from '../../scripts/shared/is-main.mjs';
import { configDir, readSeats, seatOf } from '../../scripts/shared/seats.mjs';
import { readMachineName } from '../../scripts/shared/machine.mjs';
import { CHANNEL_SOURCE, DECLARATION_DOOR, declarationUsable } from '../../scripts/shared/channel-declaration.mjs';
import { tokens, base, isClaudeProcess, ancestorsOf } from '../../scripts/shared/process-tree.mjs';
import { isCode, dropCode, watchWaiting } from './consent-relay.mjs';
import { handOver, messageOf } from './mailpost.mjs';
import { probeInWorker, rereadInWorker } from './start-probes.mjs';
import { FRONT_ENV, channelLogger } from '../../scripts/bridge/channel-fronts.mjs';

export { isClaudeProcess, ancestorsOf };
const RECONNECT_MS = 5000;

const jsonLines = (onMessage) => lineSplitter((l) => { let m; try { m = JSON.parse(l); } catch { return; } onMessage(m); });

/** Link to the daemon; reconnects forever, never throws. */
export class DaemonLink {
  constructor({ runtimeFile = RUNTIME_FILE, session, onInbound, onVerdict, onDisconnect, log = () => {} }) {
    Object.assign(this, { runtimeFile, session, onInbound, onVerdict, onDisconnect, log });
    this.socket = null;
    this.ready = false;
    this.nextId = 1;
    this.pending = new Map();
    this.stopped = false;
  }

  start() { this.#connect(); return this; }

  stop() { this.stopped = true; clearTimeout(this.timer); this.socket?.destroy(); }

  #retry() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.#connect(), RECONNECT_MS);
    this.timer.unref?.();
  }

  #connect() {
    let rt;
    try { rt = JSON.parse(fs.readFileSync(this.runtimeFile, 'utf8')); } catch { return this.#retry(); }
    // A half-written or stale runtime file must mean "retry", not a throw out of net.connect.
    if (!Number.isInteger(rt?.port) || rt.port <= 0 || rt.port > 65535 || typeof rt.token !== 'string') return this.#retry();
    const sock = net.connect({ host: '127.0.0.1', port: rt.port });
    this.socket = sock;
    sock.on('connect', async () => {
      try {
        await this.request('register', { token: rt.token, ...this.session });
        this.ready = true;
        this.log('connected to bridge daemon');
      } catch (e) { this.log(`register: ${e.message}`); sock.destroy(); }
    });
    sock.on('data', jsonLines((m) => this.#onMessage(m)));
    sock.on('error', () => {});
    sock.on('close', () => {
      if (this.ready) this.log('bridge daemon disconnected; reconnecting');
      this.ready = false;
      this.onDisconnect?.();
      for (const p of this.pending.values()) p.reject(new Error('bridge daemon disconnected'));
      this.pending.clear();
      if (this.socket === sock) this.#retry();
    });
  }

  #onMessage(m) {
    if (m.id !== undefined && m.method === undefined) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) p?.reject(new Error(m.error.message)); else p?.resolve(m.result);
      return;
    }
    if (m.method === 'inbound') this.onInbound?.(m.params ?? {});
    if (m.method === 'permission') this.onVerdict?.(m.params ?? {});
  }

  request(method, params) {
    if (!this.socket || this.socket.destroyed) return Promise.reject(new Error('bridge daemon not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
}

/** The MCP side. `write` sends one JSON-RPC message to Claude Code. */

/**
 * `declared()` is the machine's channel declaration, read when a message arrives (it is learned after start);
 * `relay()` is dev-lab's consent relay directory (null until known): a declared six-digit message goes there.
 * `mail()` is dev-lab's mailpost spool ({dir, why}): `mail_send` hands a message to another seat over there, with
 * `session()`, so the hearer knows which seat this session is.
 */
export function createChannelServer({ write, link, declared = () => ({}), relay = () => null, session = () => '', mail = () => ({ dir: null, why: 'the start probes have not answered yet' }) }) {
  const approvals = new Map();
  const notify = (method, params) => write({ jsonrpc: '2.0', method, params });
  async function onMessage(m) {
    const respond = (result) => write({ jsonrpc: '2.0', id: m.id, result });
    const fail = (code, message) => write({ jsonrpc: '2.0', id: m.id, error: { code, message } });
    switch (m.method) {
      case 'tools/call': {
        const name = m.params?.name;
        if (name === 'mail_send') {
          try {
            const { dir, why } = mail();
            const row = messageOf(m.params.arguments, session());
            if (!dir) throw new Error(why);
            const id = await handOver(dir, row);
            return respond({ content: [{ type: 'text', text: `sent c${id} to ${row.to}` }] });
          } catch (e) {
            return respond({ content: [{ type: 'text', text: `${e.uncertain ? 'delivery unconfirmed' : 'not sent'}: ${e.message}` }], isError: true });
          }
        }
        if (!['reply', 'send_attachment'].includes(name)) return fail(-32602, `unknown tool ${name}`);
        try {
          if (name === 'send_attachment') {
            const { path: file, kind = 'document', caption = '' } = m.params.arguments ?? {};
            if (typeof file !== 'string' || !file.trim() || !path.isAbsolute(file)) throw new Error('an absolute file path is required');
            if (!['photo', 'document'].includes(kind)) throw new Error('kind must be photo or document');
            if (typeof caption !== 'string') throw new Error('caption must be text');
            await link.request('attachment', { path: file, kind, caption });
          } else {
            await link.request('reply', { text: String(m.params.arguments?.text ?? '') });
          }
          return respond({ content: [{ type: 'text', text: 'sent' }] });
        } catch (e) {
          const uncertain = e.uncertain || /uncertain|timed out|connection closed|disconnected/i.test(e.message);
          return respond({ content: [{ type: 'text', text: uncertain
            ? 'Delivery unconfirmed; check the Telegram Topic before retrying.' : `not sent: ${e.message}` }], isError: true });
        }
      }
      case 'notifications/claude/channel/permission_request': {
        const p = m.params ?? {};
        if (typeof p.request_id !== 'string' || !p.request_id.trim() ||
            typeof p.tool_name !== 'string' || !p.tool_name.trim() || approvals.has(p.request_id)) return undefined;
        const request = {};
        approvals.set(p.request_id, request);
        link.request('permission_request', p).catch(() => {
          // A failed write from the old connection must not invalidate a fresh request.
          if (approvals.get(p.request_id) === request) approvals.delete(p.request_id);
        });
        return undefined;
      }
      default:
        if (m.id !== undefined && m.method) return fail(-32601, `method not found: ${m.method}`);
        return undefined;
    }
  }

  return {
    onMessage,
    inbound: ({ text, user, userId }) => {
      const id = String(userId ?? '');
      const isDeclared = Boolean(id) && declared()[CHANNEL_SOURCE] === id;
      const dir = relay();
      if (isDeclared && dir && isCode(text)) {
        let content = 'session-bridge: the declared user sent a consent code; it was handed to the consent relay (a grant waiting at READY takes it; one sent more than ~25 s before READY is stale and discarded unsent). Do not write or repeat it.';
        try { dropCode(dir, text); } catch (e) { content = `session-bridge: the declared user sent a consent code, but the consent relay refused it (${e.message}); ask the user to send it again once the grant says READY.`; }
        notify('notifications/claude/channel', { content, meta: { user: String(user ?? ''), user_id: id, declared: 'true' } });
        return;
      }
      notify('notifications/claude/channel', { content: String(text ?? ''),
        meta: { user: String(user ?? ''), user_id: id, declared: String(isDeclared) } });
    },
    /** A note from the bridge itself (no sender): why messages are tagged as they are. */
    notice: (content) => notify('notifications/claude/channel', { content, meta: { user: CHANNEL_SOURCE, user_id: '', declared: 'false' } }),
    verdict: ({ request_id, behavior }) => {
      if (!['allow', 'deny'].includes(behavior) || !approvals.delete(request_id)) return false;
      notify('notifications/claude/channel/permission', { request_id, behavior });
      return true;
    },
    disconnected: () => approvals.clear(),
  };
}

/**
 * Only a main session talks to Telegram. A `claude` started from inside another session
 * (a plugin's `claude -p`, `ccc -p` in a session's shell) is nested: it either inherited
 * the outer session's CLAUDE_PID (a top-level session sets none for its MCP servers), or
 * has a second claude above its own in the process tree.
 */
export function isMainSession({ ppid, claudePid, ancestors }) {
  const claudes = ancestors.filter((a) => isClaudeProcess(a.cmd));
  const own = claudes[0]?.pid ?? ppid;
  if (claudePid && String(claudePid) !== String(own)) return false;
  return claudes.length <= 1;
}

/**
 * Where Claude Code writes this session's transcript. Sent at register so a restarted daemon
 * can read it for an agent-view `continued-in` record before any hook names it again.
 */
export function transcriptPathOf(dir, cwd, sessionId) {
  return path.join(dir, 'projects', String(cwd).replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);
}

/**
 * One channel: the slow start probes (`probe`: the declaration and the process table) say what
 * this channel is, and only then does it dial the daemon. The front answers `initialize` at once
 * (Claude Code kills an MCP server that has not answered within its connect timeout, 30 s; under
 * load the declaration alone once took its full 30 s and a fork never had a Topic, 2026-11-27),
 * and the probes run off this worker's loop. Until the probes answer, a Telegram
 * message cannot arrive (the daemon does not know this channel yet) and a tool call reports the
 * daemon down; the hooks' spool keeps every mirror call until the channel registers.
 */
export function startChannel({ write, session, probe, watch = watchWaiting, reread = async () => null, env = {}, ppid, log = () => {}, runtimeFile = RUNTIME_FILE }) {
  let declared = {};
  let current = null;
  let relayDir = null;
  let spool = { dir: null, why: 'the start probes have not answered yet' };
  // The declaration is unusable (the door failed, printed no JSON or {}, or names no session-bridge
  // user): re-read on each message until it names this channel's user, then keep that answer. A read
  // with no retry once tagged every message of a session undeclared for its whole life (2026-12-09:
  // 24 of 30 starts, the runtime venv missing; toolchain B123: the door answered {} at start).
  let doorFailed = false;
  let surfaced = false;
  let queue = Promise.resolve();
  let server;
  const adopt = (declaration) => {
    current = declaration;
    declared = declaration.channels;
    doorFailed = !declarationUsable(declaration);
    log(`channel declaration: ${declaration.why ?? `sources ${Object.keys(declaration.channels).join(',')}`}`);
    return declaration;
  };
  let pending = 0;
  const inbound = (p) => {
    // The common path stays synchronous; only an unusable declaration (or messages queued behind one) waits.
    if (!doorFailed && !pending) { server.inbound(p); return queue; }
    pending++;
    queue = queue.then(async () => {
      if (doorFailed) {
        const declaration = await Promise.resolve().then(reread).catch((e) => ({ channels: {}, why: `door failed: ${e?.message ?? e}` }));
        if (declaration) adopt(declaration);
        if (doorFailed && !surfaced) {
          surfaced = true;
          server.notice(`session-bridge: this machine's channel declaration is unreadable (${declaration?.why ?? 'door failed'}), so every Telegram message is tagged declared="false" until it reads; it is re-read on each message. Door: node scripts/setup/setup.js in cc-config builds the runtime that runs python ${DECLARATION_DOOR.join(' ')}.`);
        }
      }
      server.inbound(p);
    }).finally(() => { pending--; });
    return queue;
  };
  const link = new DaemonLink({
    runtimeFile,
    session,
    onInbound: inbound,
    onVerdict: (p) => server.verdict(p),
    onDisconnect: () => server.disconnected(),
    log,
  });
  server = createChannelServer({ write, link, declared: () => declared, relay: () => relayDir, mail: () => spool,
    session: () => (session.nested ? '' : session.sessionId) });
  const ready = Promise.resolve().then(probe).then(({ declaration, table, tableError, relay, mail }) => {
    // Resolved once when the door answers: a declaration edited later takes effect for the next session.
    adopt(declaration);
    if (mail) spool = mail;
    if (mail?.why) log(`mail_send off: ${mail.why}`);
    if (relay?.why) log(`consent relay off: ${relay.why}`);
    if (tableError) log(`ancestry unknown: ${tableError}; nested detection falls back to CLAUDE_PID alone`);
    const ancestors = ancestorsOf(ppid, table);
    log(`ancestry ${ancestors.map((a) => `${a.pid}:${base(tokens(a.cmd, 1)[0])}${isClaudeProcess(a.cmd) ? '*' : ''}`).join(' < ') || 'unknown'}`);
    // The hook names this process (its CLAUDE_PID, which Claude Code sets per process), so a call
    // routes here even when the session id it reports is new (/clear, /resume, a fork).
    const claude = ancestors.find((a) => isClaudeProcess(a.cmd));
    session.claudePid = claude?.pid ?? ppid;
    if (!isMainSession({ ppid, claudePid: env.CLAUDE_PID, ancestors })) {
      // Keep serving MCP so Claude Code sees a healthy server. Register as NESTED only: never a
      // Topic, and the daemon answers this process's hook calls `nested`, so they are deliberately
      // not mirrored -- not left waiting in the hooks' spool for a channel that never comes.
      log(`nested session (CLAUDE_PID=${env.CLAUDE_PID ?? 'unset'}, ancestry ${ancestors.map((a) => a.pid).join('<')}): not bridged`);
      session.nested = true;
      link.start();
      return;
    }
    // Claude Code drops channel messages unless launched with this flag (ccc adds it), and
    // always on a third-party provider (ccds: its ANTHROPIC_BASE_URL reaches this process).
    // Such a session mirrors out; its Telegram messages wait for the Stop hook instead.
    session.thirdParty = Boolean(env.ANTHROPIC_BASE_URL);
    session.inbound = !session.thirdParty && (!claude || /server:session-bridge/.test(claude.cmd));
    if (!session.inbound) log(`no channel (${session.thirdParty ? 'third-party provider' : 'flag missing'}): Telegram messages are delivered by the Stop hook`);
    link.start();
    // A grant waiting at READY is told to this Topic; the declared reply comes back through `inbound`.
    if (relay?.dir) {
      relayDir = relay.dir;
      watch({ dir: relayDir, sessionId: session.sessionId, tell: (text) => link.request('reply', { text }) });
    }
  });
  // The declaration this channel adopted (null until the probes answer), as the front reports it.
  return { onMessage: (m) => server.onMessage(m), inbound, link, ready, declaration: () => current };
}

/**
 * The worker's entry: forked by the front (server.mjs), which hands it the session's identity in
 * FRONT_ENV and relays MCP over the IPC channel. `ready` tells the front the declaration this run
 * adopted, which `bridge restart` prints and the front's declaration watch compares against.
 */
function main() {
  const front = process.env[FRONT_ENV] ? JSON.parse(process.env[FRONT_ENV]) : null;
  if (!front || !process.send) {
    process.stderr.write('channel.mjs is the session-bridge worker; Claude Code starts server.mjs (the front), which forks it.\n');
    process.exit(2);
  }
  const { sessionId, cwd, ppid, startedAt, logFile } = front;
  const session = {
    sessionId,
    cwd,
    // The seat this session runs as (scripts/shared/seats.mjs); null = an unassigned base dir.
    seat: seatOf(configDir(), readSeats(), readMachineName()),
    // The API platform it spends, set by the launcher (cc-launcher.mjs); null = the subscription.
    provider: process.env.HARNESS_PROVIDER || null,
    transcriptPath: transcriptPathOf(configDir(), cwd, sessionId),
    // The session's start, not this worker's: no background task begun before it still runs (a resumed session's).
    startedAt,
  };
  const log = channelLogger(logFile, `worker ${process.pid}`);
  // Record a crash, then still die: the front restarts a dead worker, while one that limps on
  // without its daemon link would look connected while Telegram delivery has stopped.
  process.on('uncaughtExceptionMonitor', (e) => log(`uncaught: ${e?.stack ?? e}`));
  process.on('unhandledRejection', (e) => { log(`unhandled rejection: ${e?.stack ?? e}`); process.exit(1); });
  process.on('exit', (code) => log(`exit ${code}`));
  const write = (msg) => process.send({ type: 'mcp', msg });
  const channel = startChannel({ write, session, probe: probeInWorker, reread: rereadInWorker, env: process.env, ppid, log });
  channel.ready.then(() => process.send({ type: 'ready', declaration: channel.declaration() }));
  process.on('message', (m) => channel.onMessage(m));
  process.on('disconnect', () => { log('front gone'); channel.link.stop(); process.exit(0); });
}

if (isMain(import.meta.url)) main();
