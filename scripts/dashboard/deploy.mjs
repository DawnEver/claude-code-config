#!/usr/bin/env node
// scripts/dashboard/deploy.mjs — operate the dashboard Worker (docs/dashboard.md).
// Dashboard membership lives in one place, the shared `bridge.dashboard` block of
// claude_env_settings.json: {url, botId, hosts: {machine: sha256}}. Everything the Worker
// knows is derived from it here. A host token never leaves the machine that owns it (the Worker
// keeps only its hash); the dashboard bot token goes only to the Worker, as a secret, to send alerts.
//
//   node scripts/dashboard/deploy.mjs host-token   join this host: mint its push token into this machine's
//                                                      local settings and its hash into the shared hosts
//                                                      map, then deploy (the Worker learns hosts only then)
//   node scripts/dashboard/deploy.mjs deploy       apply the usage store's pending migrations, upload DASHBOARD_CONFIG and DASHBOARD_BOT_TOKEN (the Worker
//                                                      sends alerts as the dashboard bot) and deploy to the url's domain
//                                                      (code alone also deploys from CI on push)
//   node scripts/dashboard/deploy.mjs usage-db     create the usage store (D1 `agents-usage`) if missing, bind it in
//                                                      wrangler.jsonc, apply its migrations (docs/usage.md)
//   node scripts/dashboard/deploy.mjs provider-backfill  once, after the deploy that applies migration 0007: resolve the
//                                                      provider of every turn stored as 'unknown' (turn-provider.mjs,
//                                                      this machine's provider cache) and write it (docs/usage.md "Provider")
//   node scripts/dashboard/deploy.mjs test-alert   send a `test` alert as the dashboard bot to every allowed user,
//                                                      through the Worker's own sender (notify.mjs), with this
//                                                      machine's bot token: does the alert chat reach you?
//   node scripts/dashboard/deploy.mjs set-menu     point the dashboard bot's menu button at the url and
//                                                      read it back; the bot token is this machine's local
//                                                      bridge.dashboard.botToken, never synced or printed

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from '../shared/child-process.mjs';
import { fileURLToPath } from 'url';
import { isMain } from '../shared/is-main.mjs';
import { prepareSpawn } from '../runtime/win-spawn.mjs';
import { readMachineName } from '../shared/machine.mjs';
import { providerResolver } from '../shared/turn-provider.mjs';
import { readMergedEnvSettings, LOCAL_ENV_SETTINGS_PATH } from '../shared/config.mjs';
import { writePrivateFile, bridgeAllowlist } from '../bridge/context.mjs';
import { ENV_SETTINGS_PATH } from '../shared/config.mjs';
import { newHostToken } from './auth.mjs';
import { parseDashboardConfig } from './api.mjs';
import { telegramNotifier } from './notify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * The Worker's DASHBOARD_CONFIG from the merged bridge config and the bridge's derived allowlist
 * (context.mjs bridgeAllowlist: the machine's channel declaration); throws on anything it cannot serve.
 */
export function dashboardConfigFrom(bridge, allowlist) {
  const g = bridge.dashboard ?? {};
  const url = new URL(g.url ?? 'missing:');
  if (url.protocol !== 'https:' || url.pathname !== '/') throw new Error('bridge.dashboard.url must be an https origin');
  if (!allowlist.allowedUserIds.length) throw new Error(`no allowed user, nobody could open the dashboard: ${allowlist.why}`);
  const config = { botId: g.botId, allowedUserIds: allowlist.allowedUserIds, hosts: g.hosts ?? {}, url: url.href,
    ...(g.offlineAlertSeconds ? { offlineAlertSeconds: g.offlineAlertSeconds } : {}), ...(g.offlineAlertExclude ? { offlineAlertExclude: g.offlineAlertExclude } : {}), ...(g.alertLang ? { alertLang: g.alertLang } : {}) };
  parseDashboardConfig(config);
  return { domain: url.hostname, config };
}

async function hostToken() {
  const machine = readMachineName();
  if (!machine) throw new Error('no machine name: run setup.js --machine <NAME>');
  const { token, hash } = await newHostToken();
  const local = fs.existsSync(LOCAL_ENV_SETTINGS_PATH) ? JSON.parse(fs.readFileSync(LOCAL_ENV_SETTINGS_PATH, 'utf8')) : {};
  local.bridge ??= {};
  local.bridge.dashboard = { ...local.bridge.dashboard, hostToken: token };
  const shared = JSON.parse(fs.readFileSync(ENV_SETTINGS_PATH, 'utf8'));
  if (!shared.bridge?.dashboard?.url) throw new Error('no shared bridge.dashboard.url: set up the dashboard first (docs/dashboard.md § Setup)');
  shared.bridge.dashboard.hosts = { ...shared.bridge.dashboard.hosts, [machine]: hash };
  fs.writeFileSync(ENV_SETTINGS_PATH, JSON.stringify(shared, null, 2) + '\n');
  writePrivateFile(LOCAL_ENV_SETTINGS_PATH, JSON.stringify(local, null, 2) + '\n');
  console.log(`${machine}: token in ${LOCAL_ENV_SETTINGS_PATH}, hash in the shared hosts`);
  deploy();
  console.log('the daemon picks the new token up within a minute');
}

const USAGE_DB = 'agents-usage';
const WRANGLER = path.join(HERE, 'wrangler.jsonc');

// No `shell: true`: it concatenates args unescaped (Node DEP0190). prepareSpawn quotes for npx.cmd.
function wrangler(args, opts = {}) {
  const run = prepareSpawn('npx', ['-y', 'wrangler@4', ...args]);
  return execFileSync(run.command, run.args, { encoding: 'utf8', ...run.options, ...opts });
}

/** wrangler.jsonc with the usage store bound to `id`: the binding's one definition. */
export function bindUsageDb(jsonc, id) {
  const binding = `"d1_databases": [{ "binding": "USAGE", "database_name": "${USAGE_DB}", "database_id": "${id}", "migrations_dir": "migrations" }]`;
  return /"d1_databases":.*$/m.test(jsonc) ? jsonc.replace(/"d1_databases":.*$/m, `${binding},`)
    : jsonc.replace(/("durable_objects":.*$)/m, `$1
  // The usage store (docs/usage.md): \`npm run dashboard -- usage-db\` creates and binds it.
  ${binding},`);
}

function usageDb() {
  const find = () => JSON.parse(wrangler(['d1', 'list', '--json'])).find((d) => d.name === USAGE_DB);
  let db = find();
  if (!db) { wrangler(['d1', 'create', USAGE_DB], { stdio: 'inherit' }); db = find(); }
  if (!db?.uuid) throw new Error(`could not create or find D1 ${USAGE_DB}`);
  fs.writeFileSync(WRANGLER, bindUsageDb(fs.readFileSync(WRANGLER, 'utf8'), db.uuid));
  wrangler(['d1', 'migrations', 'apply', USAGE_DB, '--remote', '--config', WRANGLER], { stdio: 'inherit' });
  console.log(`${USAGE_DB} (${db.uuid}) bound in wrangler.jsonc and migrated; deploy to serve it`);
}

const sqlText = (v) => `'${String(v).replace(/'/g, "''")}'`;

/**
 * The backfill's UPDATE statements for the stored (agent, model) pairs still 'unknown', by `resolve` (turn-provider.mjs):
 * a pair that resolves to 'unknown' again is left as it is. Each UPDATE moves its rows' usage_hours share (migration 0007).
 */
export const providerBackfillSql = (pairs, resolve) => pairs
  .map(({ agent, model }) => [agent, model, resolve({ agent, model })]).filter(([, , p]) => p !== 'unknown')
  .map(([agent, model, p]) => `UPDATE turns SET provider = ${sqlText(p)} WHERE provider = 'unknown' AND agent = ${sqlText(agent)} AND model = ${sqlText(model)};`)
  .join('\n');

function providerBackfill() {
  const resolve = providerResolver();
  // A refused catalogue would store every model as its agent's vendor, and nothing would revisit it.
  if (resolve.error) throw new Error(`provider-backfill needs the provider catalogue: ${resolve.error}`);
  const [{ results: pairs }] = JSON.parse(wrangler(['d1', 'execute', USAGE_DB, '--remote', '--json', '--config', WRANGLER,
    '--command', "SELECT DISTINCT agent, model FROM turns WHERE provider = 'unknown'"]));
  const sql = providerBackfillSql(pairs, resolve);
  if (!sql) return console.log(`no stored turn is 'unknown' with a resolvable provider (${pairs.length} pairs checked)`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-backfill-'));
  try {
    fs.writeFileSync(path.join(dir, 'backfill.sql'), sql);
    wrangler(['d1', 'execute', USAGE_DB, '--remote', '--config', WRANGLER, '--file', path.join(dir, 'backfill.sql')], { stdio: 'inherit' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log(`provider resolved for ${sql.split('\n').length} of ${pairs.length} (agent, model) pairs`);
}

/**
 * The wrangler calls of one deploy, in order: the usage store's pending migrations first, as the CI
 * deploy does, so code that reads a new table never goes live before the table exists (a hand deploy
 * once skipped them and the Usage tab answered 500 for every viewer). Applying none is a no-op.
 */
export function deployCalls({ domain, secrets, tag }) {
  return [
    ['d1', 'migrations', 'apply', USAGE_DB, '--remote', '--config', WRANGLER],
    ['deploy', '--config', WRANGLER, '--domain', domain, '--secrets-file', secrets, '--tag', tag],
  ];
}

function deploy() {
  const bridge = readMergedEnvSettings({ sharedPath: ENV_SETTINGS_PATH })?.bridge ?? {};
  const { domain, config } = dashboardConfigFrom(bridge, bridgeAllowlist());
  // The Worker sends every alert as the dashboard bot. A machine holding its token uploads it (a
  // rotated token reaches the Worker this way); any other deploys without it and the Worker keeps
  // the one uploaded before, since a deploy leaves secrets it does not name in place.
  const token = localBotToken();
  if (token) menuRequest(bridge.dashboard, token);   // throws unless the token is the shared botId's
  else console.warn('no local bridge.dashboard.botToken: the Worker keeps its DASHBOARD_BOT_TOKEN (alerts are logged, not sent, until one machine with the token deploys once)');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-deploy-'));
  const secrets = path.join(dir, 'secrets.json');
  try {
    writePrivateFile(secrets, JSON.stringify({ DASHBOARD_CONFIG: JSON.stringify(config), ...(token ? { DASHBOARD_BOT_TOKEN: token } : {}) }));
    for (const call of deployCalls({ domain, secrets, tag: commitTag() })) wrangler(call, { stdio: 'inherit' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log(`deployed to https://${domain}/ (hosts: ${Object.keys(config.hosts).join(', ') || 'none'})`);
}

/** The deployed version's tag: the git commit, `+` when the tree has uncommitted changes. */
function commitTag() {
  const git = (...a) => execFileSync('git', ['-C', HERE, ...a], { encoding: 'utf8' }).trim();
  try { return `${git('rev-parse', '--short', 'HEAD')}${git('status', '--porcelain', '--', '.') ? '+' : ''}`; } catch { return ''; }
}

/** One `test` alert through notify.mjs, the code the Worker sends every alert with. */
async function testAlert() {
  const bridge = readMergedEnvSettings({ sharedPath: ENV_SETTINGS_PATH })?.bridge ?? {};
  const { config } = dashboardConfigFrom(bridge, bridgeAllowlist());
  const token = localBotToken();
  menuRequest(bridge.dashboard, token);   // throws without this machine's token for botId
  const { alertLang } = parseDashboardConfig(config);
  const reached = await telegramNotifier({ token, chatIds: config.allowedUserIds, lang: alertLang, log: (m) => console.error(m) })
    ({ kind: 'test', from: readMachineName() });
  console.log(`test alert reached ${reached.length} of ${config.allowedUserIds.length} allowed users`);
  if (reached.length < config.allowedUserIds.length) process.exitCode = 1;
}

/** The dashboard bot token: machine-local layer only, like every other secret here. */
function localBotToken() {
  try { return JSON.parse(fs.readFileSync(LOCAL_ENV_SETTINGS_PATH, 'utf8')).bridge?.dashboard?.botToken ?? null; } catch { return null; }
}

/** The setChatMenuButton call for `g` (shared bridge.dashboard) with `token`; throws when they do not belong together. */
export function menuRequest(g, token) {
  if (typeof token !== 'string' || !/^\d+:[\w-]{30,}$/.test(token)) throw new Error('no bridge.dashboard.botToken in the local settings (the dashboard bot token from @BotFather)');
  if (String(g.botId) !== token.split(':')[0]) throw new Error('the local bridge.dashboard.botToken is not the bot of the shared bridge.dashboard.botId');
  if (!/^https:\/\/[^/]+$/.test(String(g.url).replace(/\/$/, ''))) throw new Error('bridge.dashboard.url must be an https origin');
  return { menu_button: { type: 'web_app', text: 'Dashboard', web_app: { url: g.url } } };
}

async function setMenu() {
  const g = readMergedEnvSettings({ sharedPath: ENV_SETTINGS_PATH })?.bridge?.dashboard ?? {};
  const token = localBotToken();
  const call = async (method, body) => {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    const out = await res.json();
    if (!out.ok) throw new Error(`${method}: ${out.description}`);   // Telegram's description never echoes the token
    return out.result;
  };
  await call('setChatMenuButton', menuRequest(g, token));
  const now = await call('getChatMenuButton');
  // Telegram normalizes the URL (a trailing slash), so compare what the URLs mean.
  if (!now?.web_app?.url || new URL(now.web_app.url).href !== new URL(g.url).href) throw new Error(`menu button reads back ${now?.web_app?.url ?? now?.type}, not ${g.url}`);
  console.log(`menu button "${now.text}" -> ${now.web_app.url} (read back)`);
}

export async function main([cmd] = process.argv.slice(2)) {
  if (cmd === 'host-token') return hostToken();
  if (cmd === 'deploy') return deploy();
  if (cmd === 'set-menu') return setMenu();
  if (cmd === 'test-alert') return testAlert();
  if (cmd === 'usage-db') return usageDb();
  if (cmd === 'provider-backfill') return providerBackfill();
  throw new Error('usage: deploy.mjs host-token | deploy | usage-db | provider-backfill | set-menu | test-alert');
}

// exitCode, not exit(): exiting with fetch sockets still open trips a libuv assertion on Windows.
if (isMain(import.meta.url)) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
