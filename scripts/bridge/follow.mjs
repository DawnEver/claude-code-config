// scripts/bridge/follow.mjs — the checkout this machine is configured from, and the daemon's own
// runtime worktree, follow their branch by themselves.
//
// A session start fast-forwards the checkout (sync-hook.js) and nothing moves the runtime: a machine
// on which no session started, or nobody ran setup after a pull, kept an old daemon for days (one
// stood 55 commits behind, measured 2027-01-01). So the daemon looks every hour and, when either is
// behind and the move is lossless, runs the one door that moves both: `setup.js --update`.
//
// Local work is never touched: a checkout on another branch, with an edited tracked file or with a
// commit its upstream lacks is left as it is, and the log says why, once per reason.

import path from 'path';
import { execFile, spawn } from '../shared/child-process.mjs';

/** How often the daemon looks: one fetch and a few local git reads when nothing moved. */
export const FOLLOW_MS = 3600000;
const GIT_TIMEOUT_MS = 60000;

const runGit = (args) => new Promise((resolve) => execFile('git', args,
  { timeout: GIT_TIMEOUT_MS, windowsHide: true, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } },
  (e, out) => resolve({ status: e ? 1 : 0, stdout: String(out ?? '').trim() })));

const runUpdate = (checkout) => spawn(process.execPath, [path.join(checkout, 'scripts', 'setup', 'setup.js'), '--update'],
  { cwd: checkout, detached: true, stdio: 'ignore', windowsHide: true }).unref();

/**
 * What a look at `runtime` and the checkout it is a worktree of finds.
 * @returns {Promise<{checkout?: string, target?: string, due: boolean, why?: string}>} `target`: the commit to reach;
 *   `why`: what keeps a behind checkout where it is.
 */
export async function look({ runtime, git = runGit }) {
  const read = async (dir, ...args) => git(['-C', dir, ...args]);
  const listed = await read(runtime, 'worktree', 'list', '--porcelain');
  const checkout = /^worktree (.+)$/m.exec(listed.stdout)?.[1];
  if (listed.status !== 0 || !checkout) return { due: false, why: `${runtime} is no worktree of a checkout` };
  if ((await read(checkout, 'fetch', '--quiet')).status !== 0) return { checkout, due: false, why: 'the fetch failed' };
  const upstream = await read(checkout, 'rev-parse', '@{upstream}');
  const head = await read(checkout, 'rev-parse', 'HEAD');
  const running = await read(runtime, 'rev-parse', 'HEAD');
  if (upstream.status !== 0) return { checkout, due: false, why: 'its branch has no upstream' };
  const target = upstream.stdout;
  if (head.stdout === target && running.stdout === target) return { checkout, target, due: false };
  const trunk = (await read(checkout, 'rev-parse', '--abbrev-ref', 'origin/HEAD')).stdout;
  const name = (await read(checkout, 'rev-parse', '--abbrev-ref', '@{upstream}')).stdout;
  if (name !== trunk) return { checkout, target, due: false, why: `it follows ${name}, not ${trunk}` };
  const ahead = await read(checkout, 'rev-list', '--count', '@{upstream}..HEAD');
  if (ahead.stdout !== '0') return { checkout, target, due: false, why: `it holds ${ahead.stdout} commit(s) its upstream lacks` };
  const edited = await read(checkout, 'status', '--porcelain', '--untracked-files=no');
  if (edited.status !== 0 || edited.stdout) return { checkout, target, due: false, why: 'it has uncommitted changes to tracked files' };
  return { checkout, target, due: true };
}

/** The daemon's hourly look; `update(checkout)` starts the door, detached: it replaces this daemon at its end. */
export class CheckoutFollow {
  constructor({ runtime, log = () => {}, git = runGit, update = runUpdate }) {
    Object.assign(this, { runtime, log, git, update });
    this.said = '';
    this.tried = ''; // a target the door could not reach is not tried again by this daemon
  }

  start() {
    this.timer = setInterval(() => this.tick().catch((e) => this.log(`follow: ${e.message}`)), FOLLOW_MS);
    this.timer.unref?.();
  }

  async tick() {
    const { checkout, target, due, why = '' } = await look({ runtime: this.runtime, git: this.git });
    if (why && why !== this.said) this.log(`follow: ${checkout ?? this.runtime} stays where it is: ${why}`);
    this.said = why;
    if (!due || this.tried === target) return false;
    this.tried = target;
    this.log(`follow: ${checkout} and the runtime move to ${target.slice(0, 12)} (setup.js --update)`);
    this.update(checkout);
    return true;
  }
}
