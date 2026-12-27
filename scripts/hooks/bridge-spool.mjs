// scripts/hooks/bridge-spool.mjs — the mirror calls the bridge daemon has not taken yet (docs/bridge.md "The spool").
//
// WHAT MUST ARRIVE ARRIVES (user rulings): a prompt, a final and a notice that asks for the human
// (an approval, an input) leave only once the daemon ROUTED and acked them (`ok: true`, not
// `routed: false`), or acked them as a nested session's. No age or count eviction, no timed drop. One
// the daemon refuses, one whose claude process exited unrouted (its channel can never come back)
// and a torn line go to the held file: kept, and counted by doctor.
// ACTIVITY MAY EXPIRE (user ruling 2026-12-26: 96,533 waiting calls, 94 % of them activity): a bare
// state is superseded by the next hook and never kept; of a task only what the board
// (activity-board.mjs, which lists RUNNING tasks) still needs is kept -- see keepTask.
//
// One directory per session, so what waits for one costs the others nothing:
//   <root>/spool/<session>/log.jsonl   what must arrive, append only (hooks: one write per call, O_APPEND)
//   <root>/spool/<session>/sent.<offset>.<pid>.<waits>   empty; its NAME is what the sender knows: the bytes
//                                      delivered, the session's claude process, why it waits
//   <root>/spool/<session>/tasks/      one small file per task the board does not know the state of
// The position is a name because it moves at every delivery and is asked for by every hook: a rename
// is atomic and takes 0.6 ms where opening a file takes 25 under an endpoint scanner (measured 2026-12-27).
// NOTHING IS READ OR WRITTEN WHOLE: a hook appends, the sender reads the line at the offset. (One
// file for all sessions, read and rewritten at every new line, held the sender at 600 MB.)

import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { isAlive } from '../shared/owner-lock.mjs';
import { jsonlBatches } from '../shared/jsonl-reader.mjs';
import { BRIDGE_RUNTIME_DIR, SPOOL_NAMES } from '../bridge/runtime-paths.mjs';

/** A sender renews its lease every loop; one older than this died. */
export const LEASE_STALE_MS = 30_000;
const SENDER_LIFETIME_MS = 10 * 60000;   // then any next hook that finds the spool pending starts another
const SENDER_LINGER_MS = 3000;           // an idle sender waits this long for the next call
const RETRY_MAX_MS = 5000;
const TORN_MS = 5000;                    // a last line without its newline this long after its write is torn
const LINE_BYTES = 4096;                 // the first read for a line; a longer line doubles it
const DONE_QUIET_MS = 60_000;            // a hook outlives its claude process by seconds at most
const DONE_UNKNOWN_MS = 24 * 3600000;    // a session that named no process: done when quiet this long
// The daemon's definite refusals (JSON-RPC invalid params, unknown method): retrying cannot help,
// so the entry is held. Every other answer -- none, a hang, unauthorized (a token rotating with a
// restart), a result without ok -- is no ack: retried.
const REFUSED = new Set([-32602, -32601]);

const at = (root, name) => path.join(root, SPOOL_NAMES[name]);
const hashOf = (id) => createHash('sha1').update(String(id ?? '')).digest('hex').slice(0, 16);
const dirOf = (root, sessionId) => path.join(at(root, 'dir'), hashOf(sessionId));
const logOf = (dir) => path.join(dir, 'log.jsonl');
const tasksOf = (dir) => path.join(dir, 'tasks');
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const names = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const statOf = (file) => fs.statSync(file, { throwIfNoEntry: false });

const mustArrive = (call) => call.kind !== 'activity' || Boolean(call.text);

// ── What a hook does ──

/**
 * A task's newest fact, if the board needs it. A start and its end that both wait cancel out: the
 * board shows running tasks only. An end alone stays (the board knows the task and must stop
 * showing it), a start alone stays. So what waits is bounded by the tasks that are open.
 */
function keepTask(dir, entry) {
  const { task } = entry.call;
  const file = path.join(tasksOf(dir), `${hashOf(task.id)}.json`);
  const held = readJson(file);
  const was = held?.call.task.op;
  if (task.op === 'background' && was === 'start') entry = { ...held, call: { ...held.call, task: { ...held.call.task, background: true } } };
  else if (task.op === 'background' && was === 'end') return;
  else if ((task.op === 'end' && was === 'start') || (task.op === 'start' && was === 'end')) { fs.rmSync(file, { force: true }); return; }
  fs.writeFileSync(file, JSON.stringify(entry));
}

/**
 * A prompt or a final says all the board needs of what ran before it (claude-adapter.mjs #mirror:
 * foreground calls have returned, the final lists the background ones). Only a monitor is in no
 * such list: its start stays until its own deadline.
 */
function settleTasks(dir, now) {
  for (const n of names(tasksOf(dir))) {
    const file = path.join(tasksOf(dir), n);
    const e = readJson(file);
    if (e?.at > now) continue;
    const t = e?.call.task;
    if (t?.op === 'start' && t.timeoutMs && e.at + t.timeoutMs > now) continue;
    fs.rmSync(file, { force: true });
  }
}

/** Keep a call the daemon did not take, for the sender to deliver. False when it is not worth keeping. */
export function spool(call, { root = BRIDGE_RUNTIME_DIR, now = Date.now() } = {}) {
  const must = mustArrive(call);
  if (!must && !call.task) return false;
  const dir = dirOf(root, call.sessionId);
  const entry = { at: now, call };
  try {
    fs.mkdirSync(tasksOf(dir), { recursive: true });
    if (!must) { keepTask(dir, entry); return true; }
    fs.appendFileSync(logOf(dir), JSON.stringify(entry) + '\n');
    if (call.kind !== 'activity') settleTasks(dir, now);
  } catch { /* best effort */ }
  return true;
}

/** What the sender knows of a session: {offset, pid, waits: 'no' | 'unrouted' | 'retry'}, `name` the file saying so. */
function sentOf(dir) {
  const m = names(dir).map((n) => /^sent\.(\d+)\.(\d+)\.(\w+)$/.exec(n)).find(Boolean);
  return m ? { name: m[0], offset: Number(m[1]), pid: Number(m[2]) || null, waits: m[3] } : { name: null, offset: 0, pid: null, waits: 'no' };
}
const dirPending = (dir) => (statOf(logOf(dir))?.size ?? 0) > sentOf(dir).offset || names(tasksOf(dir)).length > 0;
const sessionDirs = (root) => names(at(root, 'dir')).map((n) => path.join(at(root, 'dir'), n));

/** Does `sessionId` have calls waiting? Its hooks then append behind them, so its calls keep their order. */
export const sessionPending = (sessionId, { root = BRIDGE_RUNTIME_DIR } = {}) => dirPending(dirOf(root, sessionId));
/** Does any session? */
export const spoolPending = ({ root = BRIDGE_RUNTIME_DIR } = {}) => sessionDirs(root).some(dirPending);
/** Does a live sender hold the lease? */
export const senderLive = ({ root = BRIDGE_RUNTIME_DIR, now = Date.now() } = {}) => now - (statOf(at(root, 'lease'))?.mtimeMs ?? -Infinity) < LEASE_STALE_MS;

/** Keep `lines` that cannot be delivered. */
export const hold = (lines, { root = BRIDGE_RUNTIME_DIR } = {}) => { if (lines.length) fs.appendFileSync(at(root, 'held'), lines.join('\n') + '\n'); };

// ── What the one sender does ──

const openLog = (dir) => { try { return fs.openSync(logOf(dir), 'r'); } catch { return null; } };

/** The log's line at `offset`: {text, end}, or null when none is complete yet. Reads that line, not the log. */
function lineAt(fd, offset) {
  const st = fs.fstatSync(fd);
  if (st.size <= offset) return null;
  for (let want = LINE_BYTES; ; want *= 2) {
    const buf = Buffer.allocUnsafe(Math.min(want, st.size - offset));
    const n = fs.readSync(fd, buf, 0, buf.length, offset);
    const end = buf.subarray(0, n).indexOf(10);
    if (end >= 0) return { text: buf.toString('utf8', 0, end), end: offset + end + 1 };
    if (n > 0 && offset + n < st.size) continue;
    return Date.now() - st.mtimeMs > TORN_MS ? { text: buf.toString('utf8', 0, n), end: offset + n } : null;
  }
}

const parseEntry = (text) => { try { const e = JSON.parse(text); return e?.call ? e : null; } catch { return null; } };

/** Move a session's position to `sent` (its `name` follows). */
function saveSent(dir, sent) {
  const name = `sent.${sent.offset}.${sent.pid ?? 0}.${sent.waits}`;
  if (name === sent.name) return;
  if (sent.name) fs.renameSync(path.join(dir, sent.name), path.join(dir, name));
  else fs.writeFileSync(path.join(dir, name), '');
  sent.name = name;
}

/** The sessions with calls waiting, the longest waiting first: {dir, sessionId, pid, waits, since}. */
export function waitingSessions({ root = BRIDGE_RUNTIME_DIR } = {}) {
  const out = [];
  for (const dir of sessionDirs(root)) {
    if (!dirPending(dir)) continue;
    const sent = sentOf(dir);
    const fd = openLog(dir);
    let line = null;
    if (fd !== null) try { line = lineAt(fd, sent.offset); } finally { fs.closeSync(fd); }
    const head = line ? parseEntry(line.text) : names(tasksOf(dir)).map((n) => readJson(path.join(tasksOf(dir), n))).find(Boolean);
    out.push({ dir, ...sent, sessionId: head?.call.sessionId ?? null, pid: head?.call.claudePid ?? sent.pid, since: head?.at ?? 0 });
  }
  return out.sort((a, b) => a.since - b.since);
}

/** The calls that must arrive and still wait in `dir`, counted without holding them. */
export function countWaiting(dir) {
  let n = 0;
  try { for (const batch of jsonlBatches(logOf(dir), { offset: sentOf(dir).offset })) n += batch.length; } catch { /* no log */ }
  return n;
}

/**
 * Remove what is wholly delivered and can get no more: a session whose claude process is gone.
 * A live session's directory stays: a hook may be appending to it at this moment.
 */
function removeDone(root, alive) {
  for (const dir of sessionDirs(root)) {
    if (dirPending(dir)) continue;
    const { pid } = sentOf(dir);
    const quiet = Date.now() - Math.max(statOf(logOf(dir))?.mtimeMs ?? 0, statOf(dir)?.mtimeMs ?? 0);
    if (pid ? quiet > DONE_QUIET_MS && !alive(pid) : quiet > DONE_UNKNOWN_MS) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * What a daemon answer means for a call: delivered (routed and acked, or a nested session's, which
 * the bridge does not mirror), refused for good, unrouted (its channel not registered), or not
 * taken (retry).
 */
export function outcomeOf(r) {
  if (r?.ok === true && (r.routed !== false || r.nested === true)) return 'delivered';
  if (REFUSED.has(r?.error?.code)) return 'refused';
  return r?.ok === true ? 'unrouted' : 'retry';
}

function takeLease(lease, now = Date.now()) {
  try { fs.writeFileSync(lease, String(process.pid), { flag: 'wx' }); return true; } catch { /* held */ }
  try {
    if (now - fs.statSync(lease).mtimeMs < LEASE_STALE_MS) return false;
    fs.rmSync(lease, { force: true });
    fs.writeFileSync(lease, String(process.pid), { flag: 'wx' });
    return true;
  } catch { return false; }
}

const renew = (lease) => { try { const t = new Date(); fs.utimesSync(lease, t, t); } catch { /* gone: the loop ends */ } };

/**
 * THE SENDER: deliver each session's calls oldest first, each marked as a replay. The offset moves
 * after each ack, so a sender that dies re-sends at most the one it was sending (the adapter
 * drops a final it already sent) and never skips one. A session no channel can take keeps its
 * calls, in order, at the cost of its first line per pass, while the others' flow on. Passes back
 * off up to RETRY_MAX_MS while nothing is delivered, until `lifetimeMs` -- then any hook that
 * finds the spool pending starts the next sender. Idle for `lingerMs`, it ends. One at a time, by lease.
 */
export async function sendSpool({ send, root = BRIDGE_RUNTIME_DIR, runtimeFile = path.join(root, 'runtime.json'), now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), lifetimeMs = SENDER_LIFETIME_MS, lingerMs = SENDER_LINGER_MS, alive = isAlive }) {
  const lease = at(root, 'lease');
  const start = now();
  const lives = () => now() - start < lifetimeMs;

  /** One call sent: its outcome, `gone` for an unrouted one whose claude process exited. */
  const deliver = async ({ call }) => {
    renew(lease);
    const outcome = outcomeOf(await send({ ...call, replay: true }));
    return outcome === 'unrouted' && Number(call.claudePid) > 0 && !alive(Number(call.claudePid)) ? 'gone' : outcome;
  };

  /** One session, as far as the daemon takes it: how many calls passed. */
  const drain = async (dir) => {
    const sent = sentOf(dir);
    let passed = 0;
    const waits = (outcome) => { if (outcome !== 'unrouted' && outcome !== 'retry') return false; sent.waits = outcome; saveSent(dir, sent); return true; };
    const fd = openLog(dir);
    if (fd !== null) try {
      for (let line; lives() && (line = lineAt(fd, sent.offset)); passed++) {
        const e = parseEntry(line.text);
        const outcome = e ? await deliver(e) : 'torn';
        if (waits(outcome)) return passed;
        if (outcome !== 'delivered' && line.text.trim()) hold([line.text], { root });   // kept before it is passed
        Object.assign(sent, { offset: line.end, pid: Number(e?.call.claudePid) || sent.pid, waits: 'no' });
        saveSent(dir, sent);
      }
      if (fs.fstatSync(fd).size > sent.offset) return passed;   // out of lifetime, or a line still being written
    } finally { fs.closeSync(fd); }
    for (const n of names(tasksOf(dir))) {
      if (!lives()) break;
      const file = path.join(tasksOf(dir), n);
      const e = readJson(file);
      fs.rmSync(file, { force: true });   // taken first: a hook's newer fact of the task starts afresh
      const outcome = e?.call ? await deliver(e) : 'torn';
      if (waits(outcome)) {
        try { fs.writeFileSync(file, JSON.stringify(e), { flag: 'wx' }); } catch { /* a newer fact is there */ }
        return passed;
      }
      passed++;
    }
    return passed;
  };

  // A hook that appended just as this sender let its lease go saw the lease still fresh and
  // started none: look again after letting go, and carry on while a call waits.
  while (lives() && fs.existsSync(runtimeFile) && takeLease(lease)) {
    let idleSince = now(), backoff = 500;
    try {
      removeDone(root, alive);
      while (lives()) {
        renew(lease);
        const waiting = waitingSessions({ root });
        if (!waiting.length) {
          if (now() - idleSince >= lingerMs) break;
          await sleep(200);
          continue;
        }
        if (!fs.existsSync(runtimeFile)) break;   // the bridge is uninstalled: the spool waits
        let passed = 0;
        for (const { dir } of waiting) passed += await drain(dir);
        if (passed) { backoff = 500; idleSince = now(); continue; }
        await sleep(backoff);
        backoff = Math.min(backoff * 2, RETRY_MAX_MS);
      }
    } finally {
      fs.rmSync(lease, { force: true });
    }
    if (!spoolPending({ root })) return;
  }
}

// ── A kept file of calls (the held file, a backlog set aside) ──

/**
 * Queue what must arrive of `file` (lines {at, call}) for the sender, behind what already waits for
 * its session; its activity is stale and stays behind. The file is then renamed `<file>.queued`,
 * so a second run queues nothing twice. `dryRun` only counts. -> {queued, activity, damaged, sessions}
 */
export function queueBacklog(file, { root = BRIDGE_RUNTIME_DIR, dryRun = false } = {}) {
  const sessions = new Set();
  let queued = 0, activity = 0, damaged = 0;
  for (const batch of jsonlBatches(file, undefined, { damaged: (text) => ({ damaged: text }) })) {
    for (const e of batch) {
      if (!e.call) { damaged++; continue; }
      if (!mustArrive(e.call)) { activity++; continue; }
      queued++;
      sessions.add(e.call.sessionId);
      if (dryRun) continue;
      const dir = dirOf(root, e.call.sessionId);
      fs.mkdirSync(tasksOf(dir), { recursive: true });
      fs.appendFileSync(logOf(dir), JSON.stringify(e) + '\n');
    }
  }
  if (!dryRun) fs.renameSync(file, `${file}.queued`);
  return { queued, activity, damaged, sessions: sessions.size };
}

/** Files of calls set aside in `root` and not queued: a backlog renamed by hand, or an older layout's spool. */
export const keptBacklogs = ({ root = BRIDGE_RUNTIME_DIR } = {}) =>
  names(root).filter((n) => /^spool\.(?:.+\.)?jsonl(?:\.\d+)?$/.test(n) && n !== SPOOL_NAMES.held).map((n) => path.join(root, n));
