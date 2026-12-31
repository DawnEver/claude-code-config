// scripts/shared/config.mjs — two-layer provider config read (shared + machine-local).
//
// claude_env_settings.json rides the SYNC PAYLOAD (see docs/sync-architecture.md §3), not
// the repo, so every machine sees the same blocks. Machine-local values (the bridge bot token)
// live in `~/.claude/claude_env_settings.local.json`, a REAL machine-local dir (setup.js only
// junctions specific children into the repo; the directory itself is per-machine and never
// synced). This helper reads the shared file and deep-merges the local one on top (override
// wins). API keys are in neither: they live in the git credential store (docs/providers.md).
//
// The fabric plugin implements the same convention for its own consumers
// (cc-market/fabric/engine/providers.mjs `readRegistry`). Keep the two in step.

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import os from 'os';

// The shared settings, read through the ~/.claude link setup maintains (it resolves the sync dir).
export const ENV_SETTINGS_PATH = join(os.homedir(), '.claude', 'claude_env_settings.json');
// Machine-local secrets file, next to it.
export const LOCAL_ENV_SETTINGS_PATH = join(os.homedir(), '.claude', 'claude_env_settings.local.json');

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Override-wins deep merge: plain objects recurse key-by-key; every other value (scalars,
// arrays) is replaced wholesale by the override. The local file's shape mirrors the shared
// registry, so this is safe for providers.<name> blocks and the fabric block alike.
export function deepMerge(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    out[key] = isPlainObject(value) && isPlainObject(base?.[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}

/**
 * Read the provider registry with the machine-local overlay applied.
 * `sharedPath` is the synced claude_env_settings.json; `localPath` defaults to the
 * machine-local ~/.claude/claude_env_settings.local.json. Returns null when the shared
 * file is missing so callers keep their own error handling.
 */
export function readMergedEnvSettings({ sharedPath, localPath = LOCAL_ENV_SETTINGS_PATH } = {}) {
  if (!sharedPath || !existsSync(sharedPath)) return null;
  const shared = JSON.parse(readFileSync(sharedPath, 'utf8'));
  if (existsSync(localPath)) {
    return deepMerge(shared, JSON.parse(readFileSync(localPath, 'utf8')));
  }
  return shared;
}

/**
 * {dashboard, dashboardError}: the push config, or null with the reason a configured one
 * is off. The gateway serves at the root of its origin, https only except on loopback (local
 * development). The host token is a secret: read from the machine-local layer only, so one
 * written into the synced file is ignored.
 */
export function dashboardConfig(g, hostToken) {
  const off = (dashboardError) => ({ dashboard: null, dashboardError });
  if (g === undefined && hostToken === undefined) return off(null);
  if (typeof hostToken !== 'string' || !hostToken) return off('no bridge.dashboard.hostToken in the local settings');
  let url;
  try { url = new URL(g?.url); } catch { return off('bridge.dashboard.url missing or not a URL'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return off('bridge.dashboard.url must be https (http only on loopback)');
  if (url.pathname !== '/' || url.search) return off('bridge.dashboard.url must be an origin: the gateway serves at its root');
  const every = g.everySeconds ?? 15;
  if (!(every >= 5 && every <= 3600)) return off('bridge.dashboard.everySeconds must be 5..3600');
  return { dashboard: { url: url.origin, hostToken, everySeconds: every }, dashboardError: null };
}

/**
 * Whether this host records quota at all: only the dashboard reads the series, so a host
 * without a configured dashboard (bridge.dashboard, docs/dashboard.md) records nothing.
 */
export function recordsQuota({ sharedPath = ENV_SETTINGS_PATH, localPath = LOCAL_ENV_SETTINGS_PATH } = {}) {
  try {
    const merged = readMergedEnvSettings({ sharedPath, localPath }) ?? {};
    const local = existsSync(localPath) ? JSON.parse(readFileSync(localPath, 'utf8')).bridge ?? {} : {};
    return dashboardConfig(merged.bridge?.dashboard, local.dashboard?.hostToken).dashboard !== null;
  } catch { return false; }
}
