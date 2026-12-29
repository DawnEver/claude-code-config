// Run a Python module or script with THIS checkout's interpreter, on every platform.
// Launcher shipped by dev-lab: dev_lab.dev.agent_guard (a repo's own launcher at this path is kept).
//
// A bare `python` in a hook resolves through PATH, and on Windows that is the Microsoft Store
// alias. The interpreter is the project's own current environment (venv_resolver.cjs), or the main checkout's when a linked
// worktree has none. No interpreter: one line on stderr naming the bootstrap door, one walls-ledger line and exit 0
// (VENV-HAS-ITS-INTERPRETER) -- a hook that cannot run must not block the session it was meant to inform.
//
// A STALE VENV NAMES ITS FIX (every-wall-teaches, 2026-11-13): a hook module the venv's dev-lab predates fails
// `No module named dev_lab...`. When the installed dev-lab commit is not the one this checkout's uv.lock pins,
// that is ONE line naming both shas and the bootstrap door, one walls-ledger line (the shape of
// dev_lab.dev.walls.record -- the venv may not hold that module either), and exit 0. A venv carrying NO dev_lab
// (VENV-CARRIES-DEV-LAB, 2026-11-25) cannot run that door: it is named, and the bootstrap names an interpreter
// that carries dev_lab, run from the checkout.
//
// A HOOK THAT CANNOT START NEVER BLOCKS (dev-lab #639): a child's argparse usage exit (2 with `usage:` or
// `error: argument` / `invalid choice` / `unrecognized arguments`) or a missing module is a wiring fault, not a
// decision -- passed through, exit 2 blocked every prompt and looped every Stop. It becomes one line naming the fix
// and exit 0, whether or not the venv is behind its lock. A deliberate refusal (exit 2 naming its rule) still blocks.
//
// ONE RESOLVER (dev-lab #641): the environment is venv_resolver.cjs's, installed beside this launcher. An upgrade
// publishes a new environment beside the live one, so a launch never waits for one and nothing is replayed here.
'use strict';
const { spawnSync, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { currentEnv, interpreter } = require('./venv_resolver.cjs');

// Facts are shared with Python and installed unchanged beside this launcher.
function nativeSession(env) {
  let catalog;
  try {
    catalog = JSON.parse(fs.readFileSync(path.join(__dirname, 'native_session.json'), 'utf8'));
    if (!Number.isInteger(catalog.max_length) || catalog.max_length <= 0 ||
        typeof catalog.punctuation !== 'string' || !Array.isArray(catalog.harnesses) ||
        !catalog.harnesses.length || !catalog.harnesses.every((row) =>
          typeof row.primary === 'string' && Array.isArray(row.auxiliary) &&
          row.auxiliary.every((field) => typeof field === 'string'))) throw new Error('schema');
  } catch {
    throw new Error('native session catalog is missing or invalid. Door: restore the declared dev-lab installation.');
  }
  const declared = catalog.harnesses.filter((row) =>
    [row.primary, ...row.auxiliary].some((field) => Object.hasOwn(env, field)));
  if (!declared.length) return '';
  if (declared.length !== 1) {
    throw new Error('ambiguous native session harnesses. Door: run from exactly one native agent harness.');
  }
  const primary = declared[0].primary;
  const value = env[primary];
  const chars = typeof value === 'string' ? Array.from(value) : [];
  if (!chars.length || chars.length > catalog.max_length || !chars.every((char) =>
      /^[\p{L}\p{N}]$/u.test(char) || catalog.punctuation.includes(char))) {
    throw new Error(`native session ${primary} is not a session id or is missing. Door: restore the native harness identity.`);
  }
  return value;
}

let session;
try {
  session = nativeSession(process.env);
} catch (failed) {
  process.stderr.write(`[hook] ${failed.message}\n`);
  process.exit(1);
}

// The main checkout is asked of git only when it is needed -- this checkout has no interpreter, or a fault names the
// bootstrap door (HOOK-UNDER-FIVE-SECONDS, D24): a git start on every hook cost ~80 ms of the event's five seconds.
const roots = [process.env.CLAUDE_PROJECT_DIR || process.cwd()];
function withMain() {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: roots[0],
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    roots.push(path.dirname(common));
  } catch {}
  return roots;
}

const python = interpreter(roots[0]) || withMain().slice(1).map(interpreter).find(Boolean);
if (!python) {
  // VENV-HAS-ITS-INTERPRETER (dev-lab #1288, 2026-12-02): an environment that lost its interpreter (endpoint
  // protection removed it; a reclaim stopped midway) silenced every hook behind one `skipped`. Still no block --
  // the cause and the bootstrap door are named, and the wall is recorded.
  // VENV-INTERPRETER-QUARANTINED (2026-12-03): antivirus deletes the venv's python.exe and leaves the venv
  // (pyvenv.cfg, pythonw.exe): that venv is rebuilt in place, not bootstrapped.
  const gutted = roots.map(currentEnv).find((env) => fs.existsSync(path.join(env, 'pyvenv.cfg')));
  if (gutted) {
    const root = roots[roots.map(currentEnv).indexOf(gutted)];
    process.stderr.write(
      `[hook] VENV-INTERPRETER-QUARANTINED: ${gutted} lost its interpreter but not its files (likely antivirus ` +
        `quarantine), so ${process.argv.slice(2).join(' ')} did not run; not a refusal, so it passed -- door: ` +
        `rebuild that venv from ${root}: <an interpreter carrying dev_lab> -m dev_lab.dev.dep --sync ` +
        `(ccc: node scripts/setup/setup.js); ask IT for a Sophos exclusion
`,
    );
    recordWall(root, process.argv.slice(2), 'VENV-INTERPRETER-QUARANTINED');
    process.exit(0);
  }
  // ENV-REBUILDING (2026-12-11): an ephemeral box rebuilding after a reboot (dev_lab.dev.ephemeralbox) says its ETA.
  const rebuilding = roots.map(rebuildEta).find(Boolean);
  if (rebuilding) {
    process.stderr.write(`[hook] ENV-REBUILDING: this ephemeral box is rebuilding its environment after a reboot -- ` +
      `ETA ${rebuilding}; ${process.argv.slice(2).join(' ')} did not run; not a refusal, so it passed\n`);
    process.exit(0);
  }
  const lost = roots[roots.length - 1];
  process.stderr.write(
    `[hook] VENV-HAS-ITS-INTERPRETER: no interpreter in ${roots.map((root) => path.join(root, '.venv')).join(' or ')}, ` +
      `so ${process.argv.slice(2).join(' ')} did not run; not a refusal, so it passed -- run: ` +
      `<an interpreter carrying dev_lab> -m dev_lab.dev.dep --bootstrap ${lost}\n`,
  );
  recordWall(lost, process.argv.slice(2), 'VENV-HAS-ITS-INTERPRETER');
  loud(`VENV-HAS-ITS-INTERPRETER: no interpreter in ${roots.map((root) => path.join(root, '.venv')).join(' or ')} -- ` +
    `door: <an interpreter carrying dev_lab> -m dev_lab.dev.dep --bootstrap ${lost}`);
  process.exit(0);
}

const args = process.argv.slice(2);
// BASE-PYTHON-QUARANTINED (2026-12-03): on-access antivirus deletes uv's base python.exe; the venv's interpreter
// then cannot start and the hook dies unexplained. The venv's pyvenv.cfg names the base: absent, the cause and the
// reinstall door are named, the wall recorded, and the hook passes.
const base = baseMissing(python);
if (base) {
  process.stderr.write(
    `[hook] BASE-PYTHON-QUARANTINED: the base python ${base.home} of ${python} has no interpreter (likely ` +
      `antivirus quarantine), so ${args.join(' ')} did not run; not a refusal, so it passed -- door: ` +
      `uv python install ${base.version} --reinstall; ask IT for a Sophos exclusion\n`,
  );
  recordWall(roots[0], args, 'BASE-PYTHON-QUARANTINED');
  process.exit(0);
}
// AN OVERLAY WHOSE LENDER IS GONE (O73, 2026-12-17): an overlay borrows another tree's environment
// (dev_lab.dev.venvshare), dev_lab included, so with its lender gone Python dies on a bare `No module named 'dev_lab'`
// before any Python wall (dev_lab.dev.commonsfloor.lender_gone) can speak. This launcher is the one layer alive: it
// names the lender and the bootstrap door, run by the main checkout's interpreter, and spawns nothing.
const lent = lenderGone(python);
if (lent) {
  const checkout = roots.find((root) => interpreter(root) === python);
  const carrier = interpreter((roots.length > 1 ? roots : withMain())[roots.length - 1]);
  const door = carrier && carrier !== python && !lenderGone(carrier) && carrier;
  process.stderr.write(
    `[hook] COMMONS-BELOW-FLOOR: ${path.dirname(path.dirname(python))} is an overlay borrowing ${lent}, which is ` +
      `gone, so every package it lent -- dev_lab first -- is missing and ${args.join(' ')} did not run -- door: ` +
      `${door || '<an interpreter carrying dev_lab>'} -m dev_lab.dev.dep --bootstrap ${checkout}\n`,
  );
  recordWall(checkout, args, 'COMMONS-BELOW-FLOOR');
  process.exit(1);
}
const run = spawnSync(python, args, { stdio: ['inherit', 'inherit', 'pipe'], windowsHide: true });
const stderr = run.stderr ? run.stderr.toString('utf8') : '';
const fault = wiringFault(run.status, stderr);
if (!fault) {
  process.stderr.write(stderr);
  process.exit(run.status === null ? 1 : run.status);
}
const main = (roots.length > 1 ? roots : withMain())[roots.length - 1];
// VENV-CARRIES-DEV-LAB (2026-11-25): a venv with no dev_lab at all cannot run the bootstrap door it would be told to
// run, so the door names an interpreter that carries dev_lab (another checkout's on this path), run from `main`.
if (!carriesDevLab(python)) {
  const carrier = roots.map(interpreter).find((other) => other && other !== python && carriesDevLab(other));
  const bootstrap = `cd ${main} && ${carrier || '<an interpreter carrying dev_lab>'} -m dev_lab.dev.dep --bootstrap ${main}`;
  process.stderr.write(
    `[hook] VENV-CARRIES-DEV-LAB: ${python} carries no dev_lab at all, so ${args.join(' ')} could not start ` +
      `(${fault}); not a refusal, so it passed -- run: ${bootstrap}\n`,
  );
  recordWall(main, args, 'VENV-CARRIES-DEV-LAB');
  loud(`VENV-CARRIES-DEV-LAB: ${python} carries no dev_lab -- door: ${bootstrap}`);
  process.exit(0);
}
const behind = staleness(python);
const door = `${python} -m dev_lab.dev.dep --bootstrap ${main}`;
process.stderr.write(
  behind
    ? `[hook] ${fault} missing: installed dev-lab ${behind.installed.slice(0, 10)} is behind the lock's ` +
        `${behind.locked.slice(0, 10)} -- run: ${door} ` +
        `(it publishes a new environment beside this one; the next launch takes it)\n`
    :`[hook] ${args.join(' ')} could not start (${fault}); not a refusal, so it passed -- run: ${door} ` +
        `(if the installed dev-lab is current, the hook row names what dev-lab does not ship: re-render the wiring ` +
        `with ${python} -m dev_lab.dev.agent_guard --install)\n`,
);
if (behind) recordWall(main, args, 'VENV-FOLLOWS-THE-LOCK');
loud(`${args.join(' ')} could not start (${fault}) -- door: ${door}`);
process.exit(0);

// HOOKS-LIVE-OR-LOUD (dev_lab.dev.hookslive): a hook this launcher could not start says so on stderr, which the session
// never shows at SessionStart or UserPromptSubmit -- so there the cause and door are ALSO the JSON answer, to the user
// (systemMessage) and the agent (additionalContext). Still exit 0: hooks that cannot run cannot be fixed from a
// blocked prompt.
function loud(text) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('dev_lab.dev.hookdispatch');
  const event = at >= 0 ? argv.slice(at + 1).find((arg) => !arg.startsWith('--')) : '';
  if (event !== 'SessionStart' && event !== 'UserPromptSubmit') return;
  const said = `[hooks] NOT LIVE (HOOKS-LIVE-OR-LOUD): the ${event} hooks did not run. ${text}`;
  const specific = { hookEventName: event, additionalContext: said };
  process.stdout.write(JSON.stringify({ systemMessage: said, hookSpecificOutput: specific }));
}

// Whether `python`'s environment has a dev-lab distribution installed at all (the question staleness() and the deny
// engine's carriesDevLab ask); a probe that cannot answer counts as carrying it, so the older lines still speak.
function carriesDevLab(python) {
  const probe = spawnSync(python, [
    '-c',
    'import importlib.metadata as m, sys\ntry: m.distribution("dev-lab")\nexcept m.PackageNotFoundError: sys.exit(3)',
  ], { windowsHide: true });
  return probe.status !== 3;
}

// What kept the child from starting -- a missing module, any other ImportError (its own line, the real cause: #825), or
// argparse refusing its argv (exit 2 with its usage or an `error: argument` line) -- else null: a decision, passed
// through.
function wiringFault(status, text) {
  if (status === 0 || status === null) return null;
  const module = /No module named '?([\w.]+)/.exec(text);
  if (module) return module[1];
  const failed = /^ImportError: .+$/m.exec(text);
  if (failed) return failed[0];
  const usage = status === 2 && /^usage: |error: (?:argument |unrecognized arguments|the following arguments)/m;
  if (!usage || !usage.test(text)) return null;
  const verb = /(?:invalid choice|unrecognized arguments): '?([\w-]+)/.exec(text);
  return verb ? verb[1] : 'its arguments';
}

// {installed, locked}: the venv's dev-lab commit and the one uv.lock pins, when both are known and differ; else null.
function staleness(python) {
  let locked = '';
  for (const root of roots) {
    try {
      const lock = fs.readFileSync(path.join(root, 'uv.lock'), 'utf8');
      const pin = /\nname = "dev-lab"\r?\n(?:[^\n]+\n)*?source = \{ git = "[^"#]*#([0-9a-f]{7,40})"/.exec(`\n${lock}`);
      if (pin) {
        locked = pin[1];
        break;
      }
    } catch {}
  }
  if (!locked) return null;
  const probe = spawnSync(python, [
    '-c',
    [
      'import json, importlib.metadata as m',
      'try: d = m.distribution("dev-lab").read_text("direct_url.json")',
      'except Exception: d = None',
      'print(json.loads(d).get("vcs_info", {}).get("commit_id", "") if d else "")',
    ].join('\n'),
  ], { windowsHide: true });
  const installed = probe.status === 0 ? probe.stdout.toString('utf8').trim() : '';
  return installed && installed !== locked ? { installed, locked } : null;
}

// One WALLS-ARE-RECORDED line in <main>/output/logs/<yy>/<mm>/<dd>/walls/walls.jsonl (local date, as datedlog).
function recordWall(root, argv, rule) {
  try {
    const now = new Date();
    const two = (n) => String(n).padStart(2, '0');
    const day = [two(now.getFullYear() % 100), two(now.getMonth() + 1), two(now.getDate())];
    const dir = path.join(root, 'output', 'logs', ...day, 'walls');
    fs.mkdirSync(dir, { recursive: true });
    const line = {
      command_sha256: crypto.createHash('sha256').update(argv.join(' ')).digest('hex').slice(0, 16),
      remedy_present: true,
      rule,
      session,
      ts: now.toISOString(),
    };
    fs.appendFileSync(path.join(dir, 'walls.jsonl'), `${JSON.stringify(line)}\n`);
  } catch {}
}

// The venv's base interpreter directory and version when pyvenv.cfg names a `home` that no longer exists, else null.
function baseMissing(python) {
  let cfg;
  try {
    cfg = fs.readFileSync(path.join(path.dirname(path.dirname(python)), 'pyvenv.cfg'), 'utf8');
  } catch {
    return null;
  }
  const keys = Object.fromEntries(
    cfg.split(/\r?\n/).map((line) => line.match(/^\s*([\w-]+)\s*=\s*(.*?)\s*$/)).filter(Boolean)
      .map((m) => [m[1], m[2]]),
  );
  // Sophos deletes the executable alone, so its directory standing proves nothing. A legitimate base names its
  // interpreter any of these ways: Homebrew's framework bin carries `python3.14` and no `python3` (dev-lab macOS CI).
  const version = keys.version_info || keys.version || '<version>';
  const minor = version.split('.').slice(0, 2).join('.');
  const names = ['python.exe', 'python3', 'python', `python${minor}`];
  if (!keys.home || names.some((name) => fs.existsSync(path.join(keys.home, name)))) return null;
  return { home: keys.home, version };
}

// The environment `python`'s overlay borrows when it is gone, else '' (also when it borrows nothing). The marker is
// dev_lab.dev.venvpointer.BORROWED; the Python twin is dev_lab.dev.commonsfloor.lender_gone.
function lenderGone(python) {
  let lent;
  try {
    lent = fs.readFileSync(path.join(path.dirname(path.dirname(python)), 'borrowed-env.txt'), 'utf8').trim();
  } catch {
    return '';
  }
  return fs.existsSync(lent) && fs.statSync(lent).isDirectory() ? '' : lent;
}

// The ETA of a live rebuild marker (.venvs/REBUILDING.json, dev_lab.dev.ephemeralbox) under `root`, else ''.
function rebuildEta(root) {
  try {
    const eta = JSON.parse(fs.readFileSync(path.join(root, '.venvs', 'REBUILDING.json'), 'utf8')).eta;
    return typeof eta === 'number' && eta * 1000 > Date.now() ? new Date(eta * 1000).toISOString().slice(11, 16) + ' UTC' : '';
  } catch {
    return '';
  }
}
