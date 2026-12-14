#!/usr/bin/env node
// cc.js — Claude Code provider launcher.
//
// Thin spawn wrapper around `cc-launcher.mjs` (the pure env+args projection).
// Providers: ai-lab's catalogue via the provider cache, projection rules in
// `claude_env_settings.json` `providers.<name>`, the key from the git credential store.
// Run `node scripts/setup/setup.js` to install the `ccc` / `ccds` wrappers;
// those wrappers exec this script with the provider name.

import { homedir } from 'os';
import { join } from 'path';
import { syncBeforeLaunch } from './startup-sync.mjs';

// Synchronize before importing repo-owned implementation modules: git may
// replace them during a fast-forward. The host must launch with the new config,
// not a module graph cached before the update.
// Same 60 s lease as codex.js: a quick relaunch does not fetch again.
const sync = syncBeforeLaunch({ stampFile: join(homedir(), '.claude', '.harness-startup-sync') });
if (sync.notice) console.error(sync.notice);
process.env.CC_CONFIG_STARTUP_SYNCED = '1';
const [{ buildClaudeInvocation }, { prepareSpawn }, { applyGlobalDefaults }, { accountFile, configDir },
  { channelServerPath, ensureChannelServer }, { readBridgeConfig }, { ENV_SETTINGS_PATH }, { sessionSpawn }, { RUNTIME_CHECKOUT_DIR }, { serveLocal, takeLocalModel, localInvocation, localNotice }, { spawn }] = await Promise.all([
  import('./cc-launcher.mjs'),
  import('./win-spawn.mjs'),
  import('../shared/claude-defaults.mjs'),
  import('../shared/seats.mjs'),
  import('../shared/channel-server.mjs'),
  import('../bridge/context.mjs'),
  import('../shared/config.mjs'),
  import('../shared/session-launcher.mjs'),
  import('../bridge/runtime-paths.mjs'),
  import('../shared/local-serve.mjs'),
  import('../shared/child-process.mjs'),
]);

// Read the shared registry through the link setup already materialized, not a repo-relative
// path: claude_env_settings.json lives in the sync payload, which may sit outside the repo.
// `~/.claude/claude_env_settings.json` is the per-host indirection that exists for exactly
// this — the same convention as ~/.claude/system-prompt.

// Prefer the link setup materializes; fall back to the repo-relative path so the launcher
// still works BEFORE the first setup run (where the old repo-relative resolution used to).
const envSettingsPath = ENV_SETTINGS_PATH;

const argv = process.argv.slice(2);
const provider = argv[0] && !argv[0].startsWith('-') ? argv.shift() : '';
// `--seat <alias>` / `-s <alias>`: run as that Claude seat (scripts/shared/seats.mjs); claude
// has neither flag.
const seatAt = argv.findIndex((a) => a === '--seat' || a === '-s');
const seat = seatAt === -1 ? null : argv.splice(seatAt, 2)[1] ?? '';
// `-l <model>` / `--local-model <model>`: a local provider's model (local-serve.mjs); a bare `-l` lists them.
const localFlag = takeLocalModel(argv);
const extraArgs = argv;

const local = localInvocation(localFlag, (model) => buildClaudeInvocation({
  provider: provider || null,
  extraArgs,
  envSettingsPath,
  seat,
  model,
}));
if (local.listing !== undefined) { process.stdout.write(local.listing); process.exit(0); }
if (local.error) { console.error(`[cc] ${local.error}`); process.exit(1); }
const { env, args, error, seat: resolvedSeat, seatMatch, notice, serve } = local.invocation;

if (error) {
  console.error(error);
  process.exit(1);
}

// Anything short of the exact alias says what it resolved to, before the session starts.
if (seatMatch && (seatMatch !== 'exact' || resolvedSeat !== seat)) console.log(`[cc] seat "${seat}" matched ${resolvedSeat} (${seatMatch})`);
console.log(provider ? `[cc] Using provider: ${provider}` : `[cc] Using Claude (official subscription${resolvedSeat ? `, seat ${resolvedSeat}` : ''})`);

if (notice) console.log(notice);

// A local provider's server is started on demand by ai-lab (its serve.toml); its refusal names the remedy.
if (serve) {
  for (const line of localNotice(local, 'ccla')) console.log(`[cc] ${line}`);
  const served = await serveLocal(serve, { model: local.model });
  if (served.error) { console.error(`[cc] ${served.error}`); process.exit(1); }
}

// Best-effort: a UI preference must never block a launch.
try { applyGlobalDefaults(accountFile(configDir(env))); } catch { /* ignore */ }
// The bridge channel's MCP registration can vanish with a recreated `.claude.json`, and the
// session would then run unbridged without a word. Best-effort, like the line above.
// The server lives in the runtime worktree, which only setup used to place: a host that had not
// re-run setup registered a file that did not exist, and every session after it (a /fork too)
// started no channel and never had a Topic (2026-12-01). So a launch places a missing worktree.
try {
  const bridge = readBridgeConfig();
  if (bridge.botToken || bridge.dashboard) {
    const { existsSync } = await import('fs');
    const server = channelServerPath(RUNTIME_CHECKOUT_DIR);
    if (!existsSync(server)) {
      const { placeRuntime } = await import('../bridge/runtime-checkout.mjs');
      const { fileURLToPath } = await import('url');
      if (!placeRuntime({ checkout: fileURLToPath(new URL('../..', import.meta.url)), runtime: RUNTIME_CHECKOUT_DIR })) {
        console.error(`[cc] Could not place the bridge runtime worktree at ${RUNTIME_CHECKOUT_DIR}; this session has no Telegram Topic. Run: node ~/.claude/scripts/setup/setup.js`);
      }
    }
    if (ensureChannelServer(accountFile(configDir(env)), server)) console.log('[cc] Registered the session-bridge channel server for this config dir');
  }
} catch { /* ignore */ }

// Claude runs through ai-lab's session launcher, which mints or inherits LAB_SESSION (session-launcher.mjs).
const session = sessionSpawn('claude', args, { log: (m) => console.error(`[cc] ${m}`) });
if (session.error) {
  console.error(`[cc] ${session.error}`);
  process.exit(1);
}
if (session.notice) console.error(`[cc] ${session.notice}`);
// Not `shell: true`: that concatenates args unescaped, so any argument containing a space
// or a cmd metacharacter is mangled. `prepareSpawn` quotes for us.
const launch = prepareSpawn(session.command, session.args, { env });
const child = spawn(launch.command, launch.args, { ...launch.options, env, stdio: 'inherit' });
child.on('exit', async (code) => {
  // A local provider's server stops with its last session (ai_lab.serve release).
  if (serve) (await import('../shared/local-serve.mjs')).releaseLocal(serve);
  process.exit(code ?? 0);
});
