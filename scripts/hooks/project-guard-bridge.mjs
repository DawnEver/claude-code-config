// scripts/hooks/project-guard-bridge.mjs — trusted host-adapter bridge onto a repository's
// canonical `.claude/settings*.json` guards and sanctioned doors.
//
// Family repositories declare their guard rules (`.claude/hooks/deny-commands.cjs` + `deny-rules.json`),
// lifecycle dispatcher (`.claude/hooks/py.cjs -m dev_lab.dev.hookdispatch <Event>`), and sanctioned
// doors (`permissions.allow` `Bash(...)`) once under `.claude/`. Rather than duplicating host-specific
// hook manifests in every repository or leaving dynamic path/subagent/consent rules unjudged on Codex
// and Antigravity, both `agy-hook.mjs` and `codex-hook.mjs` normalize their host wire payloads onto
// the canonical hook contract here — repo hook code is gated strictly by `~/.claude/trusted-origins`;
// every other repo is judged by the FAMILY deny rows from the machine dev-lab install (D99), never its own copy.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from '../shared/child-process.mjs';
import { fileURLToPath } from 'node:url';
import { isTrustedRepo } from '../runtime/repo-automode.mjs';
import { resolveCommand } from '../runtime/win-spawn.mjs';
import { agyToCanonicalPayload, stripAgyPromptEnvelope } from '../shared/agy-payload.mjs';
import { ownPython, OWN_ROOT } from '../shared/own-python.mjs';
import { matchesBashAllow } from '../shared/claude-policy.mjs';

export { stripAgyPromptEnvelope };

const REPAIR_RE = /^[^;&|<>`()\n\r]*-m dev_lab\.dev\.agent_guard --install(?: --force)?$/;

const CODEX_TO_CANONICAL_TOOL = {
  exec_command: () => (process.platform === 'win32' ? 'PowerShell' : 'Bash'),
  shell: () => (process.platform === 'win32' ? 'PowerShell' : 'Bash'),
  shell_command: () => (process.platform === 'win32' ? 'PowerShell' : 'Bash'),
  local_shell: () => (process.platform === 'win32' ? 'PowerShell' : 'Bash'),
  apply_patch: () => 'Edit',
};

/** Walk upward from `start` to find the nearest checkout root carrying `.claude/settings.json`. */
export function findProjectRootWithClaudeSettings(start) {
  if (!start || typeof start !== 'string') return null;
  let dir = path.resolve(start);
  for (let i = 0; i < 32; i++) {
    if (fs.existsSync(path.join(dir, '.claude', 'settings.json'))) return dir;
    if (fs.existsSync(path.join(dir, '.git'))) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function readJsonObject(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

/** The names a host tool result carries its exit status under: at its top, in the response, or in its metadata. */
const EXIT_KEYS = ['exit_code', 'exitCode', 'returncode', 'return_code', 'exit_status'];
/** Where a failed call's own text is, most specific first. */
const FAILURE_TEXT_KEYS = ['stderr', 'aggregated_output', 'aggregatedOutput', 'output', 'stdout'];

function toolResponseObject(input) {
  let response = input.tool_response;
  if (typeof response === 'string' && response.trimStart().startsWith('{')) {
    try { response = JSON.parse(response); } catch { return {}; }
  }
  return response && typeof response === 'object' && !Array.isArray(response) ? response : {};
}

/**
 * `{ status, text }` when a host tool result STATES a non-zero exit status, else `null`.
 *
 * Only a stated status is read; a failure is never inferred from output. Codex 0.172.0 states none: its
 * PostToolUse hands a shell call's output over as one scalar string with no exit status (read at tag
 * rust-v0.172.0: `post_tool_use_response` in codex-rs/core/src/tools/context.rs, `command_input` in
 * codex-rs/hooks/src/events/post_tool_use.rs), so a real Codex shell result is STATUSLESS here and passes through
 * unchanged as PostToolUse. A payload that does state one -- another host, a later Codex -- is presented the one way
 * every project hook reads a failure: the PostToolUseFailure event and an `error`.
 * The text is the response itself when it is a scalar string, else its most specific text field.
 */
export function hostToolFailure(input = {}) {
  const response = toolResponseObject(input);
  const metadata = response.metadata && typeof response.metadata === 'object' ? response.metadata : {};
  const scalar = typeof input.tool_response === 'string' && !Object.keys(response).length ? input.tool_response : '';
  for (const table of [input, response, metadata]) {
    for (const key of EXIT_KEYS) {
      if (Number.isInteger(table[key])) {
        if (table[key] === 0) return null;
        const text = scalar || (FAILURE_TEXT_KEYS.map((k) => response[k]).find((v) => typeof v === 'string' && v) ?? '');
        return { status: table[key], text };
      }
    }
  }
  return null;
}

/** Whether a host payload carries an `error` that says something: an empty one states nothing and masks nothing. */
function statesError(value) {
  return typeof value === 'string' ? value.trim() !== '' : Boolean(value);
}

/** Normalize a Codex native hook input onto the canonical Claude snake_case hook payload. */
export function codexToCanonicalPayload(claudeEvent, input = {}, { repoRoot, env = process.env, isSubagent = false } = {}) {
  const cwd = input.cwd || repoRoot || process.cwd();
  const rawTool = String(input.tool_name ?? '').split('.').at(-1);
  const mapFn = CODEX_TO_CANONICAL_TOOL[rawTool];
  const toolName = mapFn ? mapFn() : rawTool;
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const cmdArray = Array.isArray(ti.cmd) ? ti.cmd.join(' ') : Array.isArray(ti.command) ? ti.command.join(' ') : undefined;
  const command = typeof ti.command === 'string' ? ti.command
    : typeof ti.cmd === 'string' ? ti.cmd
      : cmdArray;
  const sessionId = String(input.thread_id || input.session_id || env.CODEX_THREAD_ID || env.CODEX_SESSION_ID || '');
  const out = {
    ...input,
    session_id: sessionId,
    cwd,
    hook_event_name: claudeEvent,
    ...(toolName ? { tool_name: toolName } : {}),
    ...(Object.keys(ti).length || command !== undefined
      ? { tool_input: { ...ti, ...(command !== undefined ? { command } : {}) } }
      : {}),
  };
  if (isSubagent && sessionId && !out.agent_id) out.agent_id = sessionId;
  if (claudeEvent === 'PostToolUseFailure' && !statesError(out.error)) {
    const failed = hostToolFailure(input);
    if (failed) out.error = `Exit code ${failed.status}\n${failed.text}`;
  }
  return out;
}

function matcherAdmits(matcher, toolName) {
  if (!matcher || matcher === '*') return true;
  try { return new RegExp(`^(?:${matcher})$`).test(String(toolName ?? '')); }
  catch { return String(matcher).split('|').includes(String(toolName ?? '')); }
}


function buildChildEnv(baseEnv, repoRoot, host, sessionId) {
  const env = { ...baseEnv, CLAUDE_PROJECT_DIR: repoRoot };
  if (host === 'agy') {
    if (sessionId) env.ANTIGRAVITY_CONVERSATION_ID = String(sessionId);
    if (env.ANTIGRAVITY_CONVERSATION_ID) {
      delete env.CLAUDE_CODE_SESSION_ID;
      delete env.CODEX_THREAD_ID;
      delete env.CODEX_SESSION_ID;
    }
  } else if (host === 'codex') {
    if (sessionId && !env.CODEX_THREAD_ID) env.CODEX_THREAD_ID = String(sessionId);
    if (env.CODEX_THREAD_ID) {
      delete env.CLAUDE_CODE_SESSION_ID;
      delete env.ANTIGRAVITY_CONVERSATION_ID;
    }
  }
  return env;
}

function tokenizeNodeCommand(cmd, repoRoot) {
  const expanded = cmd
    .replace(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR/g, repoRoot)
    .trim();
  const tokens = [...expanded.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  if (tokens[0] !== 'node' || /[;&|<>`$()]/.test(expanded.replace(/"[^"]*"|'[^']*'/g, ''))) return null;
  const script = path.isAbsolute(tokens[1] ?? '') ? tokens[1] : path.resolve(repoRoot, tokens[1] ?? '');
  return [script, ...tokens.slice(2)];
}

/**
 * One line for an engine that exited without a decision: its exit, the CAUSE (the engine's first stderr Error line, else its last, e.g.
 * `ReferenceError: require is not defined`), and the door. Dropping stderr left "exited 1 without a door".
 */
export function engineFailure(what, r, door) {
  const lines = String(r.stderr || r.error?.message || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const cause = lines.find(l => /^\w*Error\b/.test(l)) || lines.pop() || 'no stderr';
  return `agent-guard: ${what} exited ${r.status ?? r.error?.code ?? 1}: ${cause} -- refused (fail closed); door: ${door}`;
}

/** This bridge's own file: a fail-closed refusal names it, so a stale copied bridge in the hook wiring is visible. */
const BRIDGE_FILE = fileURLToPath(import.meta.url);
const withBridge = text => `${text}; bridge: ${BRIDGE_FILE}`;

/** Resolve whichever hook script extension (`.cjs` after dev-lab ESM migration, `.js` on older pins) the repo ships. */
function resolveHookScript(repoRoot, stem) {
  for (const ext of ['.cjs', '.js']) {
    const p = path.join(repoRoot, '.claude', 'hooks', `${stem}${ext}`);
    if (fs.existsSync(p)) return p;
  }
  return path.join(repoRoot, '.claude', 'hooks', `${stem}.cjs`);
}

/** Run dev-lab's declarative shell-deny guard directly from its data files (fail closed). */
function runDeclarativeShellGuard({ repoRoot, cwd, payload, payloadJson, childEnv, timeout = 20000, run = spawnSync }) {
  const commandText = String(payload?.tool_input?.command ?? '').trim();
  if (REPAIR_RE.test(commandText)) return { code: 0, stdout: '', stderr: '' };
  const engine = resolveHookScript(repoRoot, 'deny-commands');
  const launcher = resolveHookScript(repoRoot, 'py');
  const rules = path.join(repoRoot, '.claude', 'hooks', 'deny-rules.json');
  const repair = `node "${launcher}" -m dev_lab.dev.agent_guard --install`;
  if (!fs.existsSync(engine) || !fs.existsSync(rules)) {
    const present = ['.cjs', '.js'].map(ext => path.join(repoRoot, '.claude', 'hooks', `deny-commands${ext}`)).filter(p => fs.existsSync(p));
    const stale = present.length
      ? `; the lane has ${present.join(' and ')} yet this bridge refused: the hook wiring may run a stale copied bridge -- re-run this repo's Codex/Claude hook setup (node "${path.join(OWN_ROOT, 'scripts', 'setup', 'setup.js')}") so the wiring points at ${OWN_ROOT}`
      : '';
    return { code: 2, stdout: '', stderr: withBridge(`agent-guard: no engine at ${engine} or no rules at ${rules} -- refused (fail closed); repair: ${repair}${stale}`) };
  }
  // deny-commands gives internal Python sub-judges (liverun, shelllife, clone-check) 15 s; give the outer
  // engine at least 20 s so its structured refusal/admission wins over an opaque outer ETIMEDOUT.
  const effectiveTimeout = Math.max(timeout, 20000);
  const r = run(process.execPath, engineArgv(engine, rules), { cwd, input: payloadJson, encoding: 'utf8', timeout: effectiveTimeout, env: childEnv, windowsHide: true });
  if (r.status === 2) return { code: 2, stdout: r.stdout || '', stderr: r.stderr || '' };
  if (r.error || r.status !== 0) {
    return { code: 2, stdout: '', stderr: withBridge(engineFailure('the engine', r, `re-run agent_guard install from the current kit: ${repair}`)) };
  }
  return { code: 0, stdout: r.stdout || '', stderr: r.stderr || '' };
}

const isShellGuardWrapper = (cmd) =>
  (cmd.includes('.claude/hooks/deny-commands.cjs') || cmd.includes('.claude/hooks/deny-commands.js'))
  && cmd.includes('.claude/hooks/deny-rules.json');

/** Git for Windows normally adds only its cmd directory to PATH. Never search the checkout or run a batch shim. */
export function resolveProjectShell({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return 'sh';
  const dirs = (env.PATH || env.Path || '').split(';').filter(path.isAbsolute).join(';');
  const native = (name, PATH = dirs) => resolveCommand(name, { platform, env: { PATH, PATHEXT: '.exe' } });
  const shell = native('sh');
  if (shell) return shell;
  const git = native('git');
  if (!git || !/^(cmd|bin)$/i.test(path.basename(path.dirname(git)))) return null;
  return native('sh', path.resolve(path.dirname(git), '..', 'usr', 'bin'));
}

function runOneHandler(handler, { repoRoot, cwd, payload, payloadJson, childEnv, run = spawnSync }) {
  const cmd = String(handler?.command ?? '').trim();
  if (!cmd) return { code: 0, stdout: '', stderr: '' };
  if (REPAIR_RE.test(String(payload?.tool_input?.command ?? '').trim())) return { code: 0, stdout: '', stderr: '' };
  const timeout = Math.min(Math.max(Number(handler?.timeout || 5) * 1000, 1000), 15000);
  if (isShellGuardWrapper(cmd)) {
    return runDeclarativeShellGuard({ repoRoot, cwd, payload, payloadJson, childEnv, timeout, run });
  }
  const nodeArgv = tokenizeNodeCommand(cmd, repoRoot);
  const file = nodeArgv ? process.execPath : resolveProjectShell({ env: childEnv });
  const r = file && run(file, nodeArgv ?? ['-c', cmd], {
    cwd: nodeArgv ? repoRoot : cwd, input: payloadJson, encoding: 'utf8', timeout, env: childEnv, windowsHide: true,
  });
  if (!file || r.error) {
    const cause = file ? r.error.code || r.error.name : 'ENOENT';
    const door = !nodeArgv && cause === 'ENOENT'
      ? 'check the working directory and put sh or Git for Windows on PATH'
      : 'check this event in .claude/settings*.json and its launcher';
    return { notice: `[project-hook] ${payload.hook_event_name} via ${nodeArgv ? 'node' : 'sh'} failed (${cause}) -- door: ${door}` };
  }
  return { code: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/** The canonical (Claude) events a host's installed events reach, as a parent and as a subagent. */
export function canonicalEventsFor(host, hostEvents) {
  const out = new Set();
  for (const e of hostEvents) for (const sub of [false, true]) {
    const c = resolveCanonicalEvent(host, e, { invocationNum: 0 }, sub);
    if (c) out.add(c);
  }
  return out;
}

const FAMILY_REMEDY = 'run node scripts/setup/setup.js in cc-config (builds its own environment, whose lock carries dev-lab)';

/**
 * Run a deny engine as CommonJS whatever its extension: a pre-rename `deny-commands.js` (an older dev-lab pin) under
 * cc-config's `"type": "module"` package.json would otherwise load as ESM and die on `require`, and so would the
 * sibling `.js` it requires (`venv_resolver.js`). `__dirname`, `require` and `process.argv[2]` (the rules) stay its own.
 */
const CJS_LOADER = "const M=require('module'),fs=require('fs');const f=process.argv[1];"
  + "M._extensions['.js']=(m,file)=>m._compile(fs.readFileSync(file,'utf8'),file);"
  + "process.argv=[process.argv[0],f,...process.argv.slice(2)];const m=new M(f,null);m.filename=f;"
  + "m.paths=M._nodeModulePaths(require('path').dirname(f));require.main=m;m._compile(fs.readFileSync(f,'utf8'),f);";
export const engineArgv = (engine, rules) => ['-e', CJS_LOADER, engine, rules];

/**
 * The machine-level repair doors of a broken family guard (#1195): cc-config's setup and a fast-forward of its
 * checkout, each run alone. Named in the wall and admitted by it, so the guard's own crash never locks out its repair.
 */
export function ccConfigRepairDoors(ownRoot = OWN_ROOT) {
  return [`git -C "${ownRoot}" pull --ff-only`, `node "${path.join(ownRoot, 'scripts', 'setup', 'setup.js')}"`];
}

const samePath = (a, b) => {
  const norm = x => path.resolve(String(x)).replace(/[\\/]+$/, '');
  const [x, y] = [norm(a), norm(b)];
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
};

/** Whether `command` (run in `cwd`) is exactly one cc-config repair door, alone. */
export function isCcConfigRepair(command, cwd, ownRoot = OWN_ROOT) {
  const cmd = String(command ?? '').trim();
  if (/[;&|<>`$()\n\r]/.test(cmd.replace(/"[^"]*"|'[^']*'/g, '""'))) return false;
  const tokens = [...cmd.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3]);
  if (tokens[0] === 'node' && tokens.length === 2) {
    return samePath(path.resolve(cwd || '.', tokens[1]), path.join(ownRoot, 'scripts', 'setup', 'setup.js'));
  }
  if (tokens.join(' ') === 'git pull --ff-only') return samePath(cwd || '.', ownRoot);
  if (tokens.length === 5 && tokens[0] === 'git' && tokens[1] === '-C' && tokens.slice(3).join(' ') === 'pull --ff-only') {
    return samePath(tokens[2], ownRoot);
  }
  return false;
}

const brokenFamily = (cause, ownRoot) =>
  withBridge(`${cause} -- refused (fail closed); only its repair is admitted, each command alone: ${ccConfigRepairDoors(ownRoot).join('  then  ')}`);

/**
 * The family deny engine and rows from the dev-lab cc-config's own environment pins (D99; own-python.mjs): one source,
 * `python -m dev_lab.dev.agenthooks --path / --family-rules`, cached by engine path + mtime.
 * Never a repository's copy. Returns {engine, rules} or {error}.
 */
export function installedFamilyGuard({ python = ownPython(), run = spawnSync,
  cacheDir = path.join(os.homedir(), '.claude', 'cache') } = {}) {
  if (!python || !fs.existsSync(python)) return { error: `no cc-config interpreter at ${python}` };
  const door = args => run(python, ['-m', 'dev_lab.dev.agenthooks', ...args], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  const where = door(['--path']);
  if (where.error || where.status !== 0) return { error: `dev_lab.dev.agenthooks --path exited ${where.status ?? where.error?.code}` };
  const engine = where.stdout.trim();
  let stamp;
  try { stamp = `${engine}|${fs.statSync(engine).mtimeMs}`; } catch { return { error: `no engine at ${engine}` }; }
  const rules = path.join(cacheDir, 'family-deny-rules.json');
  const stampFile = `${rules}.stamp`;
  try { if (fs.readFileSync(stampFile, 'utf8') === stamp && fs.existsSync(rules)) return { engine, rules }; } catch { /* refresh */ }
  const rows = door(['--family-rules']);
  if (rows.error || rows.status !== 0) return { error: `dev_lab.dev.agenthooks --family-rules exited ${rows.status ?? rows.error?.code}` };
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(rules, rows.stdout);
  fs.writeFileSync(stampFile, stamp);
  return { engine, rules };
}

/** An untrusted (or repo-less) call: only the installed family rows judge it, fail closed. */
function runFamilyGuard(hostEvent, input, { host, env, isSubagent, run, family, cwd, ownRoot }) {
  if (resolveCanonicalEvent(host, hostEvent, input, isSubagent) !== 'PreToolUse') return null;
  const payload = host === 'agy'
    ? agyToCanonicalPayload('PreToolUse', input, { repoRoot: cwd, isSubagent })
    : codexToCanonicalPayload('PreToolUse', input, { repoRoot: cwd, env, isSubagent });
  if (payload.tool_name !== 'Bash' && payload.tool_name !== 'PowerShell') return null;
  const repairing = isCcConfigRepair(payload.tool_input?.command, payload.cwd || cwd, ownRoot);
  const guard = family();
  if (guard.error) {
    return repairing ? null : { denyReason: brokenFamily(`agent-guard: family deny rows unavailable: ${guard.error}; ${FAMILY_REMEDY}`, ownRoot), contexts: [], allowDoor: false };
  }
  const r = run(process.execPath, engineArgv(guard.engine, guard.rules), { cwd: payload.cwd || cwd, input: JSON.stringify(payload), encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (r.error || (r.status !== 0 && r.status !== 2)) {
    if (repairing) return null;
    const cause = engineFailure('the family engine', r, FAMILY_REMEDY).replace(' -- refused (fail closed); door: ', '; ');
    return { denyReason: brokenFamily(cause, ownRoot), contexts: [], allowDoor: false };
  }
  let reason = r.status === 2 ? (r.stderr || '').trim() : '';
  try {
    const spec = JSON.parse((r.stdout || '').trim() || '{}').hookSpecificOutput ?? {};
    if (spec.permissionDecision === 'deny') reason = String(spec.permissionDecisionReason || 'denied by family row');
  } catch { /* plain text: no decision */ }
  return reason ? { denyReason: reason, contexts: [], allowDoor: false } : null;
}

function resolveCanonicalEvent(host, hostEvent, input, isSubagent) {
  if (host === 'agy') {
    if (hostEvent === 'SessionStart') return 'SessionStart';
    if (hostEvent === 'PreInvocation' && !Number(input.invocationNum)) return 'UserPromptSubmit';
    if (hostEvent === 'PreToolUse') return 'PreToolUse';
    if (hostEvent === 'PostToolUse') return input.error || input.toolCall?.error ? 'PostToolUseFailure' : 'PostToolUse';
    if (hostEvent === 'Stop' && (!input.terminationReason || input.terminationReason === 'NO_TOOL_CALL')) {
      return isSubagent ? 'SubagentStop' : 'Stop';
    }
    return null;
  }
  if (host === 'codex') {
    if (hostEvent === 'SessionStart') return 'SessionStart';
    if (hostEvent === 'PreToolUse') return 'PreToolUse';
    if (hostEvent === 'UserPromptSubmit') return 'UserPromptSubmit';
    if (hostEvent === 'PostToolUse') return statesError(input.error) || hostToolFailure(input) ? 'PostToolUseFailure' : 'PostToolUse';
    if (hostEvent === 'Stop') return isSubagent ? 'SubagentStop' : 'Stop';
    if (hostEvent === 'SessionEnd') return 'SessionEnd';
    return null;
  }
  return hostEvent;
}

/**
 * Run a trusted checkout's `.claude/settings*.json` hooks and evaluate `permissions.allow` doors.
 * Untrusted repositories (origin absent from `~/.claude/trusted-origins`) return `null` without
 * executing any repository code.
 *
 * Returns `{ denyReason?, blockReason?, contexts: string[], allowDoor: boolean } | null`.
 */
export function runProjectGuards(hostEvent, input = {}, {
  host = 'agy',
  env = process.env,
  home = os.homedir(),
  trust,
  runGit,
  isSubagent = false,
  run = spawnSync,
  family = installedFamilyGuard,
  ownRoot = OWN_ROOT,
} = {}) {
  const start = input.workspacePaths?.[0] || input.cwd;
  const repoRoot = findProjectRootWithClaudeSettings(start);
  const trustOpts = { home, ...(trust !== undefined ? { trust } : {}), ...(runGit ? { runGit } : {}) };
  if (!repoRoot || !isTrustedRepo(repoRoot, trustOpts).trusted) {
    return runFamilyGuard(hostEvent, input, { host, env, isSubagent, run, family, ownRoot, cwd: repoRoot || start || process.cwd() });
  }

  const claudeEvent = resolveCanonicalEvent(host, hostEvent, input, isSubagent);
  if (!claudeEvent) return null;

  const settings = readJsonObject(path.join(repoRoot, '.claude', 'settings.json')) ?? {};
  const localSettings = readJsonObject(path.join(repoRoot, '.claude', 'settings.local.json')) ?? {};
  const allowPatterns = [
    ...(Array.isArray(settings.permissions?.allow) ? settings.permissions.allow : []),
    ...(Array.isArray(localSettings.permissions?.allow) ? localSettings.permissions.allow : []),
  ];

  const payload = host === 'agy'
    ? agyToCanonicalPayload(claudeEvent, input, { repoRoot, isSubagent })
    : codexToCanonicalPayload(claudeEvent, input, { repoRoot, env, isSubagent });
  const payloadJson = JSON.stringify(payload);
  const childEnv = buildChildEnv(env, repoRoot, host, payload.session_id);
  const cwd = payload.cwd || repoRoot;

  const groups = [
    ...(Array.isArray(settings.hooks?.[claudeEvent]) ? settings.hooks[claudeEvent] : []),
    ...(Array.isArray(localSettings.hooks?.[claudeEvent]) ? localSettings.hooks[claudeEvent] : []),
  ];

  const denies = [];
  const blocks = [];
  const contexts = [];
  const toolEvent = claudeEvent === 'PreToolUse' || claudeEvent === 'PostToolUse' || claudeEvent === 'PostToolUseFailure';
  const isShellTool = payload.tool_name === 'Bash' || payload.tool_name === 'PowerShell';
  let shellGuardRan = false;

  const collectResult = (res) => {
    if (res.notice) { contexts.push(res.notice); return; }
    if (res.code === 2) {
      const msg = res.stderr.trim() || 'blocked by project hook';
      if (claudeEvent === 'PreToolUse') denies.push(msg); else blocks.push(msg);
      return;
    }
    if (res.code !== 0) return;
    const trimmed = res.stdout.trim();
    if (!trimmed) return;
    let parsed = null;
    try { parsed = JSON.parse(trimmed); } catch { /* plain text */ }
    if (parsed && typeof parsed === 'object') {
      const spec = parsed.hookSpecificOutput && typeof parsed.hookSpecificOutput === 'object' ? parsed.hookSpecificOutput : {};
      if (spec.permissionDecision === 'deny') denies.push(String(spec.permissionDecisionReason || 'denied by project hook'));
      if (parsed.decision === 'block') blocks.push(String(parsed.reason || 'blocked by project hook'));
      if (spec.additionalContext) contexts.push(String(spec.additionalContext));
      if (parsed.systemMessage) contexts.push(String(parsed.systemMessage));
    } else if (claudeEvent === 'SessionStart' || claudeEvent === 'UserPromptSubmit') {
      contexts.push(trimmed);
    }
  };

  for (const group of groups) {
    if (toolEvent && !matcherAdmits(group?.matcher, payload.tool_name)) continue;
    for (const h of Array.isArray(group?.hooks) ? group.hooks : []) {
      if (isShellGuardWrapper(String(h?.command ?? ''))) shellGuardRan = true;
      collectResult(runOneHandler(h, { repoRoot, cwd, payload, payloadJson, childEnv, run }));
    }
  }

  // Declarative first-principles fallback: if a trusted repo ships `.claude/hooks/deny-rules.json`
  // and no settings row ran the shell guard yet, enforce it fail-closed on PreToolUse shell calls.
  if (claudeEvent === 'PreToolUse' && isShellTool && !shellGuardRan
    && fs.existsSync(path.join(repoRoot, '.claude', 'hooks', 'deny-rules.json'))) {
    collectResult(runDeclarativeShellGuard({ repoRoot, cwd, payload, payloadJson, childEnv, run }));
  }

  const allowDoor = claudeEvent === 'PreToolUse' && !denies.length && isShellTool
    && matchesBashAllow(payload.tool_input?.command, allowPatterns);

  return {
    ...(denies.length ? { denyReason: denies.join('\n') } : {}),
    ...(blocks.length ? { blockReason: blocks.join('\n') } : {}),
    contexts,
    allowDoor,
  };
}
