#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import os from 'os';
import { parseArgs } from 'node:util';
import { execFileSync, spawnSync } from '../shared/child-process.mjs';
import { fileURLToPath } from 'url';
import { checkMacNotify } from './check-mac-notify.js';
import { installCliWrappers } from './install-cli-wrappers.js';
import { regenerateCodexArtifacts } from './inject-codex-providers.mjs';
import { refreshProviderCache } from './provider-setup.mjs';
import { buildOwnEnv, buildDoorEnv } from './own-env.mjs';
import { composeCodexConfigFile, checkCodexConfigFile } from './codex-config-file.mjs';
import { installCodexHooks, inspectCodexHooks } from './codex-hooks.mjs';
import { readHostInputs } from '../shared/host-inputs.mjs';
import { installAgyConfig, installAgyStatusLine, installAgyPermissions, installAgyTrustedWorkspaces, agyInstalled } from './agy-config.mjs';
import { applyHooksStep } from './settings-hooks.mjs';
import { isMain } from '../shared/is-main.mjs';
import { isSecretName, REDACTED } from '../shared/secret-name.mjs';
import { readMarketDir } from '../shared/market-dir.mjs';
import { readMachineRepos } from '../shared/machine-repos.mjs';
import { resolveCodexHome } from '../shared/codex-home.mjs';
import { readBridgeConfig } from '../bridge/context.mjs';
import { planService, runAction, SERVICE_NAME } from '../bridge/install-service.mjs';
import { installBridge } from '../bridge/runtime-checkout.mjs';
import { runUpdate } from '../bridge/live-update.mjs';
import { readProcessTable } from '../shared/process-tree.mjs';
import { RUNTIME_CHECKOUT_DIR } from '../bridge/runtime-paths.mjs';
import { isValidMachineName, readMachineName, writeMachineName, MACHINE_FIX_CMD } from '../shared/machine.mjs';
import { accountFile, baseSeat, readSeats, seatDir, seatsFor } from '../shared/seats.mjs';
import { applyGlobalDefaults } from '../shared/claude-defaults.mjs';
import { channelServerPath, channelServerState, ensureChannelServer } from '../shared/channel-server.mjs';
import {
  resolveSyncDir,
  syncDirSource,
  writeSyncDirPointer,
  SYNC_PAYLOAD_FILES,
} from '../shared/sync-dir.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const sourceDir = path.resolve(__dirname, '../..');
export const claudeDir = path.join(os.homedir(), '.claude');
export const codexDir = resolveCodexHome();
// Antigravity CLI's global customization root (rules GEMINI.md, skills/, hooks.json, ...).
export const agyDir = path.join(os.homedir(), '.gemini', 'config');

// Directory holding the cloud-synced config payload. Defaults to the repo itself, so a
// single-machine install needs no configuration and behaves exactly as it did before
// syncDir existed. See scripts/shared/sync-dir.mjs and docs/sync-architecture.md.
export function getSyncDir() {
  return resolveSyncDir({ repoRoot: sourceDir });
}

export { composeCodexConfigFile } from './codex-config-file.mjs';

// `base: 'sync'` marks an entry whose source lives in the sync payload directory rather
// than the repo (see getSyncDir); `base: 'claude'` one in ~/.claude. Unmarked entries
// resolve against sourceDir. `seat: true` marks what Claude Code itself reads from its
// config dir, so every seat dir links it too (SEAT_LINKS).
export const CLAUDE_LINKS = [
  { src: 'GLOBAL-AGENTS.md', dest: 'CLAUDE.md', type: 'file', seat: true },
  { src: 'claude_settings.json', dest: 'settings.json', type: 'file', base: 'sync', seat: true },
  // claude-hud >= 0.8.0 refuses to load a symlinked config.json (its readConfigFile
  // lstat-checks and ignores non-regular files), so this one must be a HARD link.
  // The source is gitignored and per-machine; ensureClaudeHudConfig() materializes it
  // from config.template.json before this pass, and check-links does the same at
  // SessionStart. Tracking it made `git checkout` the writer that broke the link.
  { src: path.join('claude_plugins', 'claude-hud', 'config.json'), dest: path.join('plugins', 'claude-hud', 'config.json'), type: 'file', hardlink: true },
  { src: 'skills', dest: 'skills', type: 'dir', seat: true },
  { src: 'output-styles', dest: 'output-styles', type: 'dir', seat: true },
  { src: 'scripts', dest: 'scripts', type: 'dir' },
  { src: 'claude_env_settings.json', dest: 'claude_env_settings.json', type: 'file', base: 'sync' },
  { src: 'keybindings.json', dest: 'keybindings.json', type: 'file', seat: true },
  // Platform prompts: the shared configs reference `~/.claude/system-prompt/...` and
  // `~/.codex/system-prompt/...` (see fabric.systemPromptFile / codex model_instructions_file),
  // so every machine resolves them through THIS link wherever its cloud folder lives.
  { src: 'system-prompt', dest: 'system-prompt', type: 'dir' },
  // The owner's private denylist for the public-hygiene guards (doctor, cc-market,
  // lab-commons all read ~/.claude/private-markers). It rides the sync payload so every
  // fleet host guards against the same names, and never git — a committed list of private
  // names would be the leak itself. Optional: a plain clone has none and never seeds one.
  { src: 'private-markers', dest: 'private-markers', type: 'file', base: 'sync', optional: true },
  // The owner's trust list: repo origins (globs) whose .claude/automode.json the Claude
  // launcher passes with --settings (scripts/runtime/repo-automode.mjs). Personal, so it
  // rides the payload, never git; absent = no repo is trusted.
  { src: 'trusted-origins', dest: 'trusted-origins', type: 'file', base: 'sync', optional: true },
];

// A seat dir (~/.claude-<alias>, scripts/shared/seats.mjs) owns only its login and state:
// shared config links in as for ~/.claude, and plugin installs are the base dir's own.
export const SEAT_LINKS = [...CLAUDE_LINKS.filter((l) => l.seat), { src: 'plugins', dest: 'plugins', type: 'dir', base: 'claude' }];

/**
 * This machine's seat dirs, from the top-level `seats` of the shared settings. The seat the
 * base dir's login already holds needs none: it runs in ~/.claude.
 */
export function localSeats(machine = readMachineName()) {
  const seats = readSeats(path.join(claudeDir, 'claude_env_settings.json'));
  const inBase = baseSeat(seats, machine);
  return seatsFor(seats, machine).filter((s) => s.alias && s.alias !== inBase)
    .map((s) => ({ alias: s.alias, dir: seatDir(s.alias) }));
}

// NOTE: `~/.codex/config.toml` is deliberately NOT in this table. Codex writes to that
// file itself ([projects.*] trust blocks, [hooks.state.*], [notice]), so it cannot be a
// symlink into a shared payload without recreating the two-writers problem. setup composes
// it per host instead — see composeCodexConfigFile() and codex-config-compose.mjs.
export const CODEX_LINKS = [
  // Model catalog generated by inject-codex-providers.mjs so Codex accepts the
  // deepseek-v4-* (etc.) models — see the inject call below. Purely derived from
  // claude_env_settings.json, so it is rebuilt per machine and stays in the repo
  // rather than riding the sync payload.
  { src: 'models.json', dest: 'models.json', type: 'file' },
  // Codex's global instructions file is $CODEX_HOME/AGENTS.md (mirrors ~/.claude/CLAUDE.md
  // for Claude). Same single source — GLOBAL-AGENTS.md — linked to both hosts.
  { src: 'GLOBAL-AGENTS.md', dest: 'AGENTS.md', type: 'file' },
  // Platform prompts for codex (`model_instructions_file = "~/.codex/system-prompt/codex-base.md"`).
  { src: 'system-prompt', dest: 'system-prompt', type: 'dir' },
];

const isWindows = process.platform === 'win32';

// Codex and agy keep their own built-in skills beside ours, so each skill is linked one by one.
export function discoverSkillLinks(baseSourceDir = sourceDir) {
  const skillsDir = path.join(baseSourceDir, 'skills');
  if (!fs.existsSync(skillsDir)) return [];

  return fs.readdirSync(skillsDir, { withFileTypes: true })
    .filter(entry => {
      if (entry.name.startsWith('.')) return false;
      if (entry.isDirectory()) return true;
      if (!entry.isSymbolicLink()) return false;

      try {
        return fs.statSync(path.join(skillsDir, entry.name)).isDirectory();
      } catch {
        return false;
      }
    })
    .map(entry => ({
      src: path.join('skills', entry.name),
      dest: path.join('skills', entry.name),
      type: 'dir',
    }));
}

export function getCodexLinks(baseSourceDir = sourceDir) {
  return [...CODEX_LINKS, ...discoverSkillLinks(baseSourceDir)];
}

// agy: hooks.json / mcp_config.json / plugins.json are merged by agy-config.mjs, never linked.
export const AGY_LINKS = [
  // agy's global rules file; same single source as ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md.
  { src: 'GLOBAL-AGENTS.md', dest: 'GEMINI.md', type: 'file' },
];

export function getAgyLinks(baseSourceDir = sourceDir) {
  return [...AGY_LINKS, ...discoverSkillLinks(baseSourceDir)];
}

// claude-hud's config is machine-tuned (lineLayout, language, maxWidth) and is hard-linked
// into ~/.claude. It is therefore NOT tracked: while it was, `git checkout`/`pull` was the
// writer that replaced the inode and broke the link §10 describes. The tracked file is
// config.template.json; materialize the real one from it when absent.
// It also repairs a 256-color index written as a string ("208"): claude-hud accepts only the
// number and rejects the whole config otherwise. The template once shipped one, so every host
// copied it; the write is in place (same inode) so the ~/.claude hard link stays intact.
export function ensureClaudeHudConfig(repoRoot = sourceDir) {
  const dir = path.join(repoRoot, 'claude_plugins', 'claude-hud');
  const real = path.join(dir, 'config.json');
  const template = path.join(dir, 'config.template.json');
  if (!fs.existsSync(real)) {
    if (!fs.existsSync(template)) return false;
    fs.copyFileSync(template, real);
    return true;
  }
  let config;
  try { config = JSON.parse(fs.readFileSync(real, 'utf8')); } catch { return false; }
  const colors = config?.colors;
  if (!colors || typeof colors !== 'object') return false;
  let changed = false;
  for (const [key, value] of Object.entries(colors)) {
    if (typeof value === 'string' && /^\d{1,3}$/.test(value) && Number(value) <= 255) {
      colors[key] = Number(value);
      changed = true;
    }
  }
  if (changed) fs.writeFileSync(real, `${JSON.stringify(config, null, 4)}\n`);
  return changed;
}

export function removeExisting(destPath) {
  const stat = fs.lstatSync(destPath, { throwIfNoEntry: false });
  if (!stat) return false;

  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    fs.rmSync(destPath, { recursive: true, force: true });
  } else {
    fs.unlinkSync(destPath);
  }
  return true;
}

// Windows paths are case-insensitive, and the drive letter's case follows how the script was
// invoked (`node c:\...` vs `C:\...`), so an exact compare re-links links that were fine.
function samePath(a, b) {
  const x = path.resolve(a), y = path.resolve(b);
  return isWindows ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function filesMatch(a, b) {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

// A hard link is the fallback when a file symlink is not permitted (see createLink). It is
// indistinguishable from a plain file by lstat, so identify one by file identity instead:
// same volume (dev) and same file record (ino).
// Hard links cannot cross volumes. Knowing that up front is what lets a hardlink-required
// entry fall back to a copy instead of failing (see createLink), and lets an up-to-date copy
// be recognized as satisfied rather than re-reported as unlinked on every run.
// On Windows the volume is the drive: `dev` is not reliable there — a cloud-managed file
// (a cloud-files reparse point) reports another dev than its folder's even when it is
// hard-linked to a file beside it (2026-10-18), which made a detached payload look like a
// cross-volume copy that cannot be linked.
export function sameVolume(srcPath, destDir, platform = process.platform) {
  try {
    if (platform === 'win32') {
      const drive = (p) => path.parse(fs.realpathSync(p)).root.toLowerCase();
      return drive(srcPath) === drive(destDir);
    }
    return fs.statSync(srcPath).dev === fs.statSync(destDir).dev;
  } catch {
    return false;
  }
}

export function isHardLinked(srcPath, destPath) {
  try {
    const a = fs.statSync(srcPath);
    const b = fs.statSync(destPath);
    return a.ino !== 0 && a.ino === b.ino && a.dev === b.dev;
  } catch {
    return false;
  }
}

// Windows only grants file symlinks to holders of SeCreateSymbolicLinkPrivilege (Developer
// Mode, or an elevated shell). Directory links use junctions, which need no privilege, so
// only `type: 'file'` entries can fail this way. Hard links need no privilege either and are
// genuinely two-way like a symlink -- but only while both names keep pointing at the same
// file record: a writer that REPLACES rather than edits (a cloud sync-down, `git checkout`,
// an atomic save) breaks the link and silently leaves a stale copy behind. Re-run setup with
// --replace to re-link when that happens; unlinked entries are reported on every run.
function createLink(srcPath, destPath, type, hardlink) {
  if (hardlink) {
    try {
      fs.linkSync(srcPath, destPath);
      return 'hardlink';
    } catch (err) {
      // A working tree on another volume than ~/.claude (D: vs C:) makes a hard link
      // impossible. Copy instead: the consumer only refuses *symlinks*, so a real file is
      // still valid -- it just stops tracking the repo until the next setup run.
      if (err.code !== 'EXDEV') throw err;
      fs.copyFileSync(srcPath, destPath);
      return 'copy';
    }
  }
  const symlinkType = isWindows ? (type === 'dir' ? 'junction' : 'file') : undefined;
  try {
    fs.symlinkSync(srcPath, destPath, symlinkType);
    return 'symlink';
  } catch (err) {
    if (!(isWindows && type === 'file' && err.code === 'EPERM')) throw err;
    fs.linkSync(srcPath, destPath);
    return 'hardlink';
  }
}

// Link destPath -> srcPath without ever destroying what is already there: an existing entry
// is moved aside first and moved back if linking throws. (Deleting up front is what cost a
// live ~/.claude/settings.json once the symlink behind it started failing.)
export function linkEntry(srcPath, destPath, link, replace) {
  if (!fs.existsSync(srcPath)) {
    return { status: 'skip', message: `source not found: ${srcPath}` };
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  const stat = fs.lstatSync(destPath, { throwIfNoEntry: false });

  if (stat) {
    if (stat.isSymbolicLink()) {
      const existingTarget = fs.readlinkSync(destPath);
      const onTarget = samePath(path.resolve(path.dirname(destPath), existingTarget), srcPath);
      // A hardlink-required entry already satisfied by a symlink is converted without
      // --replace: the target is identical, so swapping link kinds loses nothing.
      if (onTarget && !link.hardlink) {
        return { status: 'ok', message: 'already linked' };
      }
      if (onTarget && link.hardlink) {
        replace = true;
      }
    } else if (link.type === 'file' && isHardLinked(srcPath, destPath)) {
      return { status: 'ok', message: 'already linked (hard link)' };
    } else if (link.hardlink && stat.isFile() && filesMatch(srcPath, destPath)) {
      // Same reasoning as the symlink case above: the content is already exactly what this
      // entry wants, so swapping the file identity loses nothing. This is what makes
      // claude-hud's config moving from tracked to gitignored a no-op on an existing host —
      // the pull leaves a plain file holding the template's content, and it re-links
      // silently rather than demanding --replace.
      replace = true;
    }

    // A hardlink-required entry across volumes can only ever be a copy, so an identical
    // file IS the satisfied state -- not an unlinked one to nag about every run.
    const copyOnly = link.hardlink && !sameVolume(srcPath, path.dirname(destPath));
    if (copyOnly && stat.isFile() && !stat.isSymbolicLink() && filesMatch(srcPath, destPath)) {
      return { status: 'ok', message: 'already synced (copy - cross-volume, cannot hard link)' };
    }

    if (!replace) {
      return {
        status: 'skip',
        message: link.type === 'file' && stat.isFile()
          ? (copyOnly
            // Never overwrite silently: the live file may hold edits the consumer wrote.
            ? 'copy has drifted from the repo - re-run with --replace to re-sync (a backup is kept)'
            : 'plain file, not linked - re-run with --replace to re-link')
          : 'already exists (remove manually to re-link, or use --replace)',
      };
    }
  }

  const notes = [];
  let backupPath = null;
  if (stat) {
    backupPath = `${destPath}.setup-bak`;
    fs.rmSync(backupPath, { recursive: true, force: true });
    fs.renameSync(destPath, backupPath);
  }

  let kind;
  try {
    kind = createLink(srcPath, destPath, link.type, link.hardlink);
  } catch (err) {
    if (backupPath) fs.renameSync(backupPath, destPath);
    throw err;
  }

  if (backupPath) {
    // An unlinked plain file may hold edits the repo never saw -- a hard link that broke
    // and drifted. Keep that one; anything matching the source is safe to drop.
    if (stat.isFile() && !stat.isSymbolicLink() && !filesMatch(srcPath, backupPath)) {
      // The payload holds tokens and API keys: the kept copy keeps its structure, never a secret.
      fs.writeFileSync(backupPath, scrubSecrets(fs.readFileSync(backupPath, 'utf8')));
      notes.push(`replaced existing - kept unlinked copy (secrets redacted) at ${path.basename(backupPath)}`);
    } else {
      fs.rmSync(backupPath, { recursive: true, force: true });
      notes.push('removed existing');
    }
  }

  return { status: 'link', kind, notes };
}


/**
 * A config text with every secret-named value replaced by REDACTED, so a kept backup never holds
 * a token or key in plaintext. JSON is walked by key; any other text (TOML, env) is scrubbed by
 * `name = value` / `name: value` lines whose name looks secret. A text with nothing to redact is
 * returned unchanged: the kept copy is the live edit, and only a secret is ever rewritten.
 */
export function scrubSecrets(text) {
  let redacted = false;
  const walk = (v, secret) => {
    if (Array.isArray(v)) return v.map((x) => walk(x, secret));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, secret || isSecretName(k))]));
    if (!secret || v === null || typeof v === 'boolean') return v;
    redacted = true;
    return REDACTED;
  };
  try {
    const scrubbed = walk(JSON.parse(text), false);
    return redacted ? `${JSON.stringify(scrubbed, null, 2)}\n` : text;
  } catch { /* not JSON */ }
  return text.replace(/^(\s*["']?([\w.-]+)["']?\s*[=:]\s*)(.+)$/gm,
    (line, head, name) => (isSecretName(name) ? `${head}"${REDACTED}"` : line));
}

export function linkSourceRoot(link, { repoRoot = sourceDir, syncDir = repoRoot, claudeRoot = claudeDir } = {}) {
  return link.base === 'sync' ? syncDir : link.base === 'claude' ? claudeRoot : repoRoot;
}

/**
 * Re-link one payload file a cloud client detached (2026-10-18). Without symlink rights setup
 * hard-links them, and a cloud client replaces the synced file on every download, which breaks
 * the link: the other name then holds a private copy that never sees another host's edit.
 *   - sync copy at least as new as the private one: the change came from the cloud and nothing
 *     was edited here since the break, so re-linking loses nothing (the copy is kept as
 *     .setup-bak, secrets redacted, when it differs).
 *   - private copy newer: edited here after the break, on top of a stale base. Both sides hold
 *     something; merging is a human's call, so it is reported (doctor: link-detached) and left.
 * -> 'repaired' | 'conflict' | null (nothing to heal: missing, a symlink, linked, cross-volume)
 */
export function healSyncLink(src, dest, link) {
  const st = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (!st || !fs.existsSync(src) || st.isSymbolicLink() || !st.isFile() || isHardLinked(src, dest)
    || !sameVolume(src, path.dirname(dest))) return null;
  if (fs.statSync(src).mtimeMs < st.mtimeMs) return 'conflict';
  try { return linkEntry(src, dest, link, true).status === 'link' ? 'repaired' : 'conflict'; } catch { return 'conflict'; }
}

function processLinks(links, baseDir, counters, syncDir) {
  for (const link of links) {
    const srcPath = path.join(linkSourceRoot(link, { repoRoot: sourceDir, syncDir }), link.src);
    const destPath = path.join(baseDir, link.dest);

    let result;
    try {
      result = linkEntry(srcPath, destPath, link, counters.replace);
    } catch (err) {
      result = { status: 'error', message: err.message, code: err.code };
    }

    for (const note of result.notes || []) console.log(`REMV  ${link.dest} - ${note}`);

    if (result.status === 'link') {
      const kindNote = result.kind === 'hardlink' ? ' (hard link)'
        : result.kind === 'copy' ? ' (copy - cross-volume, re-run setup after editing the repo)'
        : '';
      console.log(`${result.kind === 'copy' ? 'COPY' : 'LINK'}  ${link.dest} - ${srcPath}${kindNote}`);
      counters.created++;
    } else if (result.status === 'ok') {
      console.log(`OK    ${link.dest} - ${result.message}`);
      counters.skipped++;
    } else if (result.status === 'skip') {
      console.log(`SKIP  ${link.dest} - ${result.message}`);
      counters.skipped++;
    } else {
      console.log(`ERR   ${link.dest} - ${result.message}`);
      if (isWindows && result.code === 'EXDEV') {
        console.log('      Hint: the hard-link fallback needs source and target on one volume');
      } else if (isWindows && result.code === 'EPERM') {
        console.log('      Hint: Enable Developer Mode in Windows Settings, or run as Administrator');
      }
      counters.errors++;
    }
  }
}

/**
 * Adopt an explicitly requested sync directory: record the machine-local pointer and
 * MOVE any payload file still sitting in the repo into it. Moving, not copying — two
 * copies of claude_settings.json is exactly the drift this split exists to remove.
 * An existing file in the sync dir always wins (it is the shared one).
 */
export function adoptSyncDir(dir, { repoRoot = sourceDir, home = os.homedir() } = {}) {
  const target = path.resolve(expandHome(dir, home));
  fs.mkdirSync(target, { recursive: true });

  const moved = [];
  const skipped = [];
  if (path.resolve(repoRoot) !== target) {
    for (const name of SYNC_PAYLOAD_FILES) {
      const from = path.join(repoRoot, name);
      const to = path.join(target, name);
      if (!fs.existsSync(from)) continue;
      if (fs.existsSync(to)) {
        // The sync copy is authoritative. Never clobber it; report the stale repo copy.
        skipped.push(name);
        continue;
      }
      // rename() fails with EXDEV across volumes (a real case here: repo on C:, cloud
      // folder on another mount). Fall back to copy + verify + unlink so a partial move
      // can never lose the only copy of a config file.
      try {
        fs.renameSync(from, to);
      } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        fs.copyFileSync(from, to);
        if (fs.readFileSync(from).equals(fs.readFileSync(to))) fs.unlinkSync(from);
        else { fs.rmSync(to, { force: true }); throw new Error(`copy of ${name} did not verify`); }
      }
      moved.push(name);
    }
  }

  // Pointer LAST. If a move throws, this host keeps its previous (working) resolution
  // instead of being left pointing at a half-populated dir that the next plain setup run
  // would then template-seed.
  writeSyncDirPointer(target, home);

  return { target, moved, skipped };
}

function expandHome(p, home) {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
  return p;
}

/**
 * Parse setup's CLI flags. The ONLY argv reader — setup() itself takes options, so a
 * programmatic caller (migrate.js calls setup()) cannot accidentally inherit a
 * destructive `--sync-dir` from its own command line.
 */
export function parseSetupArgs(argv = []) {
  // With no flags this command installs links and services. Never let an unrecognised
  // diagnostic flag (or a missing value before it) fall through to that default.
  let values;
  try {
    const parsed = parseArgs({ args: argv, tokens: true, options: {
      check: { type: 'boolean' },
      replace: { type: 'boolean', short: 'r' },
      update: { type: 'boolean' },
      'init-sync-dir': { type: 'boolean' },
      'sync-dir': { type: 'string' },
      machine: { type: 'string' },
    } });
    values = parsed.values;
    if (parsed.tokens.some(token => token.kind !== 'option')) throw new Error('Setup takes options only');
    if (parsed.tokens.length !== Object.keys(values).length) throw new Error('Specify each setup option only once');
    if (values.check && argv.length !== 1) throw new Error('--check must be used alone');
    if ('machine' in values && (!isValidMachineName(values.machine) || values.machine.startsWith('-')))
      throw new Error('--machine requires a host name, not a flag');
    if ('sync-dir' in values && (!values['sync-dir'].trim() || values['sync-dir'].trimStart().startsWith('-')))
      throw new Error('--sync-dir requires a directory; prefix a relative name starting with "-" with "./"');
  } catch (error) {
    throw new Error(`${error.message}. Nothing changed. Use node scripts/setup/setup.js --check for a read-only check.`);
  }
  return {
    check: !!values.check,
    replace: !!values.replace,
    update: !!values.update,
    initSyncDir: !!values['init-sync-dir'],
    syncDir: values['sync-dir'],
    syncDirFlagPresent: 'sync-dir' in values,
    machine: values.machine,
    machineFlagPresent: 'machine' in values,
  };
}

// ~/.claude/machine.json is machine-local provenance (docs/harness-architecture.md §8b):
// written only on an explicit --machine, never overwritten implicitly, never synced.
function applyMachineName({ machine, machineFlagPresent }) {
  if (machineFlagPresent) {
    if (!isValidMachineName(machine)) {
      console.error(`ERR   --machine requires a name matching [A-Za-z0-9-]+ (got: ${machine ?? '(none)'})`);
      return false;
    }
    writeMachineName(machine);
    console.log(`MACH  ~/.claude/machine.json - ${machine}`);
  } else if (!readMachineName()) {
    console.log(`NOTE  no machine name set; commits from agents will not carry provenance - run: ${MACHINE_FIX_CMD}`);
  }
  return true;
}

/**
 * `setup.js --check`: the drift gate. Renders this host's managed config exactly as setup would and compares
 * it with the live files, writing nothing: ~/.codex/config.toml (every non-machine-local line) and the managed
 * groups of ~/.codex/hooks.json. Prints the diff -- what a setup run would change -- and returns false on drift.
 */
export function checkHarnessConfig({ syncDir = getSyncDir(), dir = codexDir, log = console.log,
  hostInputs = readHostInputs(), scriptsDir = path.join(claudeDir, 'scripts'), readCache } = {}) {
  let ok = true;
  if (hostInputs.why) log(`NOTE  host inputs - ${hostInputs.why}`);
  const r = checkCodexConfigFile({ syncDir, codexDir: dir, envSettingsPath: path.join(syncDir, 'claude_env_settings.json'), hostInputs, ...(readCache ? { readCache } : {}) });
  for (const why of r.refusals ?? []) { log(`FAIL  ${why}`); ok = false; }
  if (r.status === 'agrees') log(`OK    ${r.target} agrees with its render`);
  else if (r.status === 'absent') log(`OK    ${r.target} absent - nothing to compare (setup creates it)`);
  else if (r.status === 'no-head') log('OK    no codex_config.toml payload - nothing to compare');
  else if (r.status === 'drift') {
    ok = false;
    log(`DRIFT ${r.target} differs from its render (${r.diff.length} line(s)); setup would change:`);
    for (const line of r.diff) log(`      ${line}`);
  } else { ok = false; log(`FAIL  ~/.codex/config.toml - ${r.status}${r.error ? `: ${r.error.message}` : ''}`); }
  if (r.status === 'agrees' || r.status === 'drift') { // a live Codex home: its hooks are setup's too
    const hooks = inspectCodexHooks({ codexDir: dir, scriptsDir });
    if (hooks.installed) log(`OK    ${path.join(dir, 'hooks.json')} managed groups agree with their render`);
    else { ok = false; log(`DRIFT ${path.join(dir, 'hooks.json')} managed groups differ from their render (setup re-merges them)`); }
  }
  log(ok ? 'Check: agrees - a setup run changes no managed section' : 'Check: DRIFT - fix: node scripts/setup/setup.js');
  return ok;
}

export function setup(options = {}) {
  const { replace = false, initSyncDir = false, syncDir: requestedSyncDir, syncDirFlagPresent = false } = options;
  if (!applyMachineName(options)) {
    process.exitCode = 1;
    return;
  }
  if (syncDirFlagPresent) {
    if (!requestedSyncDir || requestedSyncDir.startsWith('-')) {
      console.error('ERR   --sync-dir requires a path argument');
      process.exitCode = 1;
      return;
    }
    const { target, moved, skipped } = adoptSyncDir(requestedSyncDir);
    console.log(`SYNC  pointer written: ~/.claude/sync-dir - ${target}`);
    for (const name of moved) console.log(`MOVE  ${name} - repo -> sync dir`);
    for (const name of skipped) console.log(`WARN  ${name} - exists in BOTH; kept the sync copy, delete the repo one`);
  }

  const syncDir = getSyncDir();

  console.log(`Source: ${sourceDir}`);
  console.log(`Sync dir: ${syncDir}  [${syncDirSource()}]`);
  console.log(`Claude target: ${claudeDir}`);
  console.log(`Codex target: ${codexDir}`);
  if (replace) console.log('Mode: replace existing files/dirs\n');
  else console.log('');

  fs.mkdirSync(syncDir, { recursive: true });

  // A sync dir that is configured but still empty almost always means "the cloud client
  // has not finished downloading yet", not "seed me from templates". Seeding it would
  // write desensitized templates into the shared folder, which the cloud client then
  // reconciles against the incoming real files — conflict copies of all three, and a host
  // running on template config meanwhile. Refuse and say so.
  const usingSyncDir = path.resolve(syncDir) !== path.resolve(sourceDir);
  const present = SYNC_PAYLOAD_FILES.filter(f => fs.existsSync(path.join(syncDir, f)));
  const missing = SYNC_PAYLOAD_FILES.filter(f => !present.includes(f));

  // All-or-nothing. Seeding is per-file, so a per-directory "is anything here?" check let a
  // PARTIALLY downloaded payload seed templates for the files that had not arrived yet —
  // which the cloud client then reconciles against the real incoming file, producing
  // conflict copies. Only seed when the payload is empty AND explicitly initialized, or
  // when there is no sync dir at all.
  const seedTemplates = !usingSyncDir
    || (present.length === 0 && initSyncDir)
    || present.length === SYNC_PAYLOAD_FILES.length;

  let earlyErrors = 0;
  if (!seedTemplates) {
    if (present.length === 0) {
      console.log(`ERR   sync dir is empty: ${syncDir}`);
      console.log('      An empty shared dir usually means the cloud client has not finished');
      console.log('      syncing. Wait for it, or pass --init-sync-dir to seed this dir from');
      console.log('      the repo templates (FIRST machine only).');
    } else {
      console.log(`ERR   sync dir is only partially present: ${syncDir}`);
      console.log(`      have:    ${present.join(', ')}`);
      console.log(`      missing: ${missing.join(', ')}`);
      console.log('      Refusing to seed the missing ones from templates — that would race');
      console.log('      the cloud client and create conflict copies. Wait for sync to finish.');
    }
    earlyErrors++;
  }

  // Ensure claude_settings.json exists (copy from template if not). The payload files
  // live in syncDir; their templates are tracked in the repo.
  const settingsPath = path.join(syncDir, 'claude_settings.json');
  const settingsTemplatePath = path.join(sourceDir, 'claude_settings.template.json');
  if (seedTemplates && !fs.existsSync(settingsPath) && fs.existsSync(settingsTemplatePath)) {
    fs.copyFileSync(settingsTemplatePath, settingsPath);
    console.log('COPY  claude_settings.template.json - claude_settings.json');
  }

  // Ensure codex_config.toml exists (copy from template if not)
  const codexConfigPath = path.join(syncDir, 'codex_config.toml');
  const codexConfigTemplatePath = path.join(sourceDir, 'codex_config.template.toml');
  if (seedTemplates && !fs.existsSync(codexConfigPath) && fs.existsSync(codexConfigTemplatePath)) {
    fs.copyFileSync(codexConfigTemplatePath, codexConfigPath);
    console.log('COPY  codex_config.template.toml - codex_config.toml');
  }

  // Ensure claude_env_settings.json exists (copy from template if not)
  const envSettingsPath = path.join(syncDir, 'claude_env_settings.json');
  const envSettingsTemplatePath = path.join(sourceDir, 'claude_env_settings.template.json');
  if (seedTemplates && !fs.existsSync(envSettingsPath) && fs.existsSync(envSettingsTemplatePath)) {
    fs.copyFileSync(envSettingsTemplatePath, envSettingsPath);
    console.log('COPY  claude_env_settings.template.json - claude_env_settings.json');
  }

  // Ensure the MACHINE-LOCAL secrets file exists (copied from a desensitized template).
  // Lives in ~/.claude — a REAL per-machine dir (only specific children are junctions into
  // the repo) — so it is never cloud-synced. It holds this machine's bridge secrets (bot token,
  // allowlist); API keys live in the git credential store (docs/providers.md).
  const localEnvSettingsPath = path.join(claudeDir, 'claude_env_settings.local.json');
  const localEnvSettingsTemplatePath = path.join(sourceDir, 'claude_env_settings.local.template.json');
  if (!fs.existsSync(localEnvSettingsPath) && fs.existsSync(localEnvSettingsTemplatePath)) {
    fs.copyFileSync(localEnvSettingsTemplatePath, localEnvSettingsPath);
    console.log('COPY  claude_env_settings.local.template.json - ~/.claude/claude_env_settings.local.json');
  }

  const counters = { created: 0, skipped: 0, errors: earlyErrors, replace };

  // cc-config's own environment is the one interpreter every Python door runs under
  // (scripts/shared/own-python.mjs); build it from the lock before anything asks a door.
  const env = buildOwnEnv();
  if (env.error) {
    console.log(`ERR   .venv - ${env.error}`);
    counters.errors++;
  } else {
    console.log('SYNC  .venv - cc-config own environment matches uv.lock (built beside, link repointed)');
  }

  // The template owns the payload's hooks (settings-hooks.mjs): a re-render carries them, so a
  // hook script removed from the repo stops being called on every host.
  const hooksStep = applyHooksStep();
  console.log(hooksStep.line);
  if (!hooksStep.ok) counters.errors++;

  // The provider catalogue is ai-lab's: copy it into ~/.claude/provider-cache.json, the only
  // thing a launcher reads (scripts/shared/provider-cache.mjs). Before the codex artifacts,
  // which derive from it.
  const cache = refreshProviderCache({ env });
  if (cache.skipped) {
    console.log(`SKIP  provider-cache.json - ${cache.skipped}`);
  } else if (cache.error) {
    console.log(`ERR   provider-cache.json - ${cache.error}`);
    counters.errors++;
  } else {
    console.log(`GEN   ~/.claude/provider-cache.json - ${cache.providers} provider(s) from ${cache.python} -m ai_lab.providers`);
  }

  // Regenerate the derivable codex artifacts from the provider cache + projection rules:
  // the [model_providers.*] section of codex_config.toml (only when that file
  // exists) AND the gitignored repo models.json (unconditionally — models.json
  // derives purely from providers.<name>.models and is unrelated to
  // codex_config.toml). Without this, `cods` fails with "model provider
  // not found" on fresh installs. The generated section lives between two
  // setup-managed markers; user edits above the markers are preserved verbatim.
  // See scripts/setup/inject-codex-providers.mjs.
  //
  // This runs BEFORE link creation on purpose: models.json is gitignored, so on a
  // fresh clone the repo file does not exist when links are processed. Generating
  // it first lets the `~/.codex/models.json` link be created in the same run.
  const artifacts = regenerateCodexArtifacts({
    settingsPath: envSettingsPath,
    // The shared head never carries a generated block — composeCodexConfigFile owns
    // ~/.codex/config.toml and generates the providers block itself. Passing the payload
    // file here would write machine-derived content into a cloud-synced file.
    codexConfigPath: null,
    modelsPath: path.join(sourceDir, 'models.json'),
  });

  if (artifacts.settings === 'unparsable' || artifacts.settings === 'missing') {
    console.log(`ERR   claude_env_settings.json - ${artifacts.settings === 'unparsable'
      ? `could not parse JSON: ${artifacts.error.message}`
      : 'not found; skipping codex artifact generation'}`);
    counters.errors++;
  } else if (artifacts.cache !== 'ok' && !cache.skipped) {
    console.log(`ERR   codex artifacts - ${artifacts.cache}`);
    counters.errors++;
  } else if (artifacts.models.status === 'updated') {
    console.log(`INJECT models.json — ${artifacts.models.models} model catalog entr(y/ies) generated from the provider cache`);
  } else if (artifacts.models.status === 'empty') {
    console.log('NOTE   models.json — no provider declares a codex model; nothing to inject');
  }

  // Compose ~/.codex/config.toml = shared head (payload) + generated [model_providers.*]
  // + this host's own [projects.*]/[hooks.*]/[notice]. Also normalizes the payload file
  // itself, so machine state that leaked in before the split gets stripped out.
  // Never let a codex-config problem abort setup before a single link is created: an
  // unreadable payload (Files-On-Demand placeholder, offline cloud, EACCES) is a warning,
  // not a fatal error.
  // Managed parts ([features], root model, provenance env, provider selection) are RENDERED every run from
  // the template, harness-policy.mjs and this host's hosts-config declaration -- never kept by hand.
  let composed;
  try {
    composed = composeCodexConfigFile({ syncDir, envSettingsPath, codexDir });
  } catch (err) {
    composed = { status: 'threw', error: err };
  }

  if (composed.hostWhy) console.log(`NOTE  host inputs - ${composed.hostWhy}`);
  for (const why of composed.refusals ?? []) {
    console.log(`ERR   ~/.codex/config.toml — ${why}`);
    counters.errors++;
  }
  if (composed.status === 'written') {
    console.log(`GEN   ~/.codex/config.toml — head + ${composed.providers} provider block(s) + ${composed.localSections} machine-local section(s)${composed.changed ? '' : ' (unchanged)'}`);
    if (composed.strippedFromPayload) {
      console.log(`STRIP codex_config.toml — removed ${composed.strippedFromPayload} machine-written section(s) from the shared head (backup: codex_config.toml.pre-split-bak)`);
    }
    if (composed.droppedDeadPaths) {
      console.log(`DROP  ~/.codex/config.toml — discarded ${composed.droppedDeadPaths} project entr(y/ies) whose path does not exist here`);
    }
  } else if (composed.status === 'no-head') {
    console.log('NOTE  codex_config.toml — no shared head in the sync dir; skipped composing ~/.codex/config.toml');
  } else if (composed.status === 'unreadable') {
    console.log(`ERR   codex_config.toml — could not read the payload: ${composed.error.message}`);
    console.log('      If this is a cloud placeholder, pin the folder to "Always keep on this device".');
    counters.errors++;
  } else if (composed.status === 'unsafe') {
    console.log(`ERR   codex_config.toml — ${composed.error.message}`);
    console.log('      Left untouched. Fix the file by hand, then re-run setup.');
    counters.errors++;
  } else if (composed.status === 'threw') {
    console.log(`ERR   ~/.codex/config.toml — composition failed: ${composed.error.message}`);
    counters.errors++;
  }

  // Materialize the per-machine claude-hud config before the link pass: it is gitignored,
  // so on a fresh clone the link source does not exist yet.
  if (ensureClaudeHudConfig(sourceDir)) {
    console.log('COPY  claude-hud/config.template.json - claude-hud/config.json');
  }

  if (!usingSyncDir) console.log('OK    no sync dir configured - the repo root holds the payload itself');

  console.log('\n--- Claude ---');
  processLinks(CLAUDE_LINKS, claudeDir, counters, syncDir);

  for (const { alias, dir } of localSeats()) {
    console.log(`\n--- Claude seat ${alias} (${dir}) ---`);
    fs.mkdirSync(dir, { recursive: true });
    processLinks(SEAT_LINKS, dir, counters, syncDir);
    let loggedIn = false;
    try { loggedIn = Boolean(JSON.parse(fs.readFileSync(accountFile(dir), 'utf8')).oauthAccount); } catch { /* not yet */ }
    if (!loggedIn) console.log(`NOTE  not logged in: run \`ccc --seat ${alias}\`, then /login and pick that team`);
  }

  console.log('\n--- Codex ---');
  // A real directory: Codex keeps its own .system skills there, ours are linked one by one.
  fs.mkdirSync(path.join(codexDir, 'skills'), { recursive: true });
  processLinks(getCodexLinks(), codexDir, counters, syncDir);

  // cc-market: Claude installs it from GitHub into ~/.claude/plugins/marketplaces; the development
  // checkout is the family repo the machine file declares ([repos] cc-market), never a clone here.
  console.log('\n--- Plugins (cc-market) ---');
  const machine = readMachineRepos();
  const market = readMarketDir({ read: () => machine });
  if (market.dir) console.log(`OK    cc-market checkout - ${market.dir}`);
  else console.log(`NOTE  ${market.why}`);
  // Note: plugin enablement + the cc-market marketplace live in claude_settings.template.json,
  // which setup copies to claude_settings.json on a fresh install. setup does not mutate
  // enabledPlugins — flipping a plugin on or off is a deliberate edit to the shared payload
  // (or the template), not something setup or migrate should infer.

  // Check macOS notification helper
  if (process.platform === 'darwin') {
    console.log('\n--- macOS Notifications ---');
    if (!checkMacNotify()) counters.errors++;
  }

  // UI defaults stored in each config dir's .claude.json (scripts/shared/claude-defaults.mjs);
  // ccc re-applies them per launch, this covers a bare `claude`.
  for (const { alias, dir } of [{ alias: null, dir: claudeDir }, ...localSeats()]) {
    if (applyGlobalDefaults(accountFile(dir))) console.log(`OK    Claude UI defaults applied (${alias ? `seat ${alias}` : 'base'})`);
  }

  // Install standalone wrappers; shell profiles are deliberately not required.
  console.log('\n--- Codex native hooks ---');
  try {
    const hooks = installCodexHooks({ codexDir, scriptsDir: path.join(claudeDir, 'scripts') });
    console.log(`OK    Codex hooks ${hooks.changed ? 'updated' : 'unchanged'}; review/trust new definitions with /hooks (never auto-trusted)`);
  } catch (err) { console.log(`ERR   Codex hooks: ${err.message}`); counters.errors++; }

  // plugins.json names the plugins inside the declared cc-market checkout. Only where agy is
  // installed (~/.gemini exists): setup never creates another host's home.
  if (agyInstalled(agyDir)) {
    console.log('\n--- Antigravity (agy) ---');
    fs.mkdirSync(path.join(agyDir, 'skills'), { recursive: true });
    processLinks(getAgyLinks(), agyDir, counters, syncDir);
    try {
      const agy = installAgyConfig({ agyDir, scriptsDir: path.join(claudeDir, 'scripts'), marketDir: market.dir });
      console.log(`OK    agy hooks.json / plugins.json ${agy.changed ? 'updated' : 'unchanged'} (user entries preserved)`);
    } catch (err) { console.log(`ERR   agy config: ${err.message}`); counters.errors++; }
    try {
      const line = installAgyStatusLine({ scriptsDir: path.join(claudeDir, 'scripts') });
      console.log(line.status === 'skipped' ? `SKIP  agy statusLine - ${line.why}` : `OK    agy statusLine ${line.status}`);
    } catch (err) { console.log(`ERR   agy statusLine: ${err.message}`); counters.errors++; }
    try {
      const perms = installAgyPermissions({ claudeSettingsFile: path.join(claudeDir, 'settings.json') });
      console.log(`OK    agy permissions ${perms.status} (${perms.rules.allow.length} allow, ${perms.rules.deny.length} deny; user entries preserved)`);
    } catch (err) { console.log(`ERR   agy permissions: ${err.message}`); counters.errors++; }
    // The checkouts the machine file declares are the workspaces agy trusts, as Claude works in them.
    if (machine.repos) try {
      const trust = installAgyTrustedWorkspaces({ repos: machine.repos });
      console.log(`OK    agy trustedWorkspaces ${trust.status}${trust.added.length ? ` (+${trust.added.length} declared checkouts)` : ''} (user entries preserved)`);
    } catch (err) { console.log(`ERR   agy trustedWorkspaces: ${err.message}`); counters.errors++; }
    else console.log(`NOTE  agy trustedWorkspaces not composed: ${machine.why}`);
  }

  console.log('\n--- CLI Wrappers ---');
  installCliWrappers(claudeDir);

  // Collectors can run with dashboard credentials alone; Telegram is an optional transport.
  const bridge = readBridgeConfig({
    sharedPath: path.join(claudeDir, 'claude_env_settings.json'),
    localPath: path.join(claudeDir, 'claude_env_settings.local.json'),
  });
  if (bridge.botToken || bridge.dashboard) {
    console.log('\n--- Session bridge ---');
    // The runtime worktree moves to HEAD only together with the reinstall that replaces the daemon.
    // The channel server reads the declaration through the runtime worktree's own .venv, so it is built there too.
    const installed = installBridge({ checkout: sourceDir, runtime: RUNTIME_CHECKOUT_DIR,
      buildEnv: (root) => buildDoorEnv({ root }), reinstall: () => runAction('install', planService()) });
    if (installed.ok) {
      console.log(`OK    ${SERVICE_NAME} service installed from ${RUNTIME_CHECKOUT_DIR} (its .venv imports dev_lab.dev.devhost)`);
    } else {
      console.log(`ERR   ${SERVICE_NAME} install from ${RUNTIME_CHECKOUT_DIR} failed: ${installed.error} - fix it and re-run node scripts/setup/setup.js (docs/bridge.md)`);
      counters.errors++;
    }
    // ccc loads `server:session-bridge` as a channel; its registration lives in each config
    // dir's own .claude.json (scripts/shared/channel-server.mjs), so the repo path never syncs.
    const server = channelServerPath(RUNTIME_CHECKOUT_DIR);
    for (const { alias, dir } of [{ alias: null, dir: claudeDir }, ...localSeats()]) {
      const where = alias ? `seat ${alias}` : 'base';
      const file = accountFile(dir);
      if (ensureChannelServer(file, server)) console.log(`OK    session-bridge MCP server registered (${where})`);
      else if (channelServerState(file, server) === 'ok') console.log(`OK    session-bridge MCP server already registered (${where})`);
      else console.log(`SKIP  session-bridge MCP server (${where}): no .claude.json yet - the next ccc launch registers it`);
    }
  }

  console.log(`\nDone: ${counters.created} linked, ${counters.skipped} skipped, ${counters.errors} errors`);

  // Surface failure to the shell. The refuse-to-seed guard counted an error but still
  // exited 0, so a caller (CI, a script) read a failed run as success.
  if (counters.errors > 0) process.exitCode = 1;
  return counters;
}

// isMain realpaths both sides. A plain path comparison is false whenever this is
// invoked through the ~/.claude/scripts link — which is exactly how SETUP_FIX_CMD
// (check-links.js) tells the user to run it, so the self-heal advice would be a
// silent no-op. See scripts/shared/is-main.mjs.
// Under sudo, HOME stays the user's, so every file setup touches — and the `claude mcp`
// call, which rewrites ~/.claude.json — would become root-owned and lock the user out
// (Claude then asks to log in on every start). Refuse instead.
if (isMain(import.meta.url)) {
  if (process.getuid?.() === 0) {
    console.error('ERROR setup must not run as root (sudo): it would leave ~/.claude.json and ~/.claude root-owned. Re-run as your user.');
    process.exitCode = 1;
  } else {
    const argv = process.argv.slice(2);
    let options;
    try { options = parseSetupArgs(argv); }
    catch (error) { console.error(`ERR   ${error.message}`); process.exitCode = 2; }
    // --update: fast-forward this checkout, then run its NEW setup (scripts/bridge/live-update.mjs).
    // The door for a checkout a live session-bridge channel server runs from.
    if (options?.check) {
      if (!checkHarnessConfig()) process.exitCode = 1;
    } else if (options?.update) {
      process.exitCode = runUpdate({
        checkout: sourceDir,
        table: readProcessTable().table,
        rerun: () => spawnSync(process.execPath, [path.join(sourceDir, 'scripts', 'setup', 'setup.js'), ...argv.filter((a) => a !== '--update')], { stdio: 'inherit' }).status ?? 1,
      });
    } else if (options) {
      setup(options);
    }
  }
}
