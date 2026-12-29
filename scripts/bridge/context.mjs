// scripts/bridge/context.mjs — what the bridge needs to know about this machine and a
// session's working tree. Everything is read through ~/.claude links, never a machine path
// (docs/sync-architecture.md §2) — the one write is the exception, see applyConfigChange: bridge config is the `bridge` block of the shared
// claude_env_settings.json with the machine-local claude_env_settings.local.json merged on
// top, and secrets (bot token) exist only in the local layer. The sender allowlist is the
// machine's channel declaration (bridgeAllowlist), never a settings key.

import fs from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from '../shared/child-process.mjs';
import { forgeSources } from './forges.mjs';
import { hpcConfig } from './hpc.mjs';
import { landingConfig } from './landing.mjs';
import { RUNTIME_CHECKOUT_DIR } from './runtime-paths.mjs';
import { repoKey } from '../shared/repo-key.mjs';
import { readMergedEnvSettings, ENV_SETTINGS_PATH, LOCAL_ENV_SETTINGS_PATH } from '../shared/config.mjs';
import { CONFIG_KEYS, parseConfigChange } from '../shared/dashboard-schema.mjs';
import { resolveSyncDir } from '../shared/sync-dir.mjs';
import { declaredAllowlist, readChannelDeclaration } from '../shared/channel-declaration.mjs';

/**
 * Fingerprint of what a daemon reads once at startup: the normalized bridge settings and the
 * declared sender allowlist (hosts-config, bridgeAllowlist). A daemon is stale once either changes,
 * so a newly declared channel hands it over like a settings edit.
 */
export function bridgeConfigRevision(config = readBridgeConfig(), allowedUserIds = bridgeAllowlist().allowedUserIds) {
  return createHash('sha256').update(JSON.stringify({ config, allowedUserIds })).digest('hex');
}

const SOURCE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** The service uses the detached runtime; ensure.mjs can start its own checkout instead. Never persist a path. */
export function bridgeStartupSource(repoRoot = SOURCE_ROOT, runtimeRoot = RUNTIME_CHECKOUT_DIR) {
  const detached = fs.existsSync(runtimeRoot) && path.relative(fs.realpathSync(repoRoot), fs.realpathSync(runtimeRoot)) === '';
  return { sourceKind: detached ? 'runtime' : 'control', sourceRevision: bridgeSourceRevision(repoRoot) };
}

/** Source-only daemon fingerprint; not config, host binary or channel process identity. */
export function bridgeSourceRevision(repoRoot = SOURCE_ROOT) {
  const hash = createHash('sha256');
  for (const dir of ['scripts/bridge', 'scripts/shared']) {
    for (const name of fs.readdirSync(path.join(repoRoot, dir)).filter((n) => n.endsWith('.mjs') && !n.endsWith('.test.mjs')).sort()) {
      hash.update(`${dir}/${name}\0`);
      hash.update(fs.readFileSync(path.join(repoRoot, dir, name)));
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

/**
 * The single source for the bridge's tunable defaults (0 = never for both).
 * codexSources: the Codex SessionSource kinds bridged as main sessions — a string source
 * (`cli`, `vscode`, `exec`, `appServer`, `unknown`) or an object source's key (`custom`,
 * `subAgent`).
 */
export const BRIDGE_DEFAULTS = { idleCloseMinutes: 30, deleteClosedAfterHours: 24, codexSources: ['cli', 'vscode'] };

const nonNegative = (v, dflt) => (typeof v === 'number' && v >= 0 ? v : dflt);

/**
 * The configured API balance accounts (`bridge.balances: [{provider, label?, keyUsername?}]`, never a key), valid
 * ones only: ai-lab reads each (the quota tool forwards `read --balance` to `python -m ai_lab.usage`, docs/dashboard.md "Quota").
 */
export function balanceEntries(raw) {
  return (Array.isArray(raw) ? raw : []).filter((e) => typeof e?.provider === 'string')
    .map((e) => ({ provider: e.provider, label: typeof e.label === 'string' ? e.label : null,
      keyUsername: typeof e.keyUsername === 'string' ? e.keyUsername : null }));
}

/**
 * Normalized bridge config.
 * shared:  bridge.projects.<repo>.{chatId, projectInTitle?: 'always'|'main'|'never'}, bridge.fallbackChatId,
 *          bridge.idleCloseMinutes, bridge.deleteClosedAfterHours, bridge.codexSources,
 *          bridge.dashboard.{url, everySeconds?} (push to the dashboard; off without url + hostToken)
 * local:   bridge.botToken, bridge.approvalsFromTelegram, bridge.dashboard.hostToken,
 *          bridge.hpc.{command, everyHours?} (the HPC collector, scripts/bridge/hpc.mjs)
 *          bridge.landing.{command, everyMinutes?} (the landing collector, scripts/bridge/landing.mjs)
 * Either layer may set any key; local wins — except dashboard.hostToken, hpc and landing, local only.
 * The sender allowlist is not here: it is the machine's channel declaration (bridgeAllowlist).
 */
export function readBridgeConfig({ sharedPath = ENV_SETTINGS_PATH, localPath = LOCAL_ENV_SETTINGS_PATH } = {}) {
  const merged = readMergedEnvSettings({ sharedPath, localPath }) ?? {};
  const b = merged.bridge ?? {};
  const projects = {};
  for (const [name, p] of Object.entries(b.projects ?? {})) if (p?.chatId) projects[name] = { chatId: p.chatId,
    projectInTitle: ['main', 'never'].includes(p.projectInTitle) ? p.projectInTitle : 'always' };
  return {
    botToken: typeof b.botToken === 'string' && !/your-|^$/.test(b.botToken) ? b.botToken : null,
    approvalsFromTelegram: b.approvalsFromTelegram === true,
    fallbackChatId: b.fallbackChatId ?? null,
    idleCloseMinutes: nonNegative(b.idleCloseMinutes, BRIDGE_DEFAULTS.idleCloseMinutes),
    deleteClosedAfterHours: nonNegative(b.deleteClosedAfterHours, BRIDGE_DEFAULTS.deleteClosedAfterHours),
    codexSources: Array.isArray(b.codexSources) ? b.codexSources.filter((s) => typeof s === 'string') : BRIDGE_DEFAULTS.codexSources,
    ...dashboardConfig(b.dashboard, localBridge(localPath).dashboard?.hostToken),
    ...hpcCollector(localBridge(localPath).hpc),
    ...landingCollector(localBridge(localPath).landing),
    balances: balanceEntries(b.balances),
    forges: forgeSources(b.forges),
    projects,
  };
}

/**
 * The bridge's sender allowlist, derived from the machine's channel declaration (hosts-config
 * hosts/<machine>.toml [dev] channels) — its one source. Fails closed with a why naming the door;
 * a leftover bridge.allowedUserIds in either settings layer is never read, only named (`stale`).
 * -> {allowedUserIds, why, stale}
 */
export function bridgeAllowlist({ sharedPath = ENV_SETTINGS_PATH, localPath = LOCAL_ENV_SETTINGS_PATH, declaration = readChannelDeclaration() } = {}) {
  return declaredAllowlist({ declaration, bridge: readMergedEnvSettings({ sharedPath, localPath })?.bridge ?? {} });
}

/**
 * {hpc, hpcError}:the HPC collector (scripts/bridge/hpc.mjs), or null with the reason a declared
 * one is off. It runs a command, so it is read from the machine-local layer only: the synced file
 * (and so the dashboard, or another host) can never make a machine run one.
 */
function hpcCollector(raw) {
  try { return { hpc: hpcConfig(raw), hpcError: null }; } catch (e) { return { hpc: null, hpcError: e.message }; }
}

/** {landing, landingError}: the landing collector (scripts/bridge/landing.mjs); local layer only, like the HPC one. */
function landingCollector(raw) {
  try { return { landing: landingConfig(raw), landingError: null }; } catch (e) { return { landing: null, landingError: e.message }; }
}

function localBridge(localPath) {
  try { return JSON.parse(fs.readFileSync(localPath, 'utf8')).bridge ?? {}; } catch { return {}; }
}

/**
 * {dashboard, dashboardError}: the push config, or null with the reason a configured one
 * is off. The gateway serves at the root of its origin, https only except on loopback (local
 * development). The host token is a secret: read from the machine-local layer only, so one
 * written into the synced file is ignored.
 */
function dashboardConfig(g, hostToken) {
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

function git(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim() || null;
  } catch { return null; }
}

/** Repo name from an origin URL: `https://h/o/name.git` / `git@h:o/name.git` -> `name`. */
export function repoNameFromUrl(url) {
  const m = /([^/:\\]+?)(?:\.git)?\/?$/.exec(String(url ?? '').trim());
  return m ? m[1] : null;
}

/**
 * Project, branch and forge repo for a working tree. The project is the origin repo name (so every
 * worktree of one repo lands in one group), falling back to the top-level dir name.
 */
export function gitContext(cwd, { originUrl, branch } = {}) {
  if (!cwd) return { project: null, branch: branch ?? null, repo: null };
  const origin = originUrl ?? git(cwd, ['remote', 'get-url', 'origin']);
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  return {
    // The forge repository it belongs to (shared/repo-key.mjs): how the Code tab finds the session.
    repo: repoKey(origin),
    project: repoNameFromUrl(origin) ?? (top ? path.basename(top) : path.basename(cwd)),
    branch: branch ?? git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
  };
}

/** Write a file readable only by this user (0600 on POSIX; Windows inherits the profile ACL). */
export function writePrivateFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, content, { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const getPath = (obj, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);

/**
 * What this host tells the dashboard about its config: the effective value of every editable
 * key (dashboard-schema.mjs CONFIG_KEYS), which of them a machine-local value overrides (a
 * shared edit does not reach this host then), and the rest only as facts — on or off, a count —
 * never a token, an id or a chat.
 */
export function configSummary(config, { localPath = LOCAL_ENV_SETTINGS_PATH } = {}) {
  // Every CONFIG_KEYS key this host has a value for, read from the normalized config (`bridge.`
  // is its root); a `*` segment is each configured project.
  const keys = Object.keys(CONFIG_KEYS).flatMap((k) => (k.includes('*') ? Object.keys(config.projects).map((name) => k.replace('*', name)) : [k]));
  const editable = Object.fromEntries(keys.map((k) => [k, getPath({ bridge: config }, k)]).filter(([, v]) => v !== undefined));
  const local = readJson(localPath) ?? {};
  return { editable, localOverrides: Object.keys(editable).filter((k) => getPath(local, k) !== undefined),
    facts: { bridge: Boolean(config.botToken), allowedUsers: config.allowedUserIds?.length ?? 0, approvalsFromTelegram: config.approvalsFromTelegram,
      codexSources: config.codexSources, dashboardError: config.dashboardError ?? null } };
}

/**
 * Apply one dashboard-requested change to the shared settings, after validating it again here
 * (the host does not trust the gateway). Written to the sync dir's own copy, not through the
 * ~/.claude link: a cloud client can have detached that link (check-links.js healSyncLinks),
 * and an edit to a detached copy would never leave this host. In place, never a rename.
 * -> {ok: true} | {ok: false, error}
 */
export function applyConfigChange(change, { sharedPath = path.join(resolveSyncDir({ repoRoot: fileURLToPath(new URL('../../', import.meta.url)) }), 'claude_env_settings.json') } = {}) {
  const c = parseConfigChange(change);
  if (!c) return { ok: false, error: 'not an editable key or not a valid value' };
  const settings = readJson(sharedPath);
  if (!settings) return { ok: false, error: 'shared settings unreadable' };
  const parts = c.key.split('.');
  if (parts[1] === 'projects' && !settings.bridge?.projects?.[parts[2]]) return { ok: false, error: `no project ${parts[2]}` };
  let o = settings;
  for (const k of parts.slice(0, -1)) o = (o[k] && typeof o[k] === 'object') ? o[k] : (o[k] = {});
  o[parts.at(-1)] = c.value;
  try { fs.writeFileSync(sharedPath, JSON.stringify(settings, null, 2) + '\n'); } catch (e) { return { ok: false, error: e.code ?? 'write failed' }; }
  return { ok: true };
}
