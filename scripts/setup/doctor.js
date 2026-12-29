#!/usr/bin/env node
// doctor.js — turn this repo's documented invariants into checks that fail loudly.
//
// Every incident in .claude/memory/ has the same shape: an intended state and an
// actual state diverged, and nothing noticed. A hook was wired but its entry guard
// silently no-opped. The payload drifted from its template and a generator produced
// an empty catalogue. A doc described hooks the config no longer wired. An invariant
// the design explicitly named ("no absolute path in a shared file") was asserted in
// prose and enforced nowhere.
//
// Fixing those instances is a backlog. This file is the part that stops the class
// from recurring: each check below corresponds to a real, already-observed failure.
//
// Read-only. Never mutates anything. Exits 1 when a check FAILs.
//
//   node ~/.claude/scripts/setup/doctor.js          full report
//   node ~/.claude/scripts/setup/doctor.js --hook   SessionStart: the last run's FAILs, silent when none; starts the next run detached
//   node ~/.claude/scripts/setup/doctor.js --hook-refresh   that detached run: writes ~/.claude/doctor-last.json
//   node ~/.claude/scripts/setup/doctor.js --json   machine-readable
//   node ~/.claude/scripts/setup/doctor.js --public-hygiene   pre-commit gate (the family hook row public-hygiene, pyproject.toml)

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync, spawn } from '../shared/child-process.mjs';
import { createHash } from 'crypto';
import { isMain } from '../shared/is-main.mjs';
import { inspectCodexHooks } from './codex-hooks.mjs';
import { inspectAgyConfig, agyInstalled, untrustedWorkspaces, agyPermissionsDrift } from './agy-config.mjs';
import { readMachineRepos } from '../shared/machine-repos.mjs';
import { readMarketDir } from '../shared/market-dir.mjs';
import { orphanPlugins, codexMarketListing } from '../hooks/prune-cache-hook.js';
import { inspectProtectedPluginCaches, inspectPluginCacheLock } from './update-codex-plugins.mjs';
import { withoutRetiredCodexRootKey, rootCodexModel, codexAgentThreads } from './codex-config-compose.mjs';
import { CODEX_LANE_WIDTH, CODEX_MAX_THREADS } from '../shared/codex-agents.mjs';
import { CODEX_DEFAULT_MODEL } from '../shared/codex-model.mjs';
import { readHostInputs } from '../shared/host-inputs.mjs';
import { checkCodexConfigFile } from './codex-config-file.mjs';
import { SYNC_PAYLOAD_FILES } from '../shared/sync-dir.mjs';
import { hooksDrift } from './settings-hooks.mjs';
import { readMachineName, MACHINE_PATH, MACHINE_FIX_CMD } from '../shared/machine.mjs';
import { readBridgeConfig, bridgeSourceRevision } from '../bridge/context.mjs';
import { RUNTIME_CHECKOUT_DIR, RUNTIME_FILE, BRIDGE_RUNTIME_DIR, SPOOL_NAMES } from '../bridge/runtime-paths.mjs';
import { countWaiting, keptBacklogs, queueBacklog, waitingSessions } from '../hooks/bridge-spool.mjs';
import { acquireOwnerLock, ownerLockLive } from '../shared/owner-lock.mjs';
import {
  sourceDir, claudeDir, codexDir, agyDir, getSyncDir,
  CLAUDE_LINKS, getCodexLinks, getAgyLinks, linkSourceRoot, isHardLinked, sameVolume, localSeats,
} from './setup.js';
import { accountFile } from '../shared/seats.mjs';
import { channelServerPath, channelServerState } from '../shared/channel-server.mjs';

const HOME = os.homedir();

// An entry guard that compares a raw argv[1] against the module URL is always false
// in production, because every hook here is launched through the ~/.claude/scripts
// link and Node realpaths the module but not argv[1]. This is the bug that silently
// disabled loop-guard-hook.js for two days and made SETUP_FIX_CMD a no-op.
export function looksLikeBrokenGuard(line) {
  if (/^\s*(\/\/|#|\*|\/\*)/.test(line)) return false;   // prose about the idiom, not the idiom
  if (/realpath/.test(line)) return false;               // the correct form
  if (!/process\.argv\[1\]/.test(line)) return false;
  if (!/===|!==/.test(line)) return false;
  return /import\.meta\.url|__dirname|fileURLToPath/.test(line);
}

/** Absolute machine paths that must not appear in a file shared across hosts. */
const ABSOLUTE_PATH_PATTERNS = [
  // A drive letter must be preceded by a boundary. Without that, `[A-Za-z]:[\/]`
  // matches the `v:/` in `env:/` and the `s:/` in `https://`, which is most of
  // what this check would otherwise report.
  { re: /(?:^|[\s"'(=:,])[A-Za-z]:[\\/]/, what: 'drive-letter path' },
  { re: /(?:^|[^\w])\/Users\/[A-Za-z0-9._-]+/, what: 'macOS home path' },
  { re: /(?:^|[^\w])\/home\/[A-Za-z0-9._-]+/, what: 'Linux home path' },
];

/** Which kinds of machine path this string holds, if any. */
function absolutePathKinds(value) {
  if (typeof value !== 'string') return [];
  return ABSOLUTE_PATH_PATTERNS.filter(({ re }) => re.test(value)).map((p) => p.what);
}

/** Every string in a parsed JSON tree, with the key path that reaches it. */
function walkStrings(node, keyPath = []) {
  if (typeof node === 'string') return [{ keyPath, value: node }];
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([k, v]) => walkStrings(v, [...keyPath, k]));
}

export function findAbsolutePaths(text) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (/^\s*(?:\/\/|#)/.test(line)) return;            // a comment is not a value
    const kinds = absolutePathKinds(line);
    if (kinds.length) hits.push({ line: i + 1, what: kinds.join(' + '), text: line.trim().slice(0, 120) });
  });
  return hits;
}

/** Top-level key sets of two JSON objects, in both directions. */
export function compareKeySets(actual, template) {
  const a = Object.keys(actual ?? {});
  const t = Object.keys(template ?? {});
  return {
    onlyInActual: a.filter((k) => !t.includes(k)),
    onlyInTemplate: t.filter((k) => !a.includes(k)),
  };
}

/** `node ~/.claude/scripts/hooks/x.js --pull` -> [{ event, command, script }] */
export function parseHookCommands(settings, home = HOME) {
  const out = [];
  for (const [event, groups] of Object.entries(settings?.hooks ?? {})) {
    for (const group of [].concat(groups ?? [])) {
      for (const hook of group?.hooks ?? []) {
        if (hook?.type !== 'command' || typeof hook.command !== 'string') continue;
        const token = hook.command.split(/\s+/).find((t) => t.startsWith('~') || path.isAbsolute(t));
        if (!token) continue;
        out.push({ event, command: hook.command, script: token.startsWith('~') ? path.join(home, token.slice(1)) : token });
      }
    }
  }
  return out;
}

const finding = (level, id, title, detail) => ({ level, id, title, detail });

// ── checks ──

// A wired hook whose script is missing, or whose body is behind a broken guard, is
// indistinguishable from a healthy one at runtime: it exits 0 and says nothing.
export function checkHooks(settings, home = HOME) {
  const out = [];
  for (const { event, script } of parseHookCommands(settings, home)) {
    const label = path.basename(script);
    if (!fs.existsSync(script)) {
      out.push(finding('FAIL', 'hook-missing', `${event}: ${label} does not exist`, script));
      continue;
    }
    let text;
    try { text = fs.readFileSync(script, 'utf8'); } catch { continue; }
    const bad = text.split(/\r?\n/).findIndex(looksLikeBrokenGuard);
    if (bad >= 0) {
      out.push(finding('FAIL', 'hook-dead-guard', `${event}: ${label} has an entry guard that never fires`,
        `line ${bad + 1} compares raw argv[1] against the module URL; launched through the ~/.claude/scripts link this is always false, so the hook silently does nothing`));
    }
  }
  return out;
}

// The invariant docs/sync-architecture.md §2 states and §10 admits is unenforced.
export function checkPayloadPaths(syncDir, files = SYNC_PAYLOAD_FILES) {
  const out = [];
  for (const name of files) {
    const p = path.join(syncDir, name);
    if (!fs.existsSync(p)) continue;
    let text;
    try { text = fs.readFileSync(p, 'utf8'); } catch { continue; }

    // JSON payloads are inspected value-by-value rather than line-by-line, so a compact
    // file cannot hide a violation behind a formatting accident.
    if (name.endsWith('.json')) {
      let parsed;
      try { parsed = JSON.parse(text); } catch { continue; }   // reported by checkPayloadShape
      for (const { keyPath, value } of walkStrings(parsed)) {
        const kinds = absolutePathKinds(value);
        if (!kinds.length) continue;
        out.push(finding('FAIL', 'payload-abs-path', `${name} ${keyPath.join('.')} has a ${kinds.join(' + ')}`,
          `${value} — this file syncs to every host, so no host's path may appear in it`));
      }
      continue;
    }

    for (const hit of findAbsolutePaths(text)) {
      out.push(finding('FAIL', 'payload-abs-path', `${name}:${hit.line} has a ${hit.what}`,
        `${hit.text} — this file syncs to every host, so no host's path may appear in it`));
    }
  }
  return out;
}

// The 2026-08-29 incident: the payload kept an old shape, nothing compared it to the
// template, and the generator produced an empty catalogue instead of an error.
export function checkPayloadShape(syncDir, repoRoot = sourceDir, files = SYNC_PAYLOAD_FILES) {
  const out = [];
  for (const name of files) {
    if (!name.endsWith('.json')) continue;
    const templatePath = path.join(repoRoot, name.replace(/\.json$/, '.template.json'));
    const livePath = path.join(syncDir, name);
    if (!fs.existsSync(templatePath) || !fs.existsSync(livePath)) continue;
    let live, template;
    try { live = JSON.parse(fs.readFileSync(livePath, 'utf8')); } catch (e) {
      out.push(finding('FAIL', 'payload-unparsable', `${name} is not valid JSON`, e.message));
      continue;
    }
    try { template = JSON.parse(fs.readFileSync(templatePath, 'utf8')); } catch { continue; }
    if (name === 'claude_settings.json') {
      // /model writes a user preference; choosing Default can remove it. Neither is
      // template drift. Provider model IDs remain authoritative in providers.*.models.
      if (Object.hasOwn(live, 'model') && (typeof live.model !== 'string' || !live.model.trim())) {
        out.push(finding('FAIL', 'payload-invalid-model', 'claude_settings.json has an invalid model preference',
          'model must be a non-empty model alias or ID when present'));
      }
      // The hooks are the template's machine wiring (settings-hooks.mjs): a payload that kept an
      // older wiring runs scripts the repo has since moved past.
      const drifted = hooksDrift(live, template);
      if (drifted.length) {
        out.push(finding('FAIL', 'payload-hooks-drift', `claude_settings.json hooks or deny rows differ from the template: ${drifted.join(', ')}`,
          'the template owns the hooks and the deny floor; apply them: node ~/.claude/scripts/setup/settings-hooks.mjs --apply'));
      }
    }
    // Only the template's shape is required: the payload is the user's own file and may
    // carry personal keys the public template never will.
    const { onlyInTemplate } = compareKeySets(live, template);
    if (onlyInTemplate.length) {
      out.push(finding('FAIL', 'payload-missing-key',
        `${name} is missing ${onlyInTemplate.length} key(s) its template declares`,
        `absent: ${onlyInTemplate.join(', ')} — code expecting the template's shape will not find them`));
    }
  }
  return out;
}

/**
 * Whether `dest` still IS `src`: a symlink resolving to it, or a hard link to the same file.
 * Across volumes a hard link is impossible, so an identical copy is the best there is and
 * counts. A plain file anywhere else is a private copy that has stopped seeing `src`.
 */
export function linkedTo(src, dest) {
  try {
    if (fs.lstatSync(dest).isSymbolicLink()) return fs.realpathSync(dest) === fs.realpathSync(src);
    if (isHardLinked(src, dest)) return true;
    return !sameVolume(src, path.dirname(dest)) && fs.readFileSync(src).equals(fs.readFileSync(dest));
  } catch { return false; }
}

// A link entry whose source or destination is gone is a silent absence: the file the
// hook or launcher expects simply is not there. A sync payload file that exists but is no
// longer linked is worse (2026-10-18): on Windows without symlink rights setup hard-links it,
// a cloud client that replaces the synced file breaks that link, and from then on this host
// reads and writes a private copy — every edit made here or synced in from another host is
// silently lost to the other side.
/**
 * A managed link whose own target is gone (2026-11-08: the OneDrive names of the payload
 * vanished; ~/.claude/settings.json still pointed at one, so every session ran with no
 * settings and no HUD). Named by its target, which is what has to come back.
 * -> finding | null (no entry, not a symlink, or the target resolves)
 */
export function brokenLink(label, dest) {
  try {
    if (!fs.lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink() || fs.existsSync(dest)) return null;
    const target = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
    return finding('FAIL', 'link-broken', `${label}: ${path.basename(dest)} -> ${target} (target gone)`,
      `${dest} points at ${target}, which does not exist — restore it (cloud recycle bin / version history), then run node ~/.claude/scripts/setup/setup.js --replace`);
  } catch { return null; }
}

export function checkLinks({ repoRoot = sourceDir, syncDir = getSyncDir(), home = HOME } = {}) {
  const hostClaude = home === HOME ? claudeDir : path.join(home, '.claude');
  const hostCodex = home === HOME ? codexDir : path.join(home, '.codex');
  const hostAgy = home === HOME ? agyDir : path.join(home, '.gemini', 'config');
  const out = [];
  const tables = [
    { label: 'claude', base: hostClaude, links: CLAUDE_LINKS },
    { label: 'codex', base: hostCodex, links: getCodexLinks(repoRoot) },
    // agy only where it is installed: setup never creates ~/.gemini.
    ...(agyInstalled(hostAgy) ? [{ label: 'agy', base: hostAgy, links: getAgyLinks(repoRoot) }] : []),
  ];
  for (const { label, base, links } of tables) {
    for (const link of links) {
      const src = path.join(linkSourceRoot(link, { repoRoot, syncDir }), link.src);
      const dest = path.join(base, link.dest);
      const broken = brokenLink(label, dest);
      if (broken) {
        out.push(broken);
      } else if (!fs.existsSync(src)) {
        if (link.optional) continue;
        out.push(finding('FAIL', 'link-src-missing', `${label}: ${link.dest} -> missing source`,
          `expected at ${src}`));
      } else if (!fs.existsSync(dest)) {
        out.push(finding('FAIL', 'link-dest-missing', `${label}: ${link.dest} is not linked`,
          `${dest} does not exist — run ${'node ~/.claude/scripts/setup/setup.js --replace'}`));
      } else if (link.base === 'sync' && link.type === 'file' && !linkedTo(src, dest)) {
        out.push(finding('FAIL', 'link-detached', `${label}: ${link.dest} is a private copy, no longer the sync dir's`,
          `edits here and from other hosts no longer meet — reconcile ${dest} with ${src}, then run node ~/.claude/scripts/setup/setup.js --replace`));
      }
    }
  }
  return out;
}

// Enabled-but-absent breaks a session; installed-but-never-enabled and orphans whose
// marketplace no longer exists are the accumulation that made this repo's plugin list
// unreadable.
export function checkPlugins(settings, home = HOME) {
  const out = [];
  const registryPath = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
  if (!fs.existsSync(registryPath)) return out;
  let registry;
  try { registry = JSON.parse(fs.readFileSync(registryPath, 'utf8')); } catch { return out; }

  const records = registry.plugins ?? registry;
  const installed = new Set(Object.keys(records).filter((k) => k.includes('@')));
  const enabled = settings?.enabledPlugins ?? {};
  const marketsDir = path.join(home, '.claude', 'plugins', 'marketplaces');

  for (const [id, on] of Object.entries(enabled)) {
    // `@builtin` plugins ship inside the CLI: never in the install registry, never missing.
    if (on && !installed.has(id) && !id.endsWith('@builtin')) {
      out.push(finding('FAIL', 'plugin-enabled-not-installed', `${id} is enabled but not installed`,
        'the session will not get it'));
    }
  }
  for (const id of installed) {
    if (id in enabled) continue;
    const installs = Array.isArray(records[id]) ? records[id] : [];
    // Project-scoped installs are intentionally activated by that project, not
    // by the user-wide enabledPlugins map. Reporting them as globally dormant
    // made a healthy watch/cc-latex setup look broken on every host.
    if (installs.length && installs.every((entry) => entry?.scope === 'project')) continue;
    const market = id.split('@')[1];
    const known = market === 'local' || fs.existsSync(path.join(marketsDir, market));
    out.push(finding(known ? 'WARN' : 'WARN', 'plugin-dormant',
      `${id} is installed but never enabled`,
      known ? 'either uninstall it or list it in enabledPlugins' : `its marketplace "${market}" does not exist — an orphan`));
  }
  return out;
}

// Codex does not expose a Claude-style installed_plugins.json. Its cache is the
// observable install inventory, so compare it with the configured marketplace clone.
// This catches retired plugins (a plugin removed from its marketplace)
// without treating disabled-but-still-available plugins as orphans.
export function checkCodexPluginCache(marketDir, home = HOME) {
  if (!marketDir) return [];
  const cache = path.join(home === HOME ? codexDir : path.join(home, '.codex'), 'plugins', 'cache');
  return orphanPlugins(cache, codexMarketListing(marketDir)).map((key) => {
    const [market, name] = key.split('/');
    return finding('WARN', 'codex-plugin-orphan-cache',
      `${name}@${market} remains in the Codex cache but is no longer in the marketplace`,
      `${path.join(cache, market, name)} — remove it with: node ~/.claude/scripts/hooks/prune-cache-hook.js --orphans --apply `
      + '(keeps any dir a running process holds; removes nothing while a Codex app-server runs)');
  });
}

// Code hygiene that made a file unreadable to tools: a NUL byte makes git call a file
// binary (unreviewable diffs) and ripgrep skip it entirely.
export function checkHygiene(root = sourceDir) {
  const out = [];
  const roots = ['scripts', 'system-prompt', 'skills', 'output-styles'].map((d) => path.join(root, d));
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      // Generated trees are not source: dependencies, git, and wrangler's per-deploy bundles.
      if (e.name === 'node_modules' || e.name === '.git' || e.name === '.wrangler') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.(mjs|js|cjs)$/.test(e.name)) continue;
      let buf;
      try { buf = fs.readFileSync(p); } catch { continue; }
      const rel = path.relative(root, p).replace(/\\/g, '/');
      if (buf.includes(0)) {
        out.push(finding('FAIL', 'hygiene-nul', `${rel} contains a NUL byte`,
          'git treats the file as binary (diffs unreviewable) and ripgrep skips it'));
      }
      const text = buf.toString('utf8');
      // Test files are excluded from both scans below: they are not entry points, and
      // they legitimately quote the very patterns being hunted (a fixture listing the
      // broken spellings, a fleet-shaped path in a fixture). This check's own test
      // file is the first thing a naive version reports.
      const isTest = /\.test\.mjs$/.test(e.name);
      if (isTest) continue;

      const bad = text.split(/\r?\n/).findIndex(looksLikeBrokenGuard);
      if (bad >= 0) {
        out.push(finding('FAIL', 'hygiene-guard', `${rel}:${bad + 1} uses the broken entry-guard idiom`,
          'use scripts/shared/is-main.mjs — a raw argv[1] comparison never fires through a link'));
      }
      // Same invariant as the payload, but for tracked code. WARN, not FAIL: a
      // hardcoded path in a script with a fallback is bounded, whereas one in the
      // payload breaks another host outright.
      for (const hit of findAbsolutePaths(text)) {
        out.push(finding('WARN', 'hygiene-abs-path', `${rel}:${hit.line} has a ${hit.what}`,
          `${hit.text} — prefers ~/... or a value resolved at runtime`));
      }
    }
  };
  for (const r of roots) walk(r);
  return out;
}

// ── public hygiene ──
// This repo is published. A tracked file must not name the owner's machines, accounts,
// hosts, chat ids or private projects. Two layers: generic shapes of personal data
// (below), plus a PRIVATE denylist at ~/.claude/private-markers (linked from the sync payload) —
// never tracked — because the concrete names are themselves the secret.
// A justified exception carries the inline marker `public-hygiene: allow (<reason>)`.

const PRIVATE_MARKERS_PATH = path.join(HOME, '.claude', 'private-markers');

// Path segments that are obviously placeholders, not someone's account.
// A segment starting with `<` (`<user>`) never matches the patterns at all.
const NEUTRAL_USER = /^(?:user\d*|username|u|x|me|you|someone|other|name|example|runner|test|\.\.\.|…)$/i;
// RFC 2606 / 6761 reserved names, plus GitHub's privacy address.
const NEUTRAL_MAIL_DOMAINS = /(?:^|\.)(?:example\.(?:com|org|net)|users\.noreply\.github\.com|example|invalid|test|localhost)$/i;
const PLACEHOLDER_CHAT = /^-100(?:1234567890|(\d)\1{9,})$/;
const homeUser = (m) => !NEUTRAL_USER.test(m[1]);

const PUBLIC_PATTERNS = [
  { what: 'Windows home path', re: /[A-Za-z]:[\\/]+Users[\\/]+([^\\/\s"'`<>*),;]+)/gi, bad: homeUser },
  { what: 'macOS home path', re: /(?<![\w.:])\/Users\/([^\\/\s"'`<>*),;]+)/g, bad: homeUser },
  { what: 'Linux home path', re: /(?<![\w.:])\/home\/([^\\/\s"'`<>*),;]+)/g, bad: homeUser },
  { what: 'email address', re: /\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g,
    bad: (m) => m[1] !== 'git' && !NEUTRAL_MAIL_DOMAINS.test(m[2]) },
  { what: 'Telegram chat id', re: /-100\d{9,}/g, bad: (m) => !PLACEHOLDER_CHAT.test(m[0]) },
  { what: 'org cloud folder', re: /OneDrive - [A-Za-z]/g, bad: () => true },
];

/** Parse private-markers text: one literal or /regex/flags per line, # comments. */
export function parseMarkers(text) {
  const out = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const rx = /^\/(.+)\/([a-z]*)$/.exec(line);
    try {
      out.push(rx
        ? new RegExp(rx[1], rx[2].includes('i') ? rx[2] : `${rx[2]}i`)
        : new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    } catch { /* an unparsable marker is skipped, not fatal */ }
  }
  return out;
}

/** Lines of `text` that carry personal data; `markers` are the private denylist. */
export function scanPublicHygiene(text, markers = []) {
  const hits = [];
  String(text).split(/\r?\n/).forEach((line, i) => {
    if (/public-hygiene: allow/.test(line)) return;
    const kinds = [];
    for (const p of PUBLIC_PATTERNS) {
      for (const m of line.matchAll(p.re)) if (p.bad(m)) { kinds.push(p.what); break; }
    }
    if (markers.some((re) => re.test(line))) kinds.push('private marker');
    if (kinds.length) hits.push({ line: i + 1, what: kinds.join(' + ') });
  });
  return hits;
}

const AGY_RULE_MAX_BYTES = 24000;

/** The rule files every session reads: AGENTS.md is the one agent entry (dev-lab retired .claude/rules). */
const RULE_FILES = ['AGENTS.md', 'GLOBAL-AGENTS.md'];

/**
 * Antigravity truncates any rule file exceeding 24,000 bytes, silently dropping standards at the
 * tail (incident 2026-11-19).
 */
export function checkRuleFileSize(root = sourceDir, maxBytes = AGY_RULE_MAX_BYTES) {
  const out = [];
  for (const rel of RULE_FILES) {
    const p = path.join(root, rel);
    let size;
    try { size = fs.statSync(p).size; } catch { continue; }
    if (size > maxBytes) {
      out.push(finding('FAIL', 'rule-file-size', `${rel} is ${size} bytes (exceeds Antigravity's ${maxBytes}-byte rule limit; tail is truncated)`,
        `move detailed subsystem prose to docs/*.md so ${rel} stays under ${maxBytes} bytes`));
    }
  }
  return out;
}

/**
 * A rule file is read by every session, so a function or constant it names must exist: one
 * renamed in the code but not in the rule misleads every agent that reads it (a rule page named
 * `KNOWN_ALIAS_NAMES` long after the code had renamed it). Only code-shaped names count —
 * `name()`, `ALL_CAPS_WITH_UNDERSCORE`, `camelCase` — matched as whole words in the tracked JS.
 * Words, file names and config keys are left alone.
 */
export function checkRuleSymbols(root = sourceDir, files = trackedFiles(root)) {
  const code = files.filter((f) => /\.(mjs|js|cjs)$/.test(f)).map((f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } }).join('\n');
  const known = new Set(code.match(/[A-Za-z_$][\w$]*/g) ?? []);
  const out = [];
  for (const f of files.filter((x) => RULE_FILES.includes(x))) {
    let text;
    try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    for (const [, id, call] of text.matchAll(/`([A-Za-z_][\w]*)(\(\))?`/g)) {
      const codeShaped = call || /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(id) || /^[a-z]+[A-Z]\w*$/.test(id);
      if (codeShaped && !known.has(id)) out.push(finding('FAIL', 'rules-symbols', `${f} names \`${id}\`, which no tracked script defines or uses`, 'rename it in the rule to what the code calls it now'));
    }
  }
  return out;
}

function trackedFiles(root) {
  try {
    return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\0').filter(Boolean);
  } catch { return []; }
}

export function checkPublicHygiene({ root = sourceDir, files = trackedFiles(root), markersFile = PRIVATE_MARKERS_PATH, requireMarkers = false } = {}) {
  let markers = [];
  const out = [];
  try { markers = parseMarkers(fs.readFileSync(markersFile, 'utf8')); } catch {
    // A plain clone has no denylist and that is fine. A fleet host (sync dir configured)
    // without one guards only the generic shapes and lets every private name through.
    if (requireMarkers) out.push(finding('WARN', 'private-markers-missing',
      '~/.claude/private-markers is missing; the public-hygiene guards cannot see private names',
      'put `private-markers` in the sync dir, then run node ~/.claude/scripts/setup/setup.js'));
  }
  for (const rel of files) {
    let buf;
    try { buf = fs.readFileSync(path.join(root, rel)); } catch { continue; }
    if (buf.subarray(0, 8000).includes(0)) continue;          // binary
    for (const hit of scanPublicHygiene(buf.toString('utf8'), markers)) {
      // The matched text is deliberately not echoed: the report may itself be shared.
      out.push(finding('FAIL', 'public-hygiene', `${rel}:${hit.line} has a ${hit.what}`,
        'replace with a placeholder (<machine>, <chat-id>, <project>, ~/...) or mark `public-hygiene: allow (<reason>)`'));
    }
  }
  return out;
}

// Provenance (docs/harness-architecture.md §8b) fails silent by design: with no
// machine.json the launchers inject nothing, so agent commits on this host look
// exactly like manual ones and nobody notices the fleet name was never set. WARN,
// not FAIL — a host without a name still works, it just loses attribution.
export function checkMachineName(file = MACHINE_PATH) {
  if (readMachineName(file)) return [];
  const why = fs.existsSync(file) ? 'is not valid ({"name": "[A-Za-z0-9-]+"})' : 'is missing';
  return [finding('WARN', 'machine-name', `~/.claude/machine.json ${why}; agent commits carry no machine/agent provenance`,
    `fix: ${MACHINE_FIX_CMD}`)];
}

// Codex provenance rides ~/.codex/config.toml [shell_environment_policy.set], composed by
// setup (Codex may run commands in a shared daemon no launcher env reaches). A host that
// was named after its last setup run silently tags nothing, so check the composed file
// actually carries this machine's name. No config file = no Codex here = nothing to check.
export function checkCodexShellEnv({ machine = readMachineName(), configPath = path.join(codexDir, 'config.toml') } = {}) {
  if (!machine) return [];
  let text;
  try { text = fs.readFileSync(configPath, 'utf8'); } catch { return []; }
  if (text.includes(`HARNESS_MACHINE = ${JSON.stringify(machine)}`)) return [];
  return [finding('FAIL', 'codex-provenance',
    `~/.codex/config.toml lacks shell_environment_policy.set HARNESS_MACHINE = "${machine}"; Codex commits carry no provenance`,
    'fix: node scripts/setup/setup.js')];
}

// A real native launch reported this obsolete root key as ignored; never certify stale wiring.
export function checkRetiredCodexRootKey({ configPath = path.join(codexDir, 'config.toml') } = {}) {
  let text;
  try { text = fs.readFileSync(configPath, 'utf8'); } catch { return []; }
  if (withoutRetiredCodexRootKey(text) === text) return [];
  return [finding('FAIL', 'codex-retired-root-key',
    'active Codex config contains retired root windows_wsl_setup_acknowledged; native Codex ignores it',
    'fix: node scripts/setup/setup.js (recompose this host config; shared payload remains unchanged)')];
}

// The host's Codex model is declared once: hosts-config [harness] codex_model, else the repo default
// (scripts/shared/codex-model.mjs). Read-only: a composed host file stating another model is stale (setup
// recomposes it); a synced payload stating one carries a dead second statement the composition overrides.
export function checkCodexModel({ configPath = path.join(codexDir, 'config.toml'), payloadPath = null, model = CODEX_DEFAULT_MODEL } = {}) {
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
  const out = [];
  const host = read(configPath);
  const hostModel = host === null ? model : rootCodexModel(host);
  if (hostModel !== model) out.push(finding('FAIL', 'codex-model',
    `${configPath} states model ${hostModel ?? '(none)'}; the declared model is ${model}`,
    'fix: node scripts/setup/setup.js (recomposes the host config from the host declaration / scripts/shared/codex-model.mjs)'));
  const payload = payloadPath && read(payloadPath);
  const pinned = payload ? rootCodexModel(payload) : null;
  if (pinned) out.push(finding('WARN', 'codex-model',
    `${payloadPath} states model ${pinned}; composition overrides it with ${model}`,
    'the line is dead: delete it from the synced payload; a host model is declared in hosts-config [harness] codex_model'));
  return out;
}

// The live ~/.codex/config.toml is a render (codex-config-file.mjs): any line outside its machine-local
// sections that differs from the render is drift -- a hand edit, or a render setup has not run since.
export function checkCodexConfigDrift({ check = () => checkCodexConfigFile({ syncDir: getSyncDir(), codexDir,
  envSettingsPath: path.join(HOME, '.claude', 'claude_env_settings.json') }) } = {}) {
  let r;
  try { r = check(); } catch (err) { return [finding('WARN', 'codex-config-drift', `could not render ~/.codex/config.toml: ${err.message}`, 'fix: node scripts/setup/setup.js --check')]; }
  const out = (r.refusals ?? []).map(why => finding('FAIL', 'codex-config-policy', why, 'fix: the named hosts-config row, then node scripts/setup/setup.js'));
  if (r.hostWhy) out.push(finding('WARN', 'codex-host-inputs', r.hostWhy, 'until declared, the render uses the repo defaults'));
  if (r.status === 'drift') out.push(finding('FAIL', 'codex-config-drift',
    `${r.target} differs from its render in ${r.diff.length} line(s): ${r.diff.slice(0, 4).join(' | ')}`,
    'fix: node scripts/setup/setup.js (re-renders it); see the full diff with node scripts/setup/setup.js --check'));
  return out;
}

// The seat's agent width is declared once (scripts/shared/codex-agents.mjs). Read-only: a
// composed host file stating another cap, or none (Codex's own default), is stale.
export function checkCodexAgentWidth({ configPath = path.join(codexDir, 'config.toml') } = {}) {
  let text;
  try { text = fs.readFileSync(configPath, 'utf8'); } catch { return []; }
  const threads = codexAgentThreads(text);
  if (threads === CODEX_MAX_THREADS) return [];
  return [finding('FAIL', 'codex-agent-width',
    `${configPath} caps agents at ${threads ?? 'the Codex default'}; the declared width is ${CODEX_LANE_WIDTH} lanes (${CODEX_MAX_THREADS} threads)`,
    'fix: node scripts/setup/setup.js (recomposes [agents] from scripts/shared/codex-agents.mjs); a running Codex reads it on restart')];
}

// The fleet's bridge config is shared, but each host needs its OWN bot (one getUpdates
// consumer per token). A host that never got one is silently absent from Telegram.
export function checkBridgeHost({ sharedPath = path.join(HOME, '.claude', 'claude_env_settings.json'),
  localPath = path.join(HOME, '.claude', 'claude_env_settings.local.json') } = {}) {
  const b = readBridgeConfig({ sharedPath, localPath });
  const fleetBridged = b.fallbackChatId || Object.keys(b.projects).length;
  if (b.botToken) return b.codexSources.includes('vscode') ? [] : [finding('WARN', 'bridge-codex-sources',
    'bridge.codexSources excludes vscode; shared-daemon Codex TUI sessions can be silently filtered out',
    'include both cli and vscode unless this source exclusion is intentional (docs/bridge.md)')];
  if (!fleetBridged) return [];
  return [finding('WARN', 'bridge-host', 'the fleet runs a session bridge but this host has no bot token; its sessions are not in Telegram',
    'create a bot for this machine and set bridge.botToken in ~/.claude/claude_env_settings.local.json, then run setup (docs/bridge.md § Setup)')];
}

// Dashboard membership: this host pushes with its local token, the Worker knows only the
// shared hash. A token whose hash is not this host's shared entry is refused (401) forever,
// and a token with no shared block at all means the payload lost it (it happened once).
export function checkDashboardHost({ sharedPath = path.join(HOME, '.claude', 'claude_env_settings.json'),
  localPath = path.join(HOME, '.claude', 'claude_env_settings.local.json'), machine = readMachineName() } = {}) {
  const read = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; } };
  const shared = read(sharedPath).bridge?.dashboard;
  const token = read(localPath).bridge?.dashboard?.hostToken;
  const fix = 'fix: npm run dashboard -- host-token (registers this host and redeploys; docs/dashboard.md § Setup)';
  if (!shared) return token ? [finding('FAIL', 'dashboard-host', 'this host has a dashboard hostToken but the shared bridge.dashboard is missing', 'restore bridge.dashboard in the shared claude_env_settings.json')] : [];
  const want = shared.hosts?.[machine];
  if (!token) return want ? [finding('WARN', 'dashboard-host', `${machine} is a dashboard host but has no local hostToken; it does not push`, fix)] : [];
  if (!want) return [finding('FAIL', 'dashboard-host', `${machine} has a hostToken but is not in the shared hosts`, fix)];
  if (createHash('sha256').update(token).digest('hex') !== want) return [finding('FAIL', 'dashboard-host', `${machine}'s hostToken does not match its shared hosts entry; every push is refused`, fix)];
  return [];
}

/** Compare only a live daemon's startup fingerprint; never restart or rewrite it. */
export function checkBridgeRevision({ runtimeFile = RUNTIME_FILE, repoRoot = sourceDir,
  isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } },
  revision = bridgeSourceRevision } = {}) {
  let runtime;
  try { runtime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8')); } catch { return []; }
  if (!Number.isInteger(runtime.pid) || runtime.pid <= 0 || !isAlive(runtime.pid)) return [];
  const fix = 'the daemon replaces itself within a minute of a change (docs/bridge.md); this check never restarts it';
  if (!runtime.sourceRevision) return [finding('WARN', 'bridge-revision', 'live bridge source revision is unknown (started before revision reporting)', fix)];
  try {
    const detached = path.join(path.dirname(runtimeFile), path.basename(RUNTIME_CHECKOUT_DIR));
    // For an untagged receipt prefer the detached service, then control. Never follow a path from the receipt.
    const { sourceKind = fs.existsSync(detached) ? 'runtime' : 'control' } = runtime;
    if (sourceKind !== 'runtime' && sourceKind !== 'control') return [finding('WARN', 'bridge-revision',
      'unknown bridge startup source kind', 'check the bridge installation before any approved restart')];
    if (runtime.sourceRevision === revision(sourceKind === 'runtime' ? detached : repoRoot)) return [];
    return [finding('WARN', 'bridge-revision', 'live bridge source differs from current installed source; disk edits are not active', fix)];
  } catch {
    return [finding('WARN', 'bridge-revision', 'cannot compare live bridge source with installed source', 'check bridge source readability before any approved restart')];
  }
}

// No prompt or answer is lost on its way to Telegram (user rulings): the spool (hooks/bridge-spool.mjs)
// releases one only once the daemon routed and acked it, and HOLDS one the daemon refused, one
// whose claude process exited before any channel took it, and a torn line. What did not reach the
// human is surfaced here, or its silence goes unnoticed: a held entry, and a live session whose
// channel never registered, are FAILs (SessionStart reports those); a backlog the daemon has not
// taken for a while, and a kept file of calls nobody queued, are WARNs.
const SPOOL_STALL_MS = 15 * 60000;
const QUEUE_DOOR = 'Count only with `node ~/.claude/scripts/hooks/bridge-hook.js --queue-backlog "<file>" --dry-run`. '
  + 'Replay only with approval and every original session reconnected; a PID can be reused (docs/bridge.md § The spool).';

/** Held, long-waiting and set-aside mirror calls in the bridge spool of `dir`. */
export function checkBridgeSpool({ dir = BRIDGE_RUNTIME_DIR, now = Date.now() } = {}) {
  const out = [];
  const calls = (n) => `${n} mirror call${n === 1 ? '' : 's'}`;
  const count = (file) => { try { return queueBacklog(file, { dryRun: true }); } catch { return { queued: 0, activity: 0, damaged: 0 }; } };
  const heldFile = path.join(dir, SPOOL_NAMES.held);
  const held = fs.statSync(heldFile, { throwIfNoEntry: false })?.size ? count(heldFile) : null;
  if (held) {
    const n = held.queued + held.activity + held.damaged;
    out.push(finding('FAIL', 'bridge-spool-held', `${calls(n)} the bridge could not deliver ${n === 1 ? 'is' : 'are'} kept in ${heldFile}; never reached Telegram`,
      `The daemon refused them, or their session ended before any channel took them. ${QUEUE_DOOR}`));
  }
  const waiting = waitingSessions({ root: dir }).filter((w) => now - w.since > SPOOL_STALL_MS);
  for (const [unrouted, level, id, what, fix] of [
    [true, 'FAIL', 'bridge-session-silent', 'live session(s) with no bridge channel: nothing they say reaches Telegram',
      'reconnect the session-bridge server in each (`/mcp`), or resume it with `ccc --resume <id>`; what waits is then delivered in order (docs/bridge.md § The spool)'],
    [false, 'WARN', 'bridge-spool-pending', 'session(s) wait for the bridge',
      'any hook starts the detached sender, which delivers them in order once the daemon answers; check that the bridge daemon is running (docs/bridge.md § The spool)'],
  ]) {
    const of = waiting.filter((w) => (w.waits === 'unrouted') === unrouted);
    if (!of.length) continue;
    out.push(finding(level, id, `${of.length} ${what}; ` + of.map((w) =>
      `${w.sessionId ?? 'unnamed'} (process ${w.pid ?? 'unknown'}): ${calls(countWaiting(w.dir))}, the oldest ${Math.round((now - w.since) / 60000)} min`).join('; '), fix));
  }
  for (const file of keptBacklogs({ root: dir })) {
    const { queued } = count(file);
    if (queued) out.push(finding('WARN', 'bridge-spool-backlog', `${file} holds ${calls(queued)} never sent to Telegram (activity not counted)`,
      QUEUE_DOOR));
  }
  return out;
}

// ── runner ──

// A config dir that lost its session-bridge registration (the CLI recreated .claude.json)
// starts sessions that are silently absent from Telegram and the dashboard.
export function checkChannelServer({ bridged = Boolean(readBridgeConfig().botToken), dirs = [{ alias: null, dir: claudeDir }, ...localSeats()],
  server = channelServerPath(RUNTIME_CHECKOUT_DIR), home = HOME } = {}) {
  if (!bridged) return [];
  const out = [];
  for (const { alias, dir } of dirs) {
    const state = channelServerState(accountFile(dir, home), server);
    if (state === 'ok' || state === 'no-config') continue;
    const what = { stale: 'registered at another path', dangling: 'registered at a file that does not exist', missing: 'not registered' }[state];
    out.push(finding('FAIL', 'channel-server', `${alias ? `seat ${alias}` : 'base'}: session-bridge MCP server is ${what}; ccc sessions there are not bridged`,
      'the next ccc launch places the runtime worktree and re-registers it, or run node ~/.claude/scripts/setup/setup.js; a session already running keeps no channel until restarted'));
  }
  return out;
}

// The three scans that read every source file cost most of the run, and their input — the
// working tree — rarely changes between sessions. The SessionStart hook keys their findings
// on the tree's fingerprint and rescans only when it moved; `npm run doctor` always scans.
const DOCTOR_FILE = fileURLToPath(import.meta.url);
const CONTENT_CACHE_FILE = path.join(HOME, '.claude', 'doctor-cache.json');

// ── The SessionStart hook ──
// Every hook < 5 s for the whole event (user ruling D24, 2026-11-17), and the checks take ~10 s
// cold (~1.5 s with the content cache warm). So the hook (--hook) never runs them: it reports the
// FAILs the last run left (doctor-last.json) and starts the next run DETACHED (--hook-refresh, one
// at a time by its lease), which the next SessionStart reports. A finding shows one session late.
const LAST_FILE = path.join(HOME, '.claude', 'doctor-last.json');
const REFRESH_LEASE = path.join(HOME, '.claude', 'doctor-refresh.lock');
const REFRESH_LEASE_MS = 10 * 60000;

/** The hook's notice for the titles of failing findings, or null when none fail. */
function failNotice(failed) {
  if (!failed.length) return null;
  return `[doctor] ${failed.length} failing invariant(s) — ${failed.slice(0, 2).join('; ')}${failed.length > 2 ? ` (+${failed.length - 2} more)` : ''} — run: npm run doctor`;
}

const startRefresh = () => spawn(process.execPath, [DOCTOR_FILE, '--hook-refresh'], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();

/** The hook: the last run's notice (null when it found no FAIL, or none ran yet), the next run started unless one runs. */
export function hookReport({ lastFile = LAST_FILE, lease = REFRESH_LEASE, start = startRefresh, now = Date.now() } = {}) {
  let failed = [];
  try { const last = JSON.parse(fs.readFileSync(lastFile, 'utf8')); if (Array.isArray(last?.failed)) failed = last.failed.map(String); } catch { /* none yet, or torn */ }
  if (!ownerLockLive(lease, { maxAgeMs: REFRESH_LEASE_MS, now })) try { start(); } catch { /* the next SessionStart tries again */ }
  return failNotice(failed);
}

/**
 * The detached run: every check, its FAILs written for the next hook. One at a time by `lease`,
 * which names its owner: a refresh killed with its tree leaves a lock that is taken over at once.
 */
export function refreshHookReport({ lastFile = LAST_FILE, lease = REFRESH_LEASE, run = () => runChecks({ contentCache: CONTENT_CACHE_FILE }), now = Date.now } = {}) {
  const release = acquireOwnerLock(lease, { maxAgeMs: REFRESH_LEASE_MS, now: now() });
  if (!release) return;
  try {
    const failed = run().filter((f) => f.level === 'FAIL').map((f) => f.title);
    const tmp = `${lastFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ at: now(), failed }));
    fs.renameSync(tmp, lastFile);
  } finally {
    release();
  }
}

/**
 * What the content scans read, as one string: HEAD, every changed or untracked path with
 * its size and mtime (a dirty file edited again keeps its status line), this checker's
 * own source and the private denylist. Null when `root` is not a git work tree.
 */
export function treeFingerprint(root, { extra = [] } = {}) {
  let out;
  try {
    out = execFileSync('git', ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return null; }
  const stat = (p) => { try { const s = fs.statSync(p); return `${s.size}:${s.mtimeMs}`; } catch { return '-'; } };
  const tokens = out.split('\0');
  const paths = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const skip = { 1: 8, 2: 9, u: 10, '?': 1 }[t[0]];
    if (skip === undefined || t[1] !== ' ') continue;
    paths.push(t.split(' ').slice(skip).join(' '));
    if (t[0] === '2') i++;                                   // a rename's origin path follows
  }
  const h = createHash('sha256').update(out);
  for (const p of [...paths.map((r) => path.join(root, r)), ...extra]) h.update(`|${p}|${stat(p)}`);
  return h.digest('hex');
}

/** `run()`'s findings, reused from `cacheFile` while `fingerprint` matches; null never caches. */
export function cachedContentChecks({ cacheFile = CONTENT_CACHE_FILE, fingerprint, run }) {
  if (fingerprint) {
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (c?.key === fingerprint && Array.isArray(c.findings)) return c.findings;
    } catch { /* none yet */ }
  }
  const findings = run();
  if (fingerprint) try { fs.writeFileSync(cacheFile, JSON.stringify({ key: fingerprint, findings })); } catch { /* best effort */ }
  return findings;
}

// `market` is this machine's declared cc-market checkout (shared/market-dir.mjs); a test home has none.
export function runChecks({ syncDir = getSyncDir(), repoRoot = sourceDir, home = HOME, contentCache = null,
  market = home === HOME ? readMarketDir() : { dir: null, why: null } } = {}) {
  let inputs;
  const hostInputs = () => (inputs ??= readHostInputs());
  const settingsPath = path.join(syncDir, 'claude_settings.json');
  let settings = null;
  try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch { /* reported by checkPayloadShape */ }
  const markersFile = path.join(home, '.claude', 'private-markers');
  const bridgeDir = path.join(home, '.claude', 'bridge');
  const contentChecks = () => {
    const files = trackedFiles(repoRoot);
    return [
      ...checkRuleFileSize(repoRoot),
      ...checkRuleSymbols(repoRoot, files),
      ...checkPublicHygiene({ root: repoRoot, files, markersFile, requireMarkers: path.resolve(syncDir) !== path.resolve(repoRoot) }),
    ];
  };
  const content = contentCache
    ? cachedContentChecks({ cacheFile: contentCache, run: contentChecks,
      fingerprint: treeFingerprint(repoRoot, { extra: [DOCTOR_FILE, markersFile] }) })
    : contentChecks();

  return [
    ...checkHooks(settings, home),
    ...checkPayloadPaths(syncDir),
    ...checkPayloadShape(syncDir, repoRoot),
    ...checkLinks({ repoRoot, syncDir, home }),
    ...checkPlugins(settings, home),
    ...(market.why ? [finding('FAIL', 'cc-market-location', 'the cc-market checkout is not declared', market.why)] : []),
    ...checkCodexPluginCache(market.dir, home),
    ...checkHygiene(repoRoot),
    ...checkNativeCodexHooks({ codexHome: home === HOME ? codexDir : path.join(home, '.codex'), scriptsDir: path.join(home, '.claude', 'scripts') }),
    ...checkProtectedCodexCaches({ codexHome: home === HOME ? codexDir : path.join(home, '.codex') }),
    ...checkPluginCacheLock({ codexHome: home === HOME ? codexDir : path.join(home, '.codex') }),
    ...checkAgyConfig({ agyHome: path.join(home, '.gemini', 'config'), scriptsDir: path.join(home, '.claude', 'scripts'), marketDir: market.dir,
      repos: home === HOME ? readMachineRepos().repos : null }),
    ...content,
    ...checkMachineName(path.join(home, '.claude', 'machine.json')),
    ...checkBridgeRevision({ runtimeFile: path.join(bridgeDir, path.basename(RUNTIME_FILE)), repoRoot }),
    ...checkBridgeSpool({ dir: bridgeDir }),
    ...checkBridgeHost({ sharedPath: path.join(home, '.claude', 'claude_env_settings.json'),
      localPath: path.join(home, '.claude', 'claude_env_settings.local.json') }),
    ...checkDashboardHost({ sharedPath: path.join(home, '.claude', 'claude_env_settings.json'),
      localPath: path.join(home, '.claude', 'claude_env_settings.local.json'), machine: readMachineName(path.join(home, '.claude', 'machine.json')) }),
    ...checkChannelServer({ home }),
    ...checkCodexShellEnv({ machine: readMachineName(path.join(home, '.claude', 'machine.json')),
      configPath: path.join(home === HOME ? codexDir : path.join(home, '.codex'), 'config.toml') }),
    ...checkRetiredCodexRootKey({ configPath: path.join(home === HOME ? codexDir : path.join(home, '.codex'), 'config.toml') }),
    ...checkCodexModel({ configPath: path.join(home === HOME ? codexDir : path.join(home, '.codex'), 'config.toml'),
      payloadPath: syncDir ? path.join(syncDir, 'codex_config.toml') : null,
      model: (home === HOME ? hostInputs().model : null) ?? CODEX_DEFAULT_MODEL }),
    ...(home === HOME && syncDir ? checkCodexConfigDrift({ check: () => checkCodexConfigFile({ syncDir, codexDir,
      envSettingsPath: path.join(home, '.claude', 'claude_env_settings.json'), hostInputs: hostInputs() }) }) : []),
    ...checkCodexAgentWidth({ configPath: path.join(home === HOME ? codexDir : path.join(home, '.codex'), 'config.toml') }),
  ];
}

// agy's hooks.json / plugins.json are merged, not linked, so the link table cannot see a lost
// managed part; like Codex, an installed hook that never ran is a silent gap.
export function checkAgyConfig({ agyHome = agyDir, scriptsDir = path.join(claudeDir, 'scripts'), marketDir = null, repos = null,
  settingsFile = path.join(path.dirname(agyHome), 'antigravity-cli', 'settings.json'),
  claudeSettingsFile = path.join(path.dirname(scriptsDir), 'settings.json') } = {}) {
  if (!agyInstalled(agyHome)) return [];
  const state = inspectAgyConfig({ agyDir: agyHome, scriptsDir, marketDir });
  const fix = 'run setup (it merges the managed parts and preserves user entries)';
  const out = [];
  if (!state.installed) out.push(finding('FAIL', 'agy-native-hooks', 'agy hooks.json lacks the current cc-config hook', fix));
  if (!state.mcpClean) out.push(finding('FAIL', 'agy-mcp', 'agy mcp_config.json still carries the legacy session-bridge server', fix));
  if (!state.plugins) out.push(finding('FAIL', 'agy-plugins', 'agy plugins.json lacks the current cc-market entry', fix));
  const untrusted = repos ? untrustedWorkspaces({ settingsFile, repos }) : [];
  if (untrusted.length) out.push(finding('FAIL', 'agy-trust', `agy trustedWorkspaces lacks declared checkouts: ${untrusted.join(', ')}`, fix));
  const permDrift = agyPermissionsDrift({ settingsFile, claudeSettingsFile });
  if (permDrift.length) out.push(finding('FAIL', 'agy-permissions', `agy settings.json permissions lacks projected Claude shell rules (${permDrift.join(', ')})`, fix));
  if (state.installed && !state.executed) out.push(finding('WARN', 'agy-native-hooks', 'agy hooks are installed but their execution has not been observed',
    `not observed: ${Object.entries(state.events).filter(([, v]) => !v.executed).map(([name]) => name).join(', ')}; start an agy session`));
  return out;
}

function checkNativeCodexHooks({ codexHome = codexDir, scriptsDir = path.join(claudeDir, 'scripts') } = {}) {
  const state = inspectCodexHooks({ codexDir: codexHome, scriptsDir });
  if (!state.installed) return [finding('FAIL', 'codex-native-hooks', 'Codex native machine hooks are missing or drifted',
    'run setup, preserve user hooks, then review the new definitions with /hooks; trust is never bypassed')];
  if (!state.executed) return [finding('WARN', 'codex-native-hooks', 'Codex hooks are installed but execution of these definitions has not been observed',
    `not observed: ${Object.entries(state.events ?? {}).filter(([, v]) => !v.executed).map(([name]) => name).join(', ')}; review/trust with /hooks; one event never certifies another event's execution`)];
  return [];
}

export function checkProtectedCodexCaches({ codexHome = codexDir } = {}) {
  try {
    const state = inspectProtectedPluginCaches(codexHome);
    if (state.missing.length) return [finding('FAIL', 'codex-protected-cache',
      `${state.missing.length} snapshot-protected plugin cache path(s) disappeared after a native update`,
      'run node scripts/setup/update-codex-plugins.mjs --repair; preserve surviving files and do not restart a parallel session')];
    if (state.conflicts?.length) return [finding('WARN', 'codex-protected-cache',
      'existing plugin cache bytes differ from the update snapshot; they were not overwritten',
      'review the preserved backup and current files; a difference is not proof of corruption')];
    return [];
  } catch {
    return [finding('WARN', 'codex-protected-cache', 'protected plugin backup metadata is unreadable or escapes its owned home',
      'review the machine-local backup pointer; no files were restored, deleted or overwritten by doctor')];
  }
}

// A timed-out native hook left an unidentified lock that silently prevented cache recovery.
export function checkPluginCacheLock({ codexHome = codexDir, isAlive, now } = {}) {
  let state;
  try { state = inspectPluginCacheLock({ codexHome, isAlive, now }); }
  catch { state = { status: 'unknown' }; }
  if (state.status === 'absent' || state.status === 'active') return [];
  return [finding('WARN', 'codex-plugin-cache-lock',
    state.status === 'inactive' ? `plugin cache lock owner PID ${state.pid} is no longer alive; recovery is blocked` :
      'plugin cache lock ownership is unknown or invalid; recovery may be blocked',
    'inspect OS handles and confirm no updater or repair owns it before maintenance; doctor never deletes, rewrites or steals locks')];
}

const MARK = { FAIL: 'FAIL ', WARN: 'WARN ', OK: 'OK   ' };

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--hook-refresh')) { refreshHookReport(); return; }
  if (args.includes('--hook')) {
    // FAILs only, and silent when there are none. WARNs are informational — the
    // dormant-plugin inventory is always non-empty — and a notice that shows up
    // every session regardless teaches the reader to ignore all of them.
    const notice = hookReport();
    if (notice) process.stdout.write(JSON.stringify({ systemMessage: notice }));
    return;
  }
  // --public-hygiene: the pre-commit gate ([tool.dev_lab.hooks] row public-hygiene) — that check alone.
  const findings = args.includes('--public-hygiene') ? checkPublicHygiene() : runChecks();
  const failed = findings.filter((f) => f.level === 'FAIL');
  const warned = findings.filter((f) => f.level === 'WARN');

  if (args.includes('--json')) {
    process.stdout.write(JSON.stringify({ findings, failed: failed.length, warned: warned.length }, null, 2));
    process.exitCode = failed.length ? 1 : 0;
    return;
  }

  for (const f of findings) {
    console.log(`${MARK[f.level]} [${f.id}] ${f.title}`);
    if (f.detail) console.log(`      ${f.detail}`);
  }
  if (!findings.length) console.log('OK    all invariants hold');
  else console.log(`\n${failed.length} failing, ${warned.length} warning — see above`);
  process.exitCode = failed.length ? 1 : 0;
}

if (isMain(import.meta.url)) main();
