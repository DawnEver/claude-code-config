// scripts/setup/own-env.mjs -- setup's first Python step: build this checkout's own environment (.venv) from
// its lock, so every door (own-python.mjs) runs the versions uv.lock pins. Frozen: setup never relocks.
//
// Through the family door `dev_lab.dev.dep --bootstrap`, never an in-place `uv sync`: every ccc session runs its
// launcher from <root>/.venv, and on Windows an in-place sync cannot remove a live .venv\Scripts (os error 5,
// measured 2026-11-29). The door builds <root>/.venvs/<key>-<stamp> beside it, repoints the .venv link, and keeps
// any env a process still runs from. It runs under `uv run --no-project --with dev-lab`, so it works with no env.

import fs from 'fs';
import path from 'path';
import { spawnSync } from '../shared/child-process.mjs';
import { OWN_ROOT, ownPython } from '../shared/own-python.mjs';

/** The dev-lab requirement, derived from `[tool.uv.sources] dev-lab` in <root>/pyproject.toml. */
export function devLabSource({ root = OWN_ROOT } = {}) {
  const text = fs.readFileSync(path.join(root, 'pyproject.toml'), 'utf8');
  const m = text.match(/^dev-lab\s*=\s*\{\s*git\s*=\s*"([^"]+)"\s*,\s*branch\s*=\s*"([^"]+)"/m);
  if (!m) throw new Error(`${root}/pyproject.toml declares no [tool.uv.sources] dev-lab = { git, branch }`);
  return `dev-lab @ git+${m[1]}@${m[2]}`;
}

/** The interpreter request, `[project] requires-python` of <root>/pyproject.toml: without it uv may pick a Python
 * dev-lab cannot resolve on. */
export function requiresPython({ root = OWN_ROOT } = {}) {
  const m = fs.readFileSync(path.join(root, 'pyproject.toml'), 'utf8').match(/^requires-python\s*=\s*"([^"]+)"/m);
  if (!m) throw new Error(`${root}/pyproject.toml declares no [project] requires-python`);
  return m[1];
}

/** Bootstrap this checkout's env via dev-lab's door. @returns {{ok: true} | {error: string}} */
export function buildOwnEnv({ root = OWN_ROOT, run = spawnSync } = {}) {
  let source, python;
  try { source = devLabSource({ root }); python = requiresPython({ root }); } catch (err) { return { error: err.message }; }
  const args = ['run', '--no-project', '--python', python, '--with', source, 'python', '-m', 'dev_lab.dev.dep', '--bootstrap', root];
  // cwd: dep moves a primary checkout's env only when run from that checkout.
  const res = run('uv', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  if (res.error?.code === 'ENOENT') return { error: 'uv is not installed (https://docs.astral.sh/uv/); cc-config builds its own environment with it' };
  if (res.error) return { error: `uv run failed: ${res.error.message}` };
  if (res.status !== 0) {
    const lines = `${res.stdout || ''}\n${res.stderr || ''}`.split('\n').map((l) => l.trim()).filter(Boolean);
    const why = lines.find((l) => l.startsWith('REFUSED:')) || lines.pop() || `exit ${res.status}`;
    return { error: `python -m dev_lab.dev.dep --bootstrap ${root} failed: ${why}` };
  }
  return { ok: true };
}

/** The module every channel door imports: a built env that cannot import it is no env for the bridge. */
export const DOOR_MODULE = 'dev_lab.dev.devhost';

/** Build <root>'s env, then prove its interpreter imports DOOR_MODULE. @returns {{ok: true} | {error: string}} */
export function buildDoorEnv({ root = OWN_ROOT, run = spawnSync, platform = process.platform } = {}) {
  const built = buildOwnEnv({ root, run });
  if (built.error) return built;
  const python = ownPython({ root, platform });
  const res = run(python, ['-c', `import ${DOOR_MODULE}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  if (res.error || res.status !== 0) {
    const why = res.error ? res.error.message : (String(res.stderr || '').trim().split('\n').pop() || `exit ${res.status}`);
    return { error: `${python} cannot import ${DOOR_MODULE} after the build: ${why} (the lock of ${root} must carry dev-lab; re-run node scripts/setup/setup.js)` };
  }
  return { ok: true };
}
