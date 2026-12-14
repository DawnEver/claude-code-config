// scripts/setup/codex-config-file.mjs — the filesystem side of the codex config split.
//
// Kept apart from codex-config-compose.mjs (pure text) and from setup.js (which was
// already 600 lines mixing symlinks, user-data migration and TOML composition).
//
// Everything here touches either a CLOUD-SYNCED file or the live ~/.codex/config.toml,
// so every write is atomic (tmp + rename), validated before it happens, and backed up the
// first time content is discarded.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'node:url';

import {
  sharedHeadOf,
  splitCodexConfig,
  composeCodexConfig,
  assertLossless,
  withShellEnvSet,
  renderCodexFeatures,
} from './codex-config-compose.mjs';
import { codexView, generateModelProvidersBlock } from './inject-codex-providers.mjs';
import { readProviderCache } from '../shared/provider-cache.mjs';
import { codexShellEnv, readMachineName } from '../shared/machine.mjs';
import { readHostInputs } from '../shared/host-inputs.mjs';
import { OWN_ROOT } from '../shared/own-python.mjs';

/** The tracked template whose managed tables (`[features]`) every run renders into the live file. */
export const CODEX_TEMPLATE_PATH = path.join(OWN_ROOT, 'codex_config.template.toml');

/** Project only this repo's known prompt link; arbitrary user paths remain untouched. */
function withCodexHome(head, codexDir) {
  return head.replace(/^(\s*model_instructions_file\s*=\s*)["']~\/\.codex\/system-prompt\/codex-base\.md["'](\s*(?:#.*)?)$/m,
    (_, key, comment) => `${key}${JSON.stringify(path.join(codexDir, 'system-prompt', 'codex-base.md'))}${comment}`);
}

/**
 * Write atomically: a crash mid-write must not leave a truncated config, and a reader
 * (a running Codex) must never observe a partial file.
 */
export function writeFileAtomic(target, content) {
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Native completion notifications are machine-local; an explicit user notify wins. */
export function withCodexNotify(head, script = fileURLToPath(new URL('../hooks/codex-hook.mjs', import.meta.url))) {
  const preamble = splitCodexConfig(head).preamble;
  if (/^\s*notify\s*=/m.test(preamble)) return head;
  return `notify = ${JSON.stringify([process.execPath, script, '--notify'])}\n${head}`;
}

/**
 * Keep only the local sections whose project path still exists on THIS host.
 *
 * The pre-split `~/.codex/config.toml` was a symlink into the shared tree, so its
 * `[projects.*]` list is the whole fleet's — 30 entries across two usernames and three
 * drive letters. Importing all of them would spread dead paths; discarding all of them
 * (the previous behavior) threw away this host's own trust decisions. Keep the ones that
 * resolve here, drop the rest.
 */
export function localSectionsForThisHost(text) {
  const { local } = splitCodexConfig(text);
  const kept = local.filter(section => {
    if (!section.header.startsWith('projects.')) return true; // hooks.state / notice
    const raw = section.header.slice('projects.'.length).trim();
    const p = raw.replace(/^["']|["']$/g, '');
    try { return fs.existsSync(p); } catch { return false; }
  });
  return {
    text: kept.map(s => s.text.trim()).filter(Boolean).join('\n\n'),
    kept: kept.length,
    dropped: local.length - kept.length,
  };
}

/** The host's provenance env: its declared machine name (hosts-config), else ~/.claude/machine.json. */
export function hostShellEnv(inputs) {
  return codexShellEnv({ machine: inputs?.machine ?? readMachineName() });
}

/**
 * Render this host's `~/.codex/config.toml` without writing it: the shared head (payload) with its managed
 * parts replaced -- `[features]` from the template + policy + the host's remote_control, root `model` from the
 * host declaration, provenance env from its machine name (harness §8b) -- plus the host's selected
 * [model_providers.*] and its own machine-local sections. composeCodexConfigFile writes it,
 * checkCodexConfigFile compares the live file with it.
 *
 * @param {{syncDir: string, envSettingsPath: string, codexDir: string, hostInputs?: object, shellEnv?: object,
 *   templatePath?: string, readCache?: Function}} opts
 */
export function renderCodexConfig({ syncDir, envSettingsPath, codexDir, hostInputs = readHostInputs(),
  shellEnv = hostShellEnv(hostInputs), templatePath = CODEX_TEMPLATE_PATH, readCache = () => readProviderCache() }) {
  const payloadPath = path.join(syncDir, 'codex_config.toml');

  let payloadText;
  try {
    if (!fs.existsSync(payloadPath)) return { status: 'no-head' };
    payloadText = fs.readFileSync(payloadPath, 'utf8');
  } catch (err) {
    // A Files-On-Demand placeholder, an offline cloud client, or EACCES. Never abort
    // setup for this — the link phase still has useful work to do.
    return { status: 'unreadable', error: err };
  }

  try {
    assertLossless(payloadText);
  } catch (err) {
    return { status: 'unsafe', error: err };
  }

  const refusals = [];
  let template = null;
  try { template = fs.readFileSync(templatePath, 'utf8'); } catch { refusals.push(`no template at ${templatePath}: [features] not rendered`); }
  const features = template === null ? null : renderCodexFeatures({ template, remoteControl: hostInputs?.remoteControl ?? null });
  if (features) refusals.push(...features.refusals);

  let providersBlock = '';
  let providers = 0;
  try {
    const settings = JSON.parse(fs.readFileSync(envSettingsPath, 'utf8'));
    const { cache } = readCache();
    if (cache) {
      const view = codexView(settings, cache);
      const selected = hostInputs?.providers;
      if (selected) view.providers = Object.fromEntries(Object.entries(view.providers).filter(([name]) => selected.includes(name)));
      providersBlock = splitCodexConfig(generateModelProvidersBlock(view)).generated;
    }
    providers = (providersBlock.match(/^\[model_providers\./gm) || []).length;
  } catch {
    // A missing/malformed registry or a stale cache is reported by the caller.
  }

  const target = path.join(codexDir, 'config.toml');
  let current = null;
  let localText = '';
  let droppedDeadPaths = 0;
  const before = fs.lstatSync(target, { throwIfNoEntry: false });
  if (before) {
    try {
      current = fs.readFileSync(target, 'utf8');
      assertLossless(current);
      const filtered = localSectionsForThisHost(current);
      localText = filtered.text;
      droppedDeadPaths = filtered.dropped;
    } catch {
      localText = '';
    }
  }

  const head = sharedHeadOf(payloadText);
  const next = composeCodexConfig({
    head: withShellEnvSet(withCodexNotify(withCodexHome(head, codexDir)), shellEnv),
    providersBlock, localSections: localText, features: features?.text ?? null, model: hostInputs?.model ?? undefined,
  });
  return { status: 'rendered', next, current, target, before, payloadPath, payloadText, head, providers,
    droppedDeadPaths, refusals, hostWhy: hostInputs?.why ?? null };
}

/**
 * Compose this host's `~/.codex/config.toml` (renderCodexConfig) and normalize the shared payload head.
 * @returns {{status: string, [k: string]: any}}
 */
export function composeCodexConfigFile(opts) {
  const r = renderCodexConfig(opts);
  if (r.status !== 'rendered') return r;
  const { next, target, before, payloadPath, payloadText, head } = r;

  // Normalize the payload only when it still carries machine state, and keep a backup the
  // first time we discard anything from a cloud-synced file.
  const leaked = splitCodexConfig(payloadText).local.length;
  if (leaked > 0 && head !== payloadText) {
    const bak = `${payloadPath}.pre-split-bak`;
    if (!fs.existsSync(bak)) fs.writeFileSync(bak, payloadText);
    writeFileAtomic(payloadPath, head);
  }

  fs.mkdirSync(opts.codexDir, { recursive: true });
  if (before && before.isSymbolicLink()) fs.unlinkSync(target);

  let current = null;
  try { current = fs.readFileSync(target, 'utf8'); } catch { current = null; }

  // Skip the write when nothing changed: check-links runs this on every SessionStart and
  // on every codex launch, and rewriting a file a running Codex may be reading is a race
  // worth not taking for a no-op.
  const changed = current !== next;
  if (changed) writeFileAtomic(target, next);

  return {
    status: 'written',
    changed,
    providers: r.providers,
    localSections: splitCodexConfig(next).local.length,
    strippedFromPayload: leaked,
    droppedDeadPaths: r.droppedDeadPaths,
    refusals: r.refusals,
    hostWhy: r.hostWhy,
  };
}

/** The changed lines between two texts, as `- `/`+ ` rows (a plain LCS diff; the files are small). */
export function lineDiff(a = '', b = '') {
  const x = String(a).split('\n'), y = String(b).split('\n');
  const n = x.length, m = y.length;
  const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) out.push(`- ${x[i++]}`);
    else out.push(`+ ${y[j++]}`);
  }
  while (i < n) out.push(`- ${x[i++]}`);
  while (j < m) out.push(`+ ${y[j++]}`);
  return out;
}

/**
 * The drift check: does the live `~/.codex/config.toml` equal its render? Every line outside the machine-local
 * sections is setup's, so any difference -- a hand edit, a stale payload key, an unrendered host input -- is
 * drift. Writes nothing.
 * @returns {{status: 'agrees'|'drift'|'absent'|string, diff?: string[], [k: string]: any}}
 */
export function checkCodexConfigFile(opts) {
  const r = renderCodexConfig(opts);
  if (r.status !== 'rendered') return r;
  if (r.current === null) return { status: 'absent', target: r.target, refusals: r.refusals, hostWhy: r.hostWhy };
  const diff = r.current === r.next ? [] : lineDiff(r.current, r.next);
  return { status: diff.length ? 'drift' : 'agrees', diff, target: r.target, refusals: r.refusals, hostWhy: r.hostWhy };
}
