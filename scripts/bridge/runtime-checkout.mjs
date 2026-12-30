// scripts/bridge/runtime-checkout.mjs — the bridge daemon runs from its own detached git worktree.
//
// Run out of the checkout setup updates, a live daemon would block fast-forwarding that checkout.
// So setup keeps a detached worktree at RUNTIME_CHECKOUT_DIR, and moves it to the checkout's HEAD
// only together with a service reinstall (which replaces the running daemon): the daemon on disk
// and the daemon in memory never drift apart. The daemon imports only Node builtins and its own
// siblings, but the channel server it registers reads the machine's channel declaration through
// the worktree's OWN Python environment (scripts/shared/own-python.mjs: <runtime>/.venv), so every
// install (re)builds that environment from the worktree's lock before the reinstall.

import fs from 'fs';
import { spawnSync } from '../shared/child-process.mjs';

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
 * Bring the runtime worktree to the checkout's HEAD (forced: no one works in it, and a stray untracked file held it
 * three weeks behind), build its own environment, then reinstall the service.
 * `buildEnv(runtime)` builds <runtime>/.venv from the worktree's lock ({ok: true} | {error}).
 * @returns {{ok: true} | {error: string}} the error names the step that failed; nothing after it runs.
 */
export function installBridge({ checkout, runtime, reinstall, buildEnv, git = runGit, exists = fs.existsSync }) {
  if (!exists(runtime)) {
    if (!placeRuntime({ checkout, runtime, git, exists })) return { error: `git worktree add --detach ${runtime} failed (from ${checkout})` };
  } else {
    const sha = head(git, checkout);
    if (!sha) return { error: `${checkout} has no HEAD` };
    if (head(git, runtime) !== sha && git(['-C', runtime, 'checkout', '--force', '--detach', sha]).status !== 0) {
      return { error: `git -C ${runtime} checkout --force --detach ${sha} failed` };
    }
  }
  const env = buildEnv(runtime);
  if (env.error) return { error: `runtime environment: ${env.error}` };
  return reinstall() ? { ok: true } : { error: 'service reinstall failed' };
}
