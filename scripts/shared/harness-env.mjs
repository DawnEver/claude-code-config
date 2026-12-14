// scripts/shared/harness-env.mjs -- the environment a harness is started with carries only ITS OWN identity.
//
// Measured 2026-11-29/30 (Codex shells on a workstation): a shell whose parent was codex.exe held CLAUDE_CODE_SESSION_ID
// next to CODEX_THREAD_ID, persisted in no user/machine scope and no profile, so dev_lab.dev.native_session refused
// every commit as ambiguous. A Codex process (the app-server daemon above all, which outlives whoever started it)
// inherits the env of what spawned it: the session bridge, itself started from a Claude session. So every spawn of a
// harness drops every OTHER harness's identity names and sets HARNESS_AGENT to its own. The names are dev-lab's ONE
// table (dev_lab/dev/native_session.json), read under this checkout's own interpreter, never restated here.

import { spawnSync } from './child-process.mjs';
import fs from 'fs';
import path from 'path';
import { ownPython } from './own-python.mjs';
import { buildOwnEnv } from '../setup/own-env.mjs';

const ENV_DOOR = "build this checkout's environment with `node scripts/setup/setup.js`";
const READ = "import importlib.resources as r; print(r.files('dev_lab.dev').joinpath('native_session.json').read_text(encoding='utf-8'))";
let cached = null;

/** The door when *python*'s venv lost its BASE interpreter (pyvenv.cfg `home` lacks it), else null. Measured
 * 2026-12-03: an endpoint scanner removed uv's managed python.exe at boot, and the uv trampoline said only
 * `entity not found`; setup.js cannot run on that base either, so the door is the reinstall, then venvfollow. */
export function missingBase(python) {
  const env = path.dirname(path.dirname(python));
  let text;
  try { text = fs.readFileSync(path.join(env, 'pyvenv.cfg'), 'utf8'); } catch { return null; }
  const cfg = Object.fromEntries(text.split(/\r?\n/).filter(l => l.includes('='))
    .map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
  const present = n => { try { return fs.statSync(path.join(cfg.home, n)).isFile(); } catch { return false; } };
  if (!cfg.home || ['python.exe', 'python3', 'python'].some(present)) return null;
  const posix = p => p.replace(/\\/g, '/');
  const exe = process.platform === 'win32' ? 'python.exe' : 'python3';
  return `the venv's base interpreter ${posix(cfg.home)}/${exe} is missing (removed or quarantined); door: ` +
    `python -m dev_lab.dev.netverb -- uv python install ${cfg.version_info || '<version>'} --reinstall, ` +
    `then python -m dev_lab.dev.venvfollow --root ${posix(path.dirname(env))}`;
}

/**
 * `{agent: [primary, ...auxiliary]}` from dev-lab's native_session.json. Throws naming the door.
 *
 * A MISSING interpreter (ENOENT) is rebuilt once through `buildOwnEnv`, said on stderr, then read again: endpoint
 * protection has removed a venv's python.exe again and again (dev-lab #1288, #1295), and every ccc start then died
 * on this line until a person ran setup by hand.
 */
export function identityNames({ python = ownPython(), run = spawnSync, rebuild = buildOwnEnv, say = (l) => process.stderr.write(`${l}
`) } = {}) {
  const injected = run !== spawnSync;
  if (cached && !injected) return cached;
  let r = run(python, ['-c', READ], { encoding: 'utf8', windowsHide: true });
  if (r.error?.code === 'ENOENT') {
    say(`[ccc] ${python} is missing (endpoint protection removes it); rebuilding this checkout's environment once ...`);
    const built = rebuild();
    if (built.error) throw new Error(`cannot read dev_lab.dev.native_session's table: ${python} is missing and the rebuild failed (${built.error}): ${ENV_DOOR}`);
    say('[ccc] environment rebuilt');
    r = run(python, ['-c', READ], { encoding: 'utf8', windowsHide: true });
  }
  if (r.error || r.status !== 0) {
    const why = r.error ? (r.error.code || r.error.message) : ((r.stderr || '').trim().split('\n').slice(-1)[0] || 'no stderr');
    throw new Error(`cannot read dev_lab.dev.native_session's table under ${python} (${why}): ${missingBase(python) || ENV_DOOR}`);
  }
  const names = Object.fromEntries(JSON.parse(r.stdout).harnesses.map(h => [h.agent, [h.primary, ...h.auxiliary]]));
  if (!injected) cached = names;
  return names;
}

/** A copy of *env* for starting *agent*: every other harness's identity names dropped, HARNESS_AGENT=*agent*. */
export function ownIdentityEnv(agent, env = process.env, names = identityNames()) {
  if (!names[agent]) throw new Error(`${agent} is not a harness of dev_lab/dev/native_session.json (${Object.keys(names).join(', ')})`);
  const out = { ...env };
  for (const [other, keys] of Object.entries(names)) if (other !== agent) for (const k of keys) delete out[k];
  out.HARNESS_AGENT = agent;
  return out;
}
