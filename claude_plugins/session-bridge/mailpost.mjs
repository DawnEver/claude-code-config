// mailpost.mjs -- the session bridge's half of dev-lab's mailpost (dev_lab.dev.mailpost, toolchain D298): a message
// to another seat is handed to this machine's resident hearer, which posts it on the mail server and answers its id.
// This process already runs, so a send starts no interpreter: about 0.15 s instead of the CLI's 0.5 to 2 s.
//
// ONE SIDE HOLDS A MESSAGE AT ANY TIME: `<id>.out` is taken by renaming it, by the hearer to post it or by this side to
// take it back, and a rename has one winner. A message taken and never answered may have arrived: it is said, never
// sent again. The spool is dev-lab's fact, read through its door.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnSync } from '../../scripts/shared/child-process.mjs';
import { ownPython } from '../../scripts/shared/own-python.mjs';

/** dev-lab's door onto the spool: prints its absolute path. */
export const SPOOL_DOOR = ['-m', 'dev_lab.dev.mailpost'];
/** What a session uses when this tool cannot hand a message over. */
export const CLI_DOOR = 'python -m dev_lab.dev.mail send <seat|session> --body-file <path> --from <seat>';
const LIVE_MS = 5000;
const TAKE_MS = 2000;
const ANSWER_MS = 30000;
const LOOK_MS = 10;

/** The spool directory, or null with why. */
export function readSpoolDir({ python = ownPython(), run = spawnSync } = {}) {
  const res = run(python, SPOOL_DOOR, { encoding: 'utf8', timeout: 30000, windowsHide: true });
  if (res.error || res.status !== 0) return { dir: null, why: `mailpost door failed: ${res.error?.message ?? (String(res.stderr || '').trim().split('\n').pop() || `exit ${res.status}`)}` };
  const dir = String(res.stdout || '').trim().split('\n').pop();
  return dir && path.isAbsolute(dir) ? { dir, why: null } : { dir: null, why: 'mailpost door printed no absolute path' };
}

const text = (value, name, needed) => {
  if (value === undefined && !needed) return '';
  if (typeof value !== 'string' || (needed && !value.trim())) throw new Error(`${name} must be text`);
  return value;
};

/** The row the hearer posts, checked: {to, body, sender, harness, reply_to, session}. */
export function messageOf(args = {}, session = '') {
  const row = { to: text(args.to, 'to', true).trim(), body: text(args.body, 'body', true),
    sender: text(args.from, 'from', true).trim(), harness: 'claude', reply_to: text(args.reply_to, 'reply_to', false).trim(), session };
  if (row.reply_to && !/^c?\d+$/.test(row.reply_to)) throw new Error('reply_to must be a message id, as c850');
  return row;
}

const rename = (from, to) => { try { fs.renameSync(from, to); return true; } catch { return false; } };
const age = (file, now) => { try { return Math.abs(now - fs.statSync(file).mtimeMs); } catch { return Infinity; } };

/** Hand *row* over; the message id. Throws with the cause; `e.uncertain` when it may have been posted. */
export async function handOver(dir, row, { takeMs = TAKE_MS, answerMs = ANSWER_MS } = {}) {
  if (age(path.join(dir, 'live'), Date.now()) > LIVE_MS) throw new Error(`no live hearer on this machine takes mail -- use: ${CLI_DOOR}`);
  const base = path.join(dir, crypto.randomBytes(16).toString('hex'));
  fs.writeFileSync(`${base}.tmp`, JSON.stringify(row));
  fs.renameSync(`${base}.tmp`, `${base}.out`);
  const started = Date.now();
  while (!fs.existsSync(`${base}.ans`)) {
    const waited = Date.now() - started;
    if (waited > takeMs && rename(`${base}.out`, `${base}.back`)) {
      fs.unlinkSync(`${base}.back`);
      throw new Error(`the hearer did not take the message -- use: ${CLI_DOOR}`);
    }
    if (waited > answerMs) {
      throw Object.assign(new Error('the hearer took the message and gave no answer: it may have been posted; `mail inbox --seat <to> --again` shows it'), { uncertain: true });
    }
    await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
  }
  const answer = JSON.parse(fs.readFileSync(`${base}.ans`, 'utf8'));
  fs.unlinkSync(`${base}.ans`);
  if (answer.id) return String(answer.id);
  throw new Error(answer.refused ? `the mail server refused it: ${answer.refused}` : `the mail server is unreachable (${answer.unreachable}) -- use: ${CLI_DOOR}`);
}
