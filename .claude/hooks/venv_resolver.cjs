// WHICH ENVIRONMENT A NEW LAUNCH TAKES (dev-lab #641): the ONE rule, shipped once and required by every JS door.
// Installed beside the hook launcher and the deny engine (dev_lab.dev.agent_guard); `node venv_resolver.cjs --shell`
// renders the POSIX twin that githooks/with-venv.sh carries between its markers, and that the git hook shims and the
// remote deploy lines embed (dev_lab.dev.venvpointer.shell_function reads it there). The Python twin is
// dev_lab.dev.venvpointer.current; tests/test_dev_venv_resolver.py holds all three to one answer.
//
// THE RULE (user ruling 2026-11-20): <root>/.venv is the pointer -- a link (junction/symlink) to the published
// <root>/.venvs/<name>, or a plain environment directory never published. The answer is .venv RESOLVED, so a launch
// holds the environment itself and a later swap of the link leaves it running; a missing .venv answers <root>/.venv,
// so every miss names it (the door: dev_lab.dev.dep --bootstrap).
'use strict';
const fs = require('fs');
const path = require('path');

const POINTER = '.venv';
const HOME = '.venvs';
//: Both interpreter layouts, probed in this order (dev_lab.dev.venvpath.CANDIDATE_RELATIVE_PATHS).
const TAILS = [['Scripts', 'python.exe'], ['bin', 'python']];

/** The environment a NEW launch in checkout `root` runs from. */
function currentEnv(root) {
  const link = path.join(root, POINTER);
  try {
    return fs.realpathSync.native(link);
  } catch {
    return link;
  }
}

/** The first existing interpreter of `root`'s current environment, else null. */
function interpreter(root) {
  const env = currentEnv(root);
  for (const tail of TAILS) {
    const found = path.join(env, ...tail);
    if (fs.existsSync(found)) return found;
  }
  return null;
}

//: The base interpreter names a pyvenv.cfg `home` may hold (dev_lab.dev.venvpath._BASE_NAMES).
const BASE_NAMES = ['python.exe', 'python3', 'python'];

/** BASE-PYTHON-QUARANTINED (2026-12-03): the refusal for `root`'s current environment when its pyvenv.cfg `home`
 * lacks the base interpreter (an endpoint scanner removed uv's managed python.exe), else null. The Python twin is
 * dev_lab.dev.venvpath.missing_base; spawning such a venv fails only with the uv trampoline's `entity not found`. */
function missingBase(root) {
  const env = currentEnv(root);
  let text;
  try {
    text = fs.readFileSync(path.join(env, 'pyvenv.cfg'), 'utf8');
  } catch {
    return null;
  }
  const cfg = {};
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at >= 0) cfg[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  const home = cfg.home;
  const present = (name) => {
    try {
      return fs.statSync(path.join(home, name)).isFile();
    } catch {
      return false;
    }
  };
  if (!home || BASE_NAMES.some(present)) return null;
  const posix = (p) => p.replace(/\\/g, '/');
  const exe = process.platform === 'win32' ? BASE_NAMES[0] : BASE_NAMES[1];
  return (
    `BASE-PYTHON-QUARANTINED: the venv's base interpreter ${posix(home)}/${exe} is missing ` +
    `(removed or quarantined), so ${posix(env)} cannot start; door: python -m dev_lab.dev.netverb -- ` +
    `uv python install ${cfg.version_info || '<version>'} --reinstall, then python -m dev_lab.dev.venvfollow ` +
    `--root ${posix(root)}`
  );
}

/** The POSIX twin: one line defining `_current_env ROOT`, which prints the same answer as currentEnv. It holds no
 * `%`: a crontab line embeds it, and cron reads an unescaped `%` as a newline. */
function shellFunction() {
  return (
    `_current_env() { if [ -d "$1/${POINTER}" ]; then (cd -P "$1/${POINTER}" && pwd -P); ` +
    `else echo "$1/${POINTER}"; fi; }`
  );
}

module.exports = { HOME, POINTER, TAILS, currentEnv, interpreter, missingBase, shellFunction };

if (require.main === module) {
  const [verb, root] = process.argv.slice(2);
  if (verb === '--shell') process.stdout.write(`${shellFunction()}\n`);
  else if (verb === '--current' && root) process.stdout.write(`${currentEnv(root)}\n`);
  else {
    process.stderr.write('usage: venv_resolver.cjs --shell | --current ROOT\n');
    process.exit(2);
  }
}
