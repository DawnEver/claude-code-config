// scripts/bridge/runtime-checkout.mjs — the bridge daemon runs from its own detached git worktree.
//
// Run out of the checkout setup updates, a live daemon would block fast-forwarding that checkout.
// So setup keeps a detached worktree at RUNTIME_CHECKOUT_DIR, and moves it to the checkout's HEAD
// only together with a service reinstall (which replaces the running daemon): the daemon on disk
// and the daemon in memory never drift apart. The daemon imports only Node builtins and its own
// siblings, so the worktree needs no install step.

import fs from 'fs';
import { spawnSync } from 'child_process';

const runGit = (args) => {
  const r = spawnSync('git', args, { encoding: 'utf8', windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? '' };
};

const head = (git, dir) => {
  const r = git(['-C', dir, 'rev-parse', 'HEAD']);
  return r.status === 0 ? r.stdout.trim() : null;
};

/**
 * Place the runtime worktree at the checkout's HEAD when it does not exist yet; an existing one is
 * left where it is (only installBridge moves it, with the reinstall). The channel server a config
 * dir registers lives in it, so a launch places it rather than register a file that is not there.
 * @returns {boolean} true when the worktree exists afterwards.
 */
export function placeRuntime({ checkout, runtime, git = runGit, exists = fs.existsSync }) {
  return exists(runtime) || git(['-C', checkout, 'worktree', 'add', '--detach', runtime, 'HEAD']).status === 0;
}

/**
 * Bring the runtime worktree to the checkout's HEAD, then reinstall the service.
 * @returns {boolean} false when the worktree could not be placed (no reinstall then) or the reinstall failed.
 */
export function installBridge({ checkout, runtime, reinstall, git = runGit, exists = fs.existsSync }) {
  if (!exists(runtime)) {
    if (!placeRuntime({ checkout, runtime, git, exists })) return false;
  } else {
    const sha = head(git, checkout);
    if (!sha) return false;
    if (head(git, runtime) !== sha && git(['-C', runtime, 'checkout', '--detach', sha]).status !== 0) return false;
  }
  return Boolean(reinstall());
}
