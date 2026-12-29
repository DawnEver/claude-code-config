// The ONE place a test makes a temp directory. Every directory it hands out is removed when the test process
// exits, so a suite run reclaims every one of them whether or not the test that made it cleans up itself.
// `temp-dir.test.mjs` refuses `mkdtemp` / `tmpdir()` in a test anywhere else; `run-tests.mjs` proves a
// full run leaves nothing behind in the temp root.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made = new Set();

/** A fresh directory `<base>/<prefix>XXXXXX` (base: the temp root), removed at process exit. */
export function tempDir(prefix = 'cc-config-test-', base = tmpdir()) {
  const dir = mkdtempSync(join(base, prefix));
  made.add(dir);
  return dir;
}

/** A launcher's active Codex profile and sync override take precedence over HOME. Isolate all three. */
export function testProfile(home) {
  const profile = { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex'), CLAUDE_SYNC_DIR: '' };
  if (process.platform === 'win32') {
    profile.APPDATA = join(home, 'AppData', 'Roaming');
    profile.LOCALAPPDATA = join(home, 'AppData', 'Local');
  }
  return profile;
}

/** Use only in a serial test; register the returned restore function with t.after or finally. */
export function enterProfile(profile) {
  const saved = Object.keys(profile).map(key => [key, process.env[key]]);
  Object.assign(process.env, profile);
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** Remove every directory `tempDir` made so far (the exit hook calls it; a test may call it early). */
export function reclaimTempDirs() {
  for (const dir of made) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* reported by run-tests */ }
    made.delete(dir);
  }
}

process.on('exit', reclaimTempDirs);
