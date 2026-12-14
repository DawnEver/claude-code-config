// consent-relay.mjs -- the session bridge's half of dev-lab's consent relay (dev_lab.ops.consent.relay, user
// ruling 2026-12-09): a grant waiting at READY is announced to this session's Topic, and a six-digit message from
// the machine's DECLARED user is handed to the grant as its code. The relay directory is dev-lab's fact, read
// through its door; this side only reads `waiting.json` and writes `code.json` ({code, at: epoch seconds}).
// Only a declared sender writes a code: an undeclared or relayed message never reaches the relay.
import fs from 'fs';
import path from 'path';
import { spawnSync } from '../../scripts/shared/child-process.mjs';
import { ownPython } from '../../scripts/shared/own-python.mjs';

/** dev-lab's door onto the relay directory: prints its absolute path. */
export const RELAY_DOOR = ['-m', 'dev_lab.ops.consent', 'relay'];
const WAITING = 'waiting.json';
const CODE = 'code.json';
const POLL_MS = 1000;

/** The relay directory, or null with why (a failed door means codes stay plain channel messages). */
export function readRelayDir({ python = ownPython(), run = spawnSync } = {}) {
  const res = run(python, RELAY_DOOR, { encoding: 'utf8', timeout: 30000, windowsHide: true });
  if (res.error || res.status !== 0) return { dir: null, why: `relay door failed: ${res.error?.message ?? (String(res.stderr || '').trim().split('\n').pop() || `exit ${res.status}`)}` };
  const dir = String(res.stdout || '').trim().split('\n').pop();
  return dir && path.isAbsolute(dir) ? { dir, why: null } : { dir: null, why: 'relay door printed no absolute path' };
}

/** A message that is a consent code: six digits and nothing else. */
export const isCode = (text) => /^\s*\d{6}\s*$/.test(String(text ?? ''));

/** Hand *code* to the relay, stamped *now* (ms); the grant takes it at READY or within its early hold. */
export function dropCode(dir, code, now = Date.now()) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${CODE}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify({ code: String(code).trim(), at: now / 1000 }));
  fs.renameSync(tmp, path.join(dir, CODE));
}

/** The Topic line for a waiting grant. */
export function waitingText(w, now = Date.now()) {
  const left = Math.max(0, Math.round(w.deadline - now / 1000));
  return `Consent code wanted: ${w.who} is READY for ${w.about || '(unnamed request)'} -- reply here with the six digits within ${left} s.`;
}

/**
 * Watch the relay for a waiting grant of THIS session (its `session` is this channel's id, or empty when the
 * grant could not tell) and `tell` the Topic once per wait. Returns a stop function; never throws.
 */
export function watchWaiting({ dir, sessionId, tell, every = POLL_MS, now = Date.now }) {
  let last = null;
  const tick = () => {
    let w;
    try { w = JSON.parse(fs.readFileSync(path.join(dir, WAITING), 'utf8')); } catch { return; }
    const key = `${w?.pid}:${w?.deadline}`;
    if (key === last || typeof w?.deadline !== 'number' || w.deadline * 1000 <= now()) return;
    if (w.session && w.session !== sessionId) return;
    last = key;
    Promise.resolve().then(() => tell(waitingText(w, now()))).catch(() => {});
  };
  const timer = setInterval(tick, every);
  timer.unref?.();
  tick();
  return () => clearInterval(timer);
}
