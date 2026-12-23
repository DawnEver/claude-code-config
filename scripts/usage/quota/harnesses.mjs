// scripts/usage/quota/harnesses.mjs -- the harnesses' own local facts: who is logged in, and where Antigravity's
// quota probe runs.
//   - Claude: a config dir's `.claude.json` `oauthAccount` (the base dir `~/.claude` keeps it in the home).
//   - Antigravity (agy): its login from its own log (`applyAuthResult: email=`), and its zero-token quota probe
//     `agy -p /quota --output-format json` (`num_turns: 0`). WHERE agy is installed is ai-lab's
//     (`ai_lab.agents.locate`), asked under cc-config's own interpreter (own-python.mjs).

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from '../../shared/child-process.mjs';
import { ownPython } from '../../shared/own-python.mjs';
import { isObj } from './series.mjs';

/** agy's own state dir (cli.log, log/, brain/). */
export const AGY_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const LOG_TAIL = 512 * 1024;
const EMAIL = /applyAuthResult: email=([^\s,]+@[^\s,]+)/g;
const PROBE_TIMEOUT_MS = 20_000;

const real = (p) => {
  let r;
  try { r = fs.realpathSync.native(p); } catch { r = path.resolve(p); }
  return process.platform === 'win32' ? r.toLowerCase() : r;
};

/** A Claude config dir's login {email, org, orgUuid, tier}, or null when not on a subscription. */
export function claudeAccount(configDir, home = os.homedir()) {
  const base = real(configDir) === real(path.join(home, '.claude'));
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(base ? home : configDir, '.claude.json'), 'utf8')); } catch { return null; }
  const a = isObj(raw) ? raw.oauthAccount : null;
  if (!isObj(a) || !a.emailAddress) return null;
  return { email: a.emailAddress, org: a.organizationName ?? null, orgUuid: a.organizationUuid ?? null, tier: a.seatTier ?? null };
}

function tailEmail(file) {
  let tail;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, LOG_TAIL));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      tail = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  const found = [...tail.matchAll(EMAIL)];
  return found.length ? found.at(-1)[1] : null;
}

/** The login agy last applied: `cli.log`, else the newest five `log/cli-*.log`. */
export function agyEmail(agyDir = AGY_DIR) {
  const email = tailEmail(path.join(agyDir, 'cli.log'));
  if (email) return email;
  let logs;
  try {
    const dir = path.join(agyDir, 'log');
    logs = fs.readdirSync(dir).filter((n) => n.startsWith('cli-') && n.endsWith('.log')).map((n) => path.join(dir, n))
      .map((p) => [p, fs.statSync(p).mtimeMs]).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([p]) => p);
  } catch { return null; }
  for (const log of logs) {
    const e = tailEmail(log);
    if (e) return e;
  }
  return null;
}

const LOCATE = 'import json, sys\nfrom ai_lab.agents import AgentNotFound, locate\ntry:\n    print(json.dumps({"path": str(locate(sys.argv[1]))}))\nexcept AgentNotFound as e:\n    print(json.dumps({"error": str(e)}))';

/** ai-lab's answer to where agent `name` is: {path} or {error} (its AgentNotFound, or why ai-lab could not answer). */
export function locateAgent(name, { python = ownPython(), run = spawnSync } = {}) {
  const r = run(python, ['-c', LOCATE, name], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  try {
    const v = JSON.parse(String(r.stdout ?? '').trim().split(/\r?\n/).at(-1));
    if (isObj(v) && (v.path || v.error)) return v;
  } catch { /* named below */ }
  const why = r.error?.message ?? String(r.stderr || r.stdout || '').trim().split(/\r?\n/).at(-1);
  return { error: `ai-lab could not locate ${name} (${python} -c ai_lab.agents.locate: ${String(why).slice(0, 160)})` };
}

const quoteArg = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

/** Run agy's quota probe: its JSON, or {error: {cause, door}} naming why it failed. */
export function probeAgy(agy, { run = spawnSync } = {}) {
  const args = ['-p', '/quota', '--output-format', 'json'];
  const env = { ...process.env, CC_CONFIG_AGY_SMOKE: '1', CC_CONFIG_AGY_QUOTA_POLL: '1' };
  const opts = { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, windowsHide: true, env };
  const done = path.extname(agy).toLowerCase() === '.cmd'
    ? run('cmd.exe', ['/d', '/s', '/c', `"${[agy, ...args].map(quoteArg).join(' ')}"`], { ...opts, windowsVerbatimArguments: true })
    : run(agy, args, opts);
  const door = `run \`${agy} -p /quota\` by hand to see why`;
  if (done.error) return { error: { cause: `agy /quota failed: ${String(done.error.message).split(/\r?\n/)[0].slice(0, 160)}`, door } };
  if (done.status) {
    const first = String(done.stderr || done.stdout || '').trim().split(/\r?\n/)[0] ?? '';
    return { error: { cause: `agy /quota exited ${done.status}: ${first.slice(0, 160)}`, door } };
  }
  let parsed = null;
  try { parsed = JSON.parse(String(done.stdout ?? '').trim()); } catch { /* no JSON */ }
  if (!isObj(parsed)) return { error: { cause: 'agy /quota printed no JSON object', door: 'update agy: `--output-format json` is its measured contract' } };
  return parsed;
}
