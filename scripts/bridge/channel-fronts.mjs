#!/usr/bin/env node
// scripts/bridge/channel-fronts.mjs — the live session-bridge fronts and `bridge restart`.
//
// Claude Code spawns one front per session (claude_plugins/session-bridge/server.mjs): it owns the
// MCP stdio pipe for the session's life and supervises a worker child holding the bridge logic. A
// front registers itself here (one `<pid>-<nonce>.json` in FRONTS_DIR naming its local control
// address: a named pipe on Windows, a unix socket elsewhere) and removes the entry when it ends.
//
// The door a seat runs itself (user ruling 2026-12-14: restarting the bridge must be self-serve):
//   node scripts/bridge/channel-fronts.mjs restart [--session <id> | --all]   (npm run bridge:restart)
//   node scripts/bridge/channel-fronts.mjs status
// `restart` asks each live front to restart its worker with fresh code and a re-read declaration,
// without dropping the session's MCP connection, and prints each worker's pid, code hash and
// declaration. A session whose channel predates the front (or whose pipe died) is not listed:
// only `/mcp` reconnect in that session reattaches it, after which its front makes this the door.

import fs from 'fs';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import { lineSplitter } from './jsonrpc.mjs';
import { BRIDGE_RUNTIME_DIR } from './runtime-paths.mjs';
import { isMain } from '../shared/is-main.mjs';

/** Where live fronts register. */
export const FRONTS_DIR = path.join(BRIDGE_RUNTIME_DIR, 'fronts');
/** The env var through which a front hands its worker the session's identity (JSON). */
export const FRONT_ENV = 'SESSION_BRIDGE_FRONT';
/** The command that restarts a front's worker, as a failing front names it. */
export const RESTART_DOOR = `node ${fileURLToPath(import.meta.url)} restart`;
/** How long `restart` waits for a front's new worker to say it is ready. */
const RESTART_WAIT_MS = 90000;

/** One channel log line, appended to the session's `channel-<front pid>.log` (Claude Code swallows MCP stderr). */
export function channelLogger(file, who) {
  return (m) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `[session-bridge ${new Date().toISOString()}] ${who}: ${m}\n`);
    } catch { /* best effort */ }
  };
}

/**
 * A front's local control address, unique per front (`id` carries a random nonce): a named pipe on
 * Windows, a socket in /tmp elsewhere. Never under the registry dir: a unix socket path is cut at
 * 104 bytes (macOS), so two fronts under a long dir collided on one truncated path (EADDRINUSE, CI
 * 2026-12-14) and one of them was unreachable.
 */
export const controlAddress = (id) =>
  process.platform === 'win32' ? `\\\\.\\pipe\\session-bridge-front-${id}` : path.join('/tmp', `session-bridge-front-${id}.sock`);

/** Whether a live listener answers on `address`; a socket file nothing answers on is a dead front's leftover. */
export const answers = (address) => new Promise((resolve) => {
  const sock = net.connect(address);
  sock.once('connect', () => { sock.destroy(); resolve(true); });
  sock.once('error', () => resolve(false));
});

/** Register a live front; returns its unregister. */
export function registerFront(dir, entry) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${entry.id}.json`);
  fs.writeFileSync(file, JSON.stringify(entry));
  return () => { try { fs.unlinkSync(file); } catch { /* already gone */ } };
}

/** Every registered front (unreadable entries skipped). */
export function listFronts(dir = FRONTS_DIR) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => n.endsWith('.json')).flatMap((n) => {
    try { return [{ ...JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')), file: path.join(dir, n) }]; } catch { return []; }
  });
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Send one request to a front's control address; resolves with its one-line JSON answer. */
export function askFront(entry, op, timeoutMs = RESTART_WAIT_MS) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(entry.address);
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`no answer within ${timeoutMs} ms`)); }, timeoutMs);
    const done = (fn, v) => { clearTimeout(timer); sock.destroy(); fn(v); };
    sock.on('connect', () => sock.write(JSON.stringify({ op }) + '\n'));
    sock.on('data', lineSplitter((line) => { try { done(resolve, JSON.parse(line)); } catch (e) { done(reject, e); } }));
    sock.on('error', (e) => done(reject, e));
  });
}

/**
 * Ask the selected fronts (`session` null = every one) to run `op`. A front that cannot be reached
 * and whose process is gone is a stale entry: removed and reported as such.
 * @returns {Promise<Array<{entry, reply?, stale?: boolean, error?: string}>>}
 */
export async function reachFronts({ dir = FRONTS_DIR, session = null, op = 'restart', timeoutMs } = {}) {
  const fronts = listFronts(dir).filter((e) => !session || e.sessionId === session);
  return Promise.all(fronts.map(async (entry) => {
    try { return { entry, reply: await askFront(entry, op, timeoutMs) }; } catch (e) {
      if (!alive(entry.pid)) { try { fs.unlinkSync(entry.file); } catch { /* raced */ } return { entry, stale: true }; }
      return { entry, error: e.message };
    }
  }));
}

/** One line per worker: front pid, session, worker pid, code hash, declaration. */
export function describe({ entry, reply, stale, error }) {
  const head = `front ${entry.pid} session ${entry.sessionId}`;
  if (stale) return `${head}: gone (stale entry removed)`;
  if (error) return `${head}: unreachable (${error}); its log: ${entry.log}`;
  if (reply.error) return `${head}: worker failed to start (${reply.error}); its log: ${entry.log}`;
  const d = reply.declaration;
  const declaration = !d ? 'unknown' : d.why ?? Object.entries(d.channels ?? {}).map(([k, v]) => `${k}=${v}`).join(',');
  return `${head}: worker ${reply.workerPid} code ${String(reply.hash).slice(0, 12)} declaration ${declaration}`;
}

async function main(argv) {
  const [verb, ...rest] = argv;
  const flag = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  if (!['restart', 'status'].includes(verb) || (rest.includes('--session') && !flag('--session'))) {
    console.error('usage: node scripts/bridge/channel-fronts.mjs restart [--session <id> | --all] | status');
    return 2;
  }
  const session = flag('--session') ?? null;
  const results = await reachFronts({ session, op: verb });
  if (!results.length) {
    console.error(`no live session-bridge front${session ? ` for session ${session}` : ''} is registered in ${FRONTS_DIR}. `
      + 'A session whose channel started before the self-restarting front (or whose pipe died) reattaches only by /mcp reconnect in that session.');
    return 1;
  }
  for (const r of results) console.log(describe(r));
  return results.some((r) => r.error || r.reply?.error) ? 1 : 0;
}

if (isMain(import.meta.url)) main(process.argv.slice(2)).then((code) => process.exit(code));
