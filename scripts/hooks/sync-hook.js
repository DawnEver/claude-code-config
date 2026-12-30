#!/usr/bin/env node
// sync-hook.js — keep the cc-config working tree, and its own environment, current across hosts.
//
// cc-config's .venv is the one interpreter its Python doors run under (scripts/shared/own-python.mjs), and
// uv.lock pins what it holds -- ai-lab among it. A pull that changes pyproject.toml or uv.lock is handed to a
// detached run that fills the venv first, moves the tree, settles the venv and refreshes the provider cache.
//
// Local work is never mixed with upstream: a tree with uncommitted edits to tracked files, or
// with commits its upstream lacks, is left exactly as it is and the notice names the command.
//
// Two modes, wired to two hook events in claude_settings.json:
//   --pull             Fast-forward the repo onto its upstream (bounded fetch and merge).
//                      The provider launchers run it before loading repo modules.
//   --pull-background  SessionStart: start --pull detached and return at once with a
//                      one-line notice, so a session never waits on the network.
//   --remind  SessionEnd:   report uncommitted files / unpushed commits. The
//             outbound direction stays an explicit user action by design — see
//             .claude/memory/2026/06/06/feedback-no-auto-push.md.
//
// Cross-host rules this file obeys (mixed OS, usernames, and drive letters):
//   * No absolute path, drive letter, branch name, or remote name is assumed.
//     The repo root comes from this module's own location: setup links
//     ~/.claude/scripts at the repo, and Node resolves a module through the
//     link to its real path on every platform.
//   * Git is never allowed to prompt (GIT_TERMINAL_PROMPT=0; GCM_INTERACTIVE=never,
//     or Git Credential Manager opens a sign-in window on every session start) and
//     every network step is bounded, so an offline host or a credential prompt
//     cannot stall startup.
//   * Only plumbing output is parsed (porcelain, rev-list). Git's human-facing
//     text is localized and is never matched against.
//   * Nothing here is fatal. Every failure degrades to a silent no-op, and a
//     notice goes out via systemMessage — user-visible, never model context.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile, execFileSync, spawn } from '../shared/child-process.mjs';
import { fileURLToPath } from 'url';
import { isMain } from '../shared/is-main.mjs';

// Bounded so a slow or offline host retries next session instead of hanging
// this one. Override from the `env` block of claude_settings.json.
const FETCH_TIMEOUT_MS = Number(process.env.CLAUDE_SYNC_FETCH_TIMEOUT_MS) || 6000;
const LOCAL_TIMEOUT_MS = 5000;

// Deliberately far above any legitimate local fast-forward. A timeout here is
// not a safety net: execFileSync enforces it by killing git, and killing a merge
// partway through a working-tree update leaves some files advanced and others
// not. This bound exists only to contain a pathological hang, and a trip is
// reported as the data-integrity event it is.
const MERGE_TIMEOUT_MS = 60000;

/** Repo root for a module living at <repo>/scripts/hooks/<file>. */
export function repoRootFrom(modulePath) {
  return path.resolve(path.dirname(modulePath), '..', '..');
}

// Derived from this module's location, which is the cross-host guarantee: no
// username, drive letter, or checkout path is baked in. CLAUDE_SYNC_REPO is the
// escape hatch for a repo laid out differently (and for the integration tests).
export const REPO = process.env.CLAUDE_SYNC_REPO || repoRootFrom(fileURLToPath(import.meta.url));


function git(args, { cwd = REPO, timeout = LOCAL_TIMEOUT_MS, allowFail = false } = {}) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    }).trim();
  } catch (err) {
    if (allowFail) return null;
    throw err;
  }
}

// `.git` is a directory in a normal clone and a file in a linked worktree;
// either way it means this is a repo.
const isRepo = (repo = REPO) => fs.existsSync(path.join(repo, '.git'));

// The upstream commit, or null when the branch has no upstream configured —
// normal on a freshly cloned host, and not an error.
function upstreamCommit(cwd = REPO) {
  return git(['rev-parse', '--verify', '--quiet', '@{u}'], { cwd, allowFail: true });
}

function countIn(cwd, ...args) {
  const n = Number(git(['rev-list', '--count', ...args], { cwd, allowFail: true }));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Dirty entries, upstream presence and commits ahead, from one
 * `git status --porcelain=v2 --branch` — the whole reminder in a single git call.
 */
export function parseBranchStatus(out) {
  let dirty = 0, upstream = false, ahead = 0;
  for (const line of out.split('\n')) {
    if (!line) continue;
    if (!line.startsWith('# ')) dirty++;
    else if (line.startsWith('# branch.upstream ')) upstream = true;
    else if (line.startsWith('# branch.ab ')) ahead = Number(line.split(' ')[2]) || 0;
  }
  return { dirty, upstream, ahead };
}

/** Pull-mode notice for one repo, or null when there is nothing worth saying. */
export function formatPull(result, label = 'cc-config') {
  if (!result) return null;                       // already current, or skipped
  const { pulled, note, aside } = result;
  if (note) return `[${label}] not updated: ${note}`;
  if (pulled > 0 && aside) return `[${label}] fast-forwarded ${pulled} commit(s) from upstream; ${aside}`;
  if (pulled > 0 && result.repairError) return `[${label}] fast-forwarded ${pulled} commit(s), but setup repair failed: ${result.repairError}`;
  if (pulled > 0) return `[${label}] fast-forwarded ${pulled} commit(s) from upstream`;
  return null;
}

/** Why uncommitted edits keep a behind tree where it is, or null when there are none. */
function localChangesNote(dirty, behind, repo) {
  return dirty > 0
    ? `${dirty} local change(s), ${behind} commit(s) behind — commit or stash, then: git -C "${repo}" pull --ff-only`
    : null;
}

/** Reminder notice, or null when the tree is clean and fully pushed. */
export function formatReminder({ dirty = 0, ahead = 0, noUpstream = false } = {}) {
  const parts = [];
  if (ahead > 0) parts.push(`${ahead} unpushed commit(s)`);
  if (dirty > 0) parts.push(`${dirty} uncommitted file(s)`);
  // A branch with no upstream is never fast-forwarded by the pull half, and
  // silence there is indistinguishable from "already current". Say so.
  if (noUpstream) parts.push('no upstream set — this host will never auto-update');
  if (!parts.length) return null;

  const action = ahead > 0
    ? `push: git -C "${REPO}" push`
    : dirty > 0
      ? `review: git -C "${REPO}" status`
      : `set one: git -C "${REPO}" branch --set-upstream-to=origin/<branch>`;
  return `[cc-config] ${parts.join(' · ')} — ${action}`;
}

/**
 * Why a fast-forward did not happen, in git's own words where possible.
 * Reporting every failure as "local edits" hides the one case that needs
 * attention: a merge killed mid-checkout leaves a half-updated tree.
 */
export function formatMergeFailure(err) {
  if (err?.killed || err?.signal) {
    return 'update interrupted mid-checkout — verify with `git status`';
  }
  const lines = String(err?.stderr || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  // Git states the reason on its `error:`/`fatal:` line and lists the affected
  // paths after it, so the primary line is the summary — not the last line.
  const reason = lines.find((l) => /^(error|fatal):/i.test(l)) || lines[0] || '';
  const clipped = reason.length > 160 ? `${reason.slice(0, 157)}...` : reason;
  return clipped ? `git refused the update: ${clipped}` : 'git refused the update';
}

// ── modes ──

/** Where a file that stood in an update's way is kept, never deleted. */
export const asideRoot = () => path.join(os.homedir(), '.claude', 'set-aside');

/**
 * Move aside each untracked file of `repo` that `range` brings as a tracked one: git refuses the whole update for
 * one of them, and a generated file later committed upstream held a host three days behind (2026-12-30).
 * @returns {string|null} what was moved and where, or null when nothing stood in the way.
 */
export function setAside(repo, range, root = asideRoot()) {
  const list = (args) => (git(args, { cwd: repo, allowFail: true }) || '').split('\0').filter(Boolean);
  const untracked = new Set(list(['ls-files', '--others', '--exclude-standard', '-z']));
  const inTheWay = list(['diff', '--name-only', '--diff-filter=A', '-z', range]).filter((f) => untracked.has(f));
  if (!inTheWay.length) return null;
  const kept = path.join(root, new Date().toISOString().replace(/[:.]/g, '-'));
  for (const file of inTheWay) {
    const to = path.join(kept, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(repo, file), to);
    fs.rmSync(path.join(repo, file));
  }
  return `${inTheWay.length} untracked file(s) the update brings are kept in ${kept}`;
}

/**
 * Fast-forward `repo` onto its upstream, or say why not. `beforeMerge(range)` may return a result
 * to report instead of merging. `afterPull(range)` runs only when the
 * tree moved; its error string (or throw) is reported as `repairError`.
 */
export async function pullRepo(repo, { beforeMerge = null, afterPull = null, fetched = null } = {}) {
  if (!repo || !isRepo(repo)) return null;
  const g = (args, opts = {}) => git(args, { cwd: repo, ...opts });

  // A held index.lock means another git process (another session, a background
  // fetch) is mid-write. That is transient and expected — stay quiet.
  const gitDir = g(['rev-parse', '--git-dir'], { allowFail: true });
  if (!gitDir) return null;
  if (fs.existsSync(path.join(path.resolve(repo, gitDir), 'index.lock'))) return null;

  // Network step, isolated and bounded. Offline, no remote, or an auth prompt
  // all land here and are all normal.
  // `fetched`: the caller already fetched (true) or failed to (false), concurrently with other repos.
  if (fetched === false) return null;
  if (fetched !== true) {
    try {
      g(['fetch', '--quiet', '--no-tags'], { timeout: FETCH_TIMEOUT_MS });
    } catch {
      return null;
    }
  }

  const up = upstreamCommit(repo);
  const head = g(['rev-parse', 'HEAD'], { allowFail: true });
  if (!up || up === head) return null;

  const behind = countIn(repo, `HEAD..${up}`);
  const ahead = countIn(repo, `${up}..HEAD`);

  // Local commits the upstream lacks: ff-only would refuse, and merging or
  // rebasing unattended is exactly what must not happen here. Report only.
  if (ahead > 0) return { pulled: 0, note: `${ahead} unpushed commit(s) — needs a manual merge or push` };

  // Uncommitted edits to tracked files: git would carry non-overlapping ones across the merge,
  // and the session would then run upstream code interleaved with half-finished local work.
  // Leave the tree alone. Untracked files are not edits; git refuses to overwrite one anyway.
  const status = g(['status', '--porcelain', '--untracked-files=no'], { allowFail: true });
  const local = localChangesNote(status ? status.split('\n').filter(Boolean).length : 0, behind, repo);
  if (local) return { pulled: 0, note: local };

  const instead = beforeMerge?.(`${head}..${up}`);
  if (instead) return instead;

  let aside = null;
  try {
    aside = setAside(repo, `${head}..${up}`);
    g(['merge', '--ff-only', up], { timeout: MERGE_TIMEOUT_MS });
  } catch (err) {
    return { pulled: 0, note: formatMergeFailure(err) };
  }

  let repairError = null;
  try { repairError = (await afterPull?.(`${head}..${up}`)) || null; } catch (err) { repairError = err?.message || String(err); }
  return { pulled: behind, repairError, ...(aside ? { aside } : {}) };
}

// A pull replaces inodes, which breaks the hard link claude-hud requires
// (docs/sync-architecture.md §10). SessionStart also runs setup-check-hook,
// but hook order within an event is not guaranteed, so repair here too.
const relink = async () => { (await import('../setup/check-links.js')).checkLinks(); return null; };

/** `git fetch` without blocking the event loop: true once fetched, false offline/no remote/timeout. */
export const fetchRepo = (repo) => new Promise((resolve) => {
  if (!repo || !isRepo(repo) || fs.existsSync(path.join(repo, '.git', 'index.lock'))) return resolve(false);
  execFile('git', ['-c', 'core.quotepath=false', 'fetch', '--quiet', '--no-tags'], {
    cwd: repo, timeout: FETCH_TIMEOUT_MS, windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  }, (err) => resolve(!err));
});

/** Regenerate the provider cache against the environment now synced: an error string, or null. */
async function refreshCache() {
  const cache = (await import('../setup/provider-setup.mjs')).refreshProviderCache();
  return cache.error ? `provider cache refresh failed: ${cache.error} — run: node scripts/setup/setup.js` : null;
}

/** Whether `range` touches the dependencies, i.e. the update must rebuild the env. */
export const depsChanged = (repo, range) =>
  Boolean(git(['diff', '--name-only', range, '--', 'pyproject.toml', 'uv.lock'], { cwd: repo, allowFail: true }));

/** Whether `range` changes what only setup puts in place: the bridge's runtime checkout, or setup itself. */
export const setupChanged = (repo, range) =>
  Boolean(git(['diff', '--name-only', range, '--', 'scripts/bridge', 'scripts/setup'], { cwd: repo, allowFail: true }));

// The detached dependency update's record: {pid, at} while it runs, {error, at} when it failed;
// absent once it succeeded. The next launch reports a failure and retries it.
export const venvStateFile = () => path.join(os.homedir(), '.claude', 'own-env-update.json');
const readState = () => { try { return JSON.parse(fs.readFileSync(venvStateFile(), 'utf8')); } catch { return null; } };
const writeState = (s) => { try { fs.mkdirSync(path.dirname(venvStateFile()), { recursive: true }); fs.writeFileSync(venvStateFile(), JSON.stringify(s)); } catch { /* best effort */ } };
const STALE_RUN_MS = 15 * 60000;

/** Build the env of `repo` through the bootstrap door, the ONE env builder: an error string, or null. */
async function bootstrapEnv({ root }) {
  return (await import('../setup/own-env.mjs')).buildOwnEnv({ root });
}

/** Run the updated tree's setup: the bridge moves to it, the shared settings follow. An error string, or null. */
async function runSetup({ root }) {
  try {
    execFileSync(process.execPath, [path.join(root, 'scripts', 'setup', 'setup.js')],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: STALE_RUN_MS });
    return null;
  } catch (err) {
    const why = String(err.stdout || '').split('\n').find((l) => l.startsWith('ERR')) || err.message;
    return `setup failed: ${why.trim()} — run: node scripts/setup/setup.js`;
  }
}

/**
 * A dependency-changing update in one detached run: the tree moves, then the bootstrap door
 * (`dev_lab.dev.dep --bootstrap`) builds a fresh env beside the live one and repoints .venv -- never an
 * in-place `uv sync`, which on Windows cannot remove a live .venv and leaves it half-removed (os error 5).
 * A process still running from the old env keeps it. Then the provider cache, then the new tree's setup.
 */
export async function updateOwnDeps(repo, { build = bootstrapEnv, refresh = refreshCache, setup = runSetup } = {}) {
  writeState({ pid: process.pid, at: Date.now() });
  const pulled = await pullRepo(repo, { afterPull: relink });
  // A retry may find the tree already moved (the build failed after the merge): build regardless.
  let error = pulled?.note || null;
  if (!error) {
    const built = await build({ root: repo });
    if (built?.error) error = `${built.error} — run: node scripts/setup/setup.js`;
  }
  // The cache is refreshed only against a built env.
  error ||= await refresh();
  error ||= await setup({ root: repo });
  if (error) writeState({ error, at: Date.now() }); else fs.rmSync(venvStateFile(), { force: true });
  return error;
}

const detachedUpdate = (repo) => spawn(process.execPath, [fileURLToPath(import.meta.url), '--deps', repo],
  { detached: true, stdio: 'ignore', windowsHide: true }).unref();

/**
 * Fast-forward cc-config. A code-only update moves the tree here; one that changes the dependencies, or retries
 * a failed one, goes to the detached run instead.
 */
export async function runPull(fetched = null, { repo = REPO, background = detachedUpdate } = {}) {
  const state = readState();
  if (state?.pid && Date.now() - state.at < STALE_RUN_MS) return { pulled: 0, note: 'dependency update still running in the background' };
  const handOff = (why) => { background(repo); return { pulled: 0, note: `${why}; updating in the background (merge, env bootstrap, provider cache)` }; };
  if (state?.error) return handOff(`last dependency update failed: ${state.error}`);
  return pullRepo(repo, {
    fetched,
    beforeMerge: (range) => (depsChanged(repo, range) ? handOff('the update changes its dependencies')
      : setupChanged(repo, range) ? handOff('the update changes what setup installs') : null),
    afterPull: relink,
  });
}

function runRemind() {
  if (!isRepo()) return null;
  const out = git(['status', '--porcelain=v2', '--branch'], { allowFail: true });
  if (out === null) return null;
  const { dirty, upstream, ahead } = parseBranchStatus(out);
  if (upstream) return formatReminder({ dirty, ahead });
  // No upstream: count commits no remote has; a repo with no remote at all is local by design.
  const hasRemote = Boolean(git(['remote'], { allowFail: true }));
  return formatReminder({
    dirty,
    ahead: hasRemote ? countIn(REPO, 'HEAD', '--not', '--remotes') : 0,
    noUpstream: hasRemote,
  });
}

/**
 * Local-only dirty/unpushed reminder under one wall-clock budget (used by Codex SessionEnd and
 * Antigravity Stop; never performs network work or holds shutdown open).
 */
export async function boundedRepoReminder({ budgetMs = 1200, now = Date.now, run = execFileSync } = {}) {
  const until = now() + budgetMs;
  const localGit = (args) => {
    const timeout = until - now();
    if (timeout <= 0) throw new Error('reminder budget exhausted');
    return run('git', args, {
      cwd: REPO, timeout, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  };
  try {
    const dirty = localGit(['status', '--porcelain']).split('\n').filter(Boolean).length;
    let upstream = false, ahead = 0;
    try { upstream = !!localGit(['rev-parse', '--verify', '--quiet', '@{u}']); } catch { /* new branch */ }
    if (upstream) ahead = Number(localGit(['rev-list', '--count', '@{u}..HEAD'])) || 0;
    return formatReminder({ dirty, ahead, noUpstream: !upstream });
  } catch { return null; }
}

// ── hook plumbing ──

// Hooks receive their payload on stdin. Absent stdin (manual run) or a stalled
// writer must not hold the session open.
function readPayload() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve({});
    let raw = '';
    const done = (payload) => {
      clearTimeout(timer);
      process.stdin.destroy();
      resolve(payload);
    };
    const timer = setTimeout(() => done({}), 2000);
    timer.unref?.();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => {
      try { done(JSON.parse(raw || '{}')); } catch { done({}); }
    });
    process.stdin.on('error', () => done({}));
  });
}

// SessionStart fires on startup, resume, clear, and compact. Only a fresh
// session should move the tree out from under a running one; an unrecognized
// or absent source is treated as a startup so the sync is not silently lost.
export function isStartup(payload) {
  const source = payload?.source;
  return !source || source === 'startup';
}

/** Where a detached --pull leaves its JSON result: what the last background sync did. */
export const backgroundLog = () => path.join(os.tmpdir(), 'cc-config-sync-hook.json');

/**
 * Start --pull as a detached process writing to backgroundLog(), and return the one-line notice.
 * The session never waits on the fetch; the pulled tree serves the NEXT session.
 */
export function startBackgroundPull({ log = backgroundLog(), run = spawn, env = process.env } = {}) {
  let last = '';
  try {
    const { note } = JSON.parse(fs.readFileSync(log, 'utf8')).ccConfigSync ?? {};
    if (note && !note.includes('in the background')) last = `; the last one did not update: ${note}`;
  } catch { /* no earlier result */ }
  try {
    const out = fs.openSync(log, 'w');
    const child = run(process.execPath, [fileURLToPath(import.meta.url), '--pull'],
      { detached: true, stdio: ['ignore', out, out], windowsHide: true, env });
    child.unref();
    fs.closeSync(out);
    return `cc-config sync started in the background (result: ${log})${last}`;
  } catch (err) { return `cc-config background sync did not start: ${err.message}`; }
}

async function main() {
  const mode = process.argv[2];
  const payload = mode === '--pull' || mode === '--pull-background' ? await readPayload() : {};
  let notice = null;
  let syncResult = null;

  if (mode === '--pull') {
    // Provider launchers already run this hook before loading any repo-owned
    // modules. Their child CLI inherits the marker, avoiding a second network
    // fetch when Claude subsequently emits SessionStart. Direct `claude`
    // launches have no marker and still update here.
    if (isStartup(payload) && process.env.CC_CONFIG_STARTUP_SYNCED !== '1') {
      syncResult = await runPull(await fetchRepo(REPO));
      notice = formatPull(syncResult) || null;
      // SessionStart hooks run in parallel, so ensure.mjs may already have (re)started the
      // bridge from the pre-pull tree; ensure again so the pulled code serves this session.
      // Only for this hook's own checkout: a pull of another tree (CLAUDE_SYNC_REPO, as the tests
      // set) must never replace the machine's daemon with one served from this file's tree.
      if (syncResult?.pulled > 0 && REPO === repoRootFrom(fileURLToPath(import.meta.url))) {
        try { await (await import('../bridge/ensure.mjs')).ensureDaemon({ replace: true }); } catch { /* bridge is optional */ }
      }
    }
  } else if (mode === '--pull-background') {
    if (isStartup(payload) && process.env.CC_CONFIG_STARTUP_SYNCED !== '1') notice = startBackgroundPull();
  } else if (mode === '--deps') {
    const error = await updateOwnDeps(process.argv[3]);
    if (error) process.stderr.write(`[sync-hook] ${error}\n`);
    return;
  } else if (mode === '--remind') {
    notice = runRemind();
  } else {
    process.stderr.write('[sync-hook] usage: sync-hook.js --pull|--pull-background|--remind\n');
    return;
  }

  // Silent when there is nothing to report.
  if (notice || syncResult?.pulled > 0) process.stdout.write(JSON.stringify({
    ...(notice ? { systemMessage: notice } : {}),
    ccConfigSync: syncResult,
  }));
}

// Only run when invoked, so the pure helpers above stay importable by tests.
// isMain realpaths both sides: this file is wired as `node ~/.claude/scripts/...`,
// and a plain path comparison would silently disable the hook.
if (isMain(import.meta.url)) {
  main().catch((err) => process.stderr.write(`[sync-hook] ${err.message}\n`));
}
