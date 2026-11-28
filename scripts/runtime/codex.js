#!/usr/bin/env node
// codex.js — Codex provider launcher.
//
// Thin spawn wrapper around `codex-launcher.mjs`: the provider cache (ai-lab's catalogue),
// the projection rules in `claude_env_settings.json`, the key from the git credential store.
// Run `node scripts/setup/setup.js` to install the `cods` alias;
// those wrappers exec this script with the provider name.

import { spawn } from 'child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import { syncBeforeLaunch } from './startup-sync.mjs';

// Claude's user SessionStart wiring is not projected into Codex. Synchronize here,
// before loading repo-owned modules or reading the shared provider config.
const sync = syncBeforeLaunch({ env: { ...process.env, CC_CONFIG_STARTUP_SYNCED: '' },
  stampFile: join(homedir(), '.claude', '.harness-startup-sync') });
if (sync.notice) console.error(sync.notice);
process.env.CC_CONFIG_STARTUP_SYNCED = '1';
const [{ buildCodexInvocation }, { prepareSpawn }, { checkLinks, SETUP_FIX_CMD },
  { ENV_SETTINGS_PATH }, { resolveCodexHome }, { sessionSpawn }] = await Promise.all([
  import('./codex-launcher.mjs'),
  import('./win-spawn.mjs'),
  import('../setup/check-links.js'),
  import('../shared/config.mjs'),
  import('../shared/codex-home.mjs'),
  import('../shared/session-launcher.mjs'),
]);
const activeCodexHome = resolveCodexHome();

// Read the shared registry through the link setup already materialized, not a repo-relative
// path: claude_env_settings.json lives in the sync payload, which may sit outside the repo.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Prefer the link setup materializes; fall back to the repo-relative path so the launcher
// still works BEFORE the first setup run (where the old repo-relative resolution used to).
const envSettingsPath = ENV_SETTINGS_PATH;

// Throttle the link-health check: the links point into the sync payload's cloud folder, where
// a cold-cache `stat` per link costs 150-300 ms (measured). The check matters after a cloud
// sync-down or a pull, not on every TUI launch: a pull always runs it; otherwise at most daily.
const LINK_CHECK_STAMP = join(activeCodexHome, '.link-check');
const LINK_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
function isLinkCheckFresh() {
  try {
    return (Date.now() - statSync(LINK_CHECK_STAMP).mtimeMs) < LINK_CHECK_INTERVAL_MS;
  } catch {
    return false;
  }
}
function touchLinkCheckStamp() {
  try {
    writeFileSync(LINK_CHECK_STAMP, '');
  } catch {
    // best-effort
  }
}

// This repo wires Codex's link-health checkpoint into the launcher, not a Codex
// hook (Claude Code's side is scripts/hooks/setup-check-hook.js).
if (sync.pulled > 0 || !isLinkCheckFresh()) {
  try {
    const { repaired, warnings } = checkLinks();
    if (repaired.length) console.error(`[setup-check] re-linked: ${repaired.join(', ')}`);
    if (warnings.length) console.error(`[setup-check] needs manual setup: ${warnings.join('; ')} — fix: ${SETUP_FIX_CMD}`);
    touchLinkCheckStamp();
  } catch {
    // Link checking must never block a launch.
  }
}

// Ensure the bridge at this managed Codex entry point; plugin hooks are separate.
try {
  const { ensureDaemon } = await import('../bridge/ensure.mjs');
  await ensureDaemon();
} catch {
  // The bridge must never block a launch.
}

const argv = process.argv.slice(2);
const provider = argv[0] && !argv[0].startsWith('-') ? argv.shift() : '';
const { serveLocal, takeLocalModel, localInvocation } = await import('../shared/local-serve.mjs');
// `-l <model>` / `--local-model <model>`: a local provider's model; a bare `-l` lists them.
const localFlag = takeLocalModel(argv);
const extraArgs = argv;

const local = localInvocation(localFlag, (model) => buildCodexInvocation({
  provider: provider || null,
  extraArgs,
  envSettingsPath,
  model,
}));
if (local.listing !== undefined) { process.stdout.write(local.listing); process.exit(0); }
if (local.error) { console.error(`[codex] ${local.error}`); process.exit(1); }
const { env, args, error, notice, serve } = local.invocation;

if (error) {
  console.error(error);
  process.exit(1);
}
if (notice) console.error(`[codex] ${notice}`);

console.log(provider ? `[codex] Using provider: ${provider}` : '[codex] Using default Codex');

// A local provider's server starts on demand; codex compacts against the running server's context.
if (serve) {
  if (local.model) console.log(`[codex] Local model: ${local.model}${local.match === 'exact' ? '' : ` (${local.match})`}`);
  const served = await serveLocal(serve, { model: local.model });
  if (served.error) { console.error(`[codex] ${served.error}`); process.exit(1); }
  if (served.contextWindow) args.unshift('--config', `model_context_window=${served.contextWindow}`);
  // The chosen model lives in serve.toml, not the catalogue: give Codex a catalog entry for it.
  const at = args.findIndex((a) => a.startsWith('model_catalog_json='));
  if (local.model && at !== -1) {
    const { withModels } = await import('../setup/inject-codex-providers.mjs');
    const catalog = args[at].slice('model_catalog_json='.length);
    const text = existsSync(catalog) ? readFileSync(catalog, 'utf8') : '';
    const merged = withModels(text, [local.model]);
    if (merged !== text) {
      const localCatalog = join(dirname(catalog), 'models-local.json');
      writeFileSync(localCatalog, merged);
      args[at] = `model_catalog_json=${localCatalog}`;
    }
  }
}

// Codex runs through ai-lab's session launcher, which mints or inherits LAB_SESSION (session-launcher.mjs).
const session = sessionSpawn('codex', args, { log: (m) => console.error(`[codex] ${m}`) });
if (session.error) {
  console.error(`[codex] ${session.error}`);
  process.exit(1);
}
if (session.notice) console.error(`[codex] ${session.notice}`);
// Not `shell: true`: that concatenates args unescaped, so `cods exec "a prompt with spaces"`
// reached Codex as separate words. `prepareSpawn` quotes for us.
const launch = prepareSpawn(session.command, session.args, { env });
const child = spawn(launch.command, launch.args, { ...launch.options, env, stdio: 'inherit' });
child.on('exit', async (code) => {
  // A local provider's server stops with its last session (ai_lab.serve release).
  if (serve) (await import('../shared/local-serve.mjs')).releaseLocal(serve);
  process.exit(code ?? 0);
});
