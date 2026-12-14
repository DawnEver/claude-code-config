// scripts/shared/hook-deadline.mjs — a hook's OWN deadline, and the children it owns.
//
// 2026-12-01, measured on a workstation: hooks the harness abandoned at its timeout (hud-hook.js, claude-hook.mjs
// --event PreToolUse, among them) never exited, lived up to 26 h, and with hundreds resident every process start
// cost 2 to 4 s. The harness does not kill what it abandons, so a hook ends itself: armDeadline() fires below the
// harness's hook timeout, stops every child this process owns (own()), says why in ONE stderr line and exits 0 --
// the non-blocking answer a harness timeout gives, with nothing left behind. The timer is unref'd: a hook that
// finishes first exits as before. A hook never waits unbounded on stdin, a lock or the network past it.
//
// Owning a child: on Windows `taskkill /T` stops its whole tree; on POSIX an owned child is started `detached`
// (it leads its own process group) and the group is killed. A child spawned elsewhere with spawnSync is bounded by
// that call's own `timeout`, never by this module.
import { spawnSync } from './child-process.mjs';

/** The deadline of a hook entry, counted from its process start: above an event's 4.5 s wall budget, below the
 * harness's 5 s hook timeout. */
export const HOOK_DEADLINE_MS = 4800;

const owned = new Set();

/** Track `child` (started with `detached: process.platform !== 'win32'`) so the deadline stops its tree. */
export function own(child) {
  owned.add(child);
  child.on('exit', () => owned.delete(child));
  return child;
}

/** Stop `pid` and everything under it. */
export function killTree(pid, { platform = process.platform, run = spawnSync, signal = process.kill } = {}) {
  if (platform === 'win32') {
    run('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    return;
  }
  try { signal(-pid, 'SIGKILL'); } catch { /* the group is gone */ }
}

/** Stop every owned child still running. */
export function killOwned() {
  for (const child of owned) if (child.exitCode === null && child.signalCode === null) killTree(child.pid);
  owned.clear();
}

/**
 * End this process `ms` after it started (process.uptime), naming `name`: owned children are stopped, one line is
 * written, and it exits 0. Returns the (unref'd) timer.
 */
export function armDeadline(name, ms = HOOK_DEADLINE_MS, { exit = (code) => process.exit(code) } = {}) {
  const timer = setTimeout(() => {
    killOwned();
    process.stderr.write(`[deadline] ${name}: ended itself at its ${ms / 1000} s deadline (HOOK-UNDER-FIVE-SECONDS); `
      + 'its children were stopped\n');
    exit(0);
  }, Math.max(1, Math.round(ms - process.uptime() * 1000)));
  timer.unref();
  return timer;
}
