// scripts/bridge/live-update.mjs — `setup.js --update`: move a checkout that live channel servers hold.
//
// A session-bridge channel server is a stdio child of one Claude session: killing it cuts that
// session off its Topic, and no successor can take over its pipes (measured 2026-12-01: Node
// destroys a child's stdin the moment the child exits, so a server that hands its stdio to a
// successor and exits leaves the successor a closed pipe). It need not move, though: a server past
// its start reads none of its files (its modules are loaded, its one worker -- the start probes --
// has answered), so the checkout may move under it. Only the daemon is restarted, by setup's own
// reinstall (runtime-checkout.mjs installBridge), and every channel's link redials it.

import path from 'path';
import { spawnSync } from '../shared/child-process.mjs';

/** The command line of a channel server: node running `.../claude_plugins/session-bridge/server.mjs`. */
const SERVER = /(?:^|["\s])([^"\s]*claude_plugins[\\/]session-bridge[\\/]server\.mjs)/i;

const runGit = (args) => {
  const r = spawnSync('git', args, { encoding: 'utf8', windowsHide: true });
  return { status: r.status, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() };
};

const norm = (p) => path.resolve(p).replace(/\\/g, '/').toLowerCase();

/** Every live channel server in a process table (pid -> {ppid, cmd}): [{pid, server}] with the file it runs. */
export function bridgeServers(table) {
  const out = [];
  for (const [pid, { cmd }] of table) {
    const hit = SERVER.exec(String(cmd));
    if (hit) out.push({ pid, server: hit[1] });
  }
  return out;
}

/** Whether a server file lies inside directory `root`. */
export const runsFrom = (server, root) => norm(server).startsWith(`${norm(root)}/`);

/**
 * Fast-forward `checkout` to its upstream: fetch, then `merge --ff-only @{upstream}`.
 * @returns {{ok: boolean, before?: string, after?: string, why?: string}}
 */
export function fastForward({ checkout, git = runGit }) {
  const before = git(['-C', checkout, 'rev-parse', 'HEAD']);
  if (before.status !== 0) return { ok: false, why: `${checkout} is not a git checkout` };
  const fetched = git(['-C', checkout, 'fetch', '--quiet']);
  if (fetched.status !== 0) return { ok: false, why: `git fetch failed: ${fetched.stderr}` };
  const merged = git(['-C', checkout, 'merge', '--ff-only', '@{upstream}']);
  if (merged.status !== 0) return { ok: false, why: `cannot fast-forward (local commits or edits, or no upstream): ${merged.stderr}` };
  return { ok: true, before: before.stdout, after: git(['-C', checkout, 'rev-parse', 'HEAD']).stdout };
}

/**
 * The door: fast-forward `checkout`, then run its NEW setup (`rerun`), which moves the runtime
 * worktree to the new head, replaces the daemon (every channel's link redials it) and registers
 * the runtime server in every config dir. A channel server still running from the checkout itself
 * (registered before the runtime worktree existed) is named: it serves from memory until its
 * session ends, and its next launch runs from the runtime worktree.
 * @returns {number} the exit status.
 */
export function runUpdate({ checkout, table, git = runGit, rerun, log = console.log }) {
  const held = bridgeServers(table).filter((s) => runsFrom(s.server, checkout));
  const ff = fastForward({ checkout, git });
  if (!ff.ok) { log(`ERR   update: ${ff.why}`); return 1; }
  log(ff.before === ff.after ? `OK    ${checkout} already at ${ff.after.slice(0, 12)}`
    : `OK    ${checkout} ${ff.before.slice(0, 12)} -> ${ff.after.slice(0, 12)}`);
  const status = rerun();
  for (const { pid } of held) {
    log(`NOTE  channel server pid ${pid} still runs from ${checkout}: it serves from memory, and its next launch runs from the runtime worktree.`);
  }
  return status;
}
