#!/usr/bin/env node
// bridge-hook.js — mirror a Claude session's turns and state to its Telegram Topic.
//
// The model is not trusted to call the channel's `reply` tool, so — like the Codex adapter
// does for Codex — the session is mirrored mechanically through one authenticated call to the
// bridge daemon's Claude adapter (claude-adapter.mjs; 127.0.0.1, port + token from
// runtime.json), naming the conversation id current in this claude process (payload.session_id):
//   UserPromptSubmit -> prompt;  Stop -> final (every text block of the turn; the adapter
//   drops blocks it already sent; with the background shells and agents still running, by
//   their tool call, so the adapter ends the others);  StopFailure -> failed final;
//   PreToolUse / PostToolUse / PostToolUseFailure -> activity running, and for a shell, a monitor or an agent its task: started, ended, or left in the
//   background;  Notification -> waiting-approval | waiting-input (with its message) | idle.
// Every tool event reaches it: PostToolUse / PostToolUseFailure for every tool, and Notification
// and PreToolUse through claude-hook.mjs, which runs
// this script in a worker thread beside the loop guard.
// SessionEnd is not mirrored: it also fires on in-process /clear and /resume, and the end of
// the process is already observed by the daemon as its channel's socket closing.
// Every call names the session's claude process (`claudePid`, from the hook's CLAUDE_PID; see
// "The claude process"), so a session whose id is new to the adapter -- /clear, /resume, a fork,
// an agent-view resume -- routes on its first call, with no process-table query on any hook.
//
// EVERY HOOK < 5 s, FOR THE WHOLE EVENT (user ruling D24, 2026-11-17), AND NO PROMPT OR ANSWER IS LOST:
// a hook makes at most ONE call, bounded by CALL_MS. A call the daemon did not take (down,
// restarting, hung) or could not route yet (its channel not registered) is spooled
// (bridge-spool.mjs) and a detached sender (`--send-spool`, one at a time by its lease, started by
// ANY hook run that finds the spool pending) delivers it, retrying until the daemon routes and
// acks it; while a session has spooled calls its hooks append instead of calling, so each
// session's calls keep their order. Replays are marked, so the adapter never hands them the
// session's queued Telegram messages: only a live Stop call can.
// A transcript is read in chunks (jsonl-reader.mjs): it runs to hundreds of MB.
// A session Claude Code gives no channel (an agent-view or background session, ccds, no flag) has
// its Telegram messages queued by the daemon (on disk: a daemon restart loses none); the Stop call
// gets them back and blocks the stop with them, so the session continues with those messages as
// its next turn.
// Every call carries the session's `transcriptPath`: when agent view relaunches a conversation
// under a new id, Claude Code appends a `continued-in` record there, and the adapter reads it.
// AskUserQuestion never runs (user ruling 2026-11-29; no-ask-hook.js denies it): a question is
// reply text, mirrored with the turn's final.
//
// Fail-open and silent: hook stdout can inject context, so only deliveries
// print; every failure exits 0. A no-op unless the daemon's runtime file exists.

import fs from 'fs';
import net from 'net';
import path from 'path';
import { spawn } from '../shared/child-process.mjs';
import { fileURLToPath } from 'url';
import { isMain } from '../shared/is-main.mjs';
import { isLocalOnly } from '../shared/local-only.mjs';
import { jsonlBatches } from '../shared/jsonl-reader.mjs';
import { RUNTIME_FILE } from '../bridge/runtime-paths.mjs';
import { hold, outcomeOf, queueBacklog, senderLive, sendSpool, sessionPending, spool, spoolPending } from './bridge-spool.mjs';

/** The one daemon call a hook makes: a healthy daemon answers in milliseconds. */
export const CALL_MS = 1000;
// Hard exit: one call, the output flush and the sender start. The settings hook timeout (5 s) exceeds it.
const RUN_MS = CALL_MS + 1500;
const NOTIFICATION_STATES = { permission_prompt: 'waiting-approval', elicitation_dialog: 'waiting-input', idle_prompt: 'idle' };

/** How a Telegram message delivered through the Stop hook begins (deliverOutput writes it). */
const TELEGRAM_MESSAGE = 'Message from Telegram';

/**
 * Where the text still to mirror begins: a message typed here, a message from Telegram by the
 * channel (an `isMeta` entry whose origin is the channel), or any Stop-hook continuation (a
 * Telegram message delivered through the Stop hook, or a plugin's feedback) — the Stop before it
 * already mirrored everything up to there. Missing those repeated the earlier answer before the new one.
 */
const isRealUser = (e) => {
  if (e?.type !== 'user') return false;
  const c = e.message?.content;
  if (e.isMeta) return e.origin?.kind === 'channel' || (typeof c === 'string' && c.startsWith('Stop hook feedback:'));
  if (typeof c === 'string') return true;
  return Array.isArray(c) && c.some((b) => b?.type === 'text');
};

/** The entries of a JSONL text; a partial line is skipped. */
export function parseJsonl(jsonl) {
  const entries = [];
  for (const l of String(jsonl).split('\n')) {
    if (!l.trim()) continue;
    try { entries.push(JSON.parse(l)); } catch { /* partial line */ }
  }
  return entries;
}

const entriesOf = (t) => (Array.isArray(t) ? t : parseJsonl(t));

/** Feed `readers` ({push, result}) every entry of a transcript file, held a chunk at a time; their results. */
function readTranscript(file, ...readers) {
  try { for (const entries of jsonlBatches(file)) for (const e of entries) for (const r of readers) r.push(e); } catch { /* none */ }
  return readers.map((r) => r.result());
}

/** Read `transcript` (JSONL, or its entries) with one reader. */
const readAll = (transcript, reader) => { for (const e of entriesOf(transcript)) reader.push(e); return reader.result(); };

/** Assistant text blocks after the last real user message of a transcript. */
function turnTextsReader() {
  let texts = [];
  return {
    push(e) {
      if (isRealUser(e)) { texts = []; return; }
      if (e?.type !== 'assistant' || !Array.isArray(e.message?.content)) return;
      for (const b of e.message.content) if (b?.type === 'text' && b.text?.trim()) texts.push(b.text.trim());
    },
    result: () => texts,
  };
}
export const turnTexts = (transcript) => readAll(transcript, turnTextsReader());

// What Claude Code writes when it starts a background task (a shell, an agent) and
// when one ends (a task notification, or TaskStop's result: a stopped task gets none), each
// at the start of a tool result or a notification. Anchored there: any other tool's output,
// a grep of a transcript say, may contain the same words. A Monitor is not counted: it
// watches rather than works, and it expires without a closing notification.
const TASK_STARTED = /^(?:Command running in background with ID: ([A-Za-z0-9]+)|Async agent launched[\s\S]{0,400}?agentId: ([A-Za-z0-9]+))/;
const TASK_ENDED = /^(?:<task-notification>\s*<task-id>([A-Za-z0-9]+)<\/task-id>[\s\S]*?<status>(?:completed|failed|killed|stopped)<\/status>|\{"message":"Successfully stopped task: ([A-Za-z0-9]+))/;

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('') : '');

/** The texts of a transcript entry that can carry a task's start or end, each with its tool call if a tool result. */
function taskTexts(e) {
  if (e?.type === 'attachment') return [[textOf(e.attachment?.prompt)]];
  if (e?.type === 'queue-operation') return [[textOf(e.content)]];
  if (e?.type !== 'user') return [];
  const c = e.message?.content;
  if (!Array.isArray(c)) return [[textOf(c)]];
  return c.map((b) => (b?.type === 'tool_result' ? [textOf(b.content), b.tool_use_id] : [textOf([b])]));
}

/**
 * The background tasks this transcript started and has not yet seen end, each as its call made
 * it — `{id, kind, label, startedAt}`, `id` the tool call that started it (its PreToolUse
 * `tool_use_id`, how the adapter knows the task) — so the adapter can take them as the truth:
 * end any other, and add one it lost (a daemon restart forgets them all). Claude Code wakes the
 * session when one ends and that turn's Stop reports again, so the list corrects itself. Tasks
 * do not outlive their claude process, so a start older than `maxAgeMs` (a resumed session's
 * old shells) no longer counts.
 */
function backgroundTasksReader({ now = Date.now(), maxAgeMs = 24 * 3600000 } = {}) {
  const calls = new Map();   // tool call id -> {kind, label, at} of a task tool's call
  const open = new Map();    // task id -> its task, keyed so its end finds it
  const push = (e) => {
    const at = Date.parse(e.timestamp);
    const fresh = !(now - at > maxAgeMs);
    if (fresh && e.type === 'assistant' && Array.isArray(e.message?.content)) {
      for (const b of e.message.content) {
        const kind = b?.type === 'tool_use' && TASK_TOOLS[b.name];
        if (kind) calls.set(b.id, { kind, label: taskLabel(kind, b.input), at });
      }
    }
    for (const [t, toolUseId] of taskTexts(e)) {
      const s = TASK_STARTED.exec(t);
      if (s && fresh) {
        const id = toolUseId ?? s[1] ?? s[2];
        const call = calls.get(id);
        open.set(s[1] ?? s[2], { id, kind: call?.kind ?? (s[2] ? 'agent' : 'shell'), label: call?.label ?? '', startedAt: call?.at ?? at });
      }
      const d = TASK_ENDED.exec(t);
      if (d) open.delete(d[1] ?? d[2]);
      if (toolUseId) calls.delete(toolUseId);   // returned: nothing asks for its call again
    }
  };
  return { push, result: () => [...open.values()] };
}
export const backgroundTasks = (transcript, options) => readAll(transcript, backgroundTasksReader(options));

// The line a task-starting tool result begins with, naming the task id TaskStop takes: a
// monitor's, a background shell's, an agent's.
const TASK_ID_STARTED = /^(?:Monitor started \(task ([A-Za-z0-9]+)|Command running in background with ID: ([A-Za-z0-9]+)|Async agent launched[\s\S]{0,400}?agentId: ([A-Za-z0-9]+))/;

/**
 * The tool call (its `tool_use_id`, the adapter's task id) whose result started task `taskId`,
 * or null. A TaskStop names the task, not the call: this joins the two, so a monitor stopped
 * early ends now rather than at its deadline.
 */
function taskCallReader(taskId) {
  let call = null;
  return {
    push(e) {
      if (call) return;
      for (const [t, toolUseId] of taskTexts(e)) {
        const m = toolUseId && TASK_ID_STARTED.exec(t);
        if (m && (m[1] ?? m[2] ?? m[3]) === taskId) { call = toolUseId; return; }
      }
    },
    result: () => call,
  };
}

/** The end a returned TaskStop reports for the task it stopped, or null. */
function stoppedTask(payload) {
  const taskId = payload.tool_input?.task_id ?? payload.tool_input?.shell_id;
  if (typeof taskId !== 'string' || !taskId || typeof payload.transcript_path !== 'string') return null;
  const [id] = readTranscript(payload.transcript_path, taskCallReader(taskId));
  return id ? { op: 'end', id, status: 'stopped' } : null;
}

// The tools whose calls are tasks (activity-board.mjs), by kind: a Bash or PowerShell shell, a monitor,
// and an agent (`Task` is its older name).
const TASK_TOOLS = { Bash: 'shell', PowerShell: 'powershell', Monitor: 'monitor', Agent: 'agent', Task: 'agent' };
// How long a monitor watches when its call says nothing, and at most (Claude Code's own limits).
const MONITOR_DEFAULT_MS = 300000, MONITOR_MAX_MS = 1800000;

// A tool response saying the call went on in the background (its text, or the shell's field).
const WENT_BACKGROUND = /Async agent launched|Command running in background with ID|"backgroundTaskId":"/;
const responseText = (r) => (typeof r === 'string' ? r : JSON.stringify(r ?? ''));

/** What a tool call is, as a task: what it says it does, else its command (a monitor: its socket); an agent's type and description. */
function taskLabel(kind, input = {}) {
  if (kind === 'agent') return [input.subagent_type, input.description].filter(Boolean).join(': ');
  return String(input.description || input.command || input.ws?.url || '');
}

/**
 * The task a PreToolUse / PostToolUse / PostToolUseFailure of a shell, a monitor or an agent
 * reports, or null: started; ended (completed or failed); or, run in the background, still
 * running — a shell's or an agent's end is read from the transcript at a later Stop
 * (backgroundTasks); a monitor always watches in the background, until it expires (`timeoutMs`).
 */
export function taskFor(payload) {
  const kind = TASK_TOOLS[payload?.tool_name];
  const id = payload?.tool_use_id;
  if (!kind || typeof id !== 'string') return null;
  const input = payload.tool_input ?? {};
  const background = kind === 'monitor' || input.run_in_background === true;
  const monitor = kind === 'monitor' ? { timeoutMs: Math.min(Number(input.timeout_ms) > 0 ? Number(input.timeout_ms) : MONITOR_DEFAULT_MS, MONITOR_MAX_MS) } : {};
  switch (payload.hook_event_name) {
    case 'PreToolUse': return { op: 'start', id, kind, label: taskLabel(kind, input), background, ...monitor };
    // Returned: done, unless it went to the background — asked to, or by itself (Claude Code moves
    // a long shell or an agent there unasked): then it runs on, and a later Stop reads its end.
    case 'PostToolUse': return background ? null : WENT_BACKGROUND.test(responseText(payload.tool_response)) ? { op: 'background', id } : { op: 'end', id, status: 'completed' };
    case 'PostToolUseFailure': return { op: 'end', id, status: payload.is_interrupt ? 'stopped' : 'failed' };
    default: return null;
  }
}

/** The mirror call for one hook payload, or null when there is nothing to send. */
export function mirrorFor(payload) {
  const sessionId = payload?.session_id;
  if (!sessionId) return null;
  const base = { sessionId };
  if (payload?.hook_event_name === 'UserPromptSubmit') {
    const text = String(payload.prompt ?? '');
    // A channel prompt (from Telegram) is sent too: the daemon's echo suppression drops it.
    if (!text.trim()) return null;
    return { ...base, kind: 'prompt', text };
  }
  if (payload?.hook_event_name === 'Stop') {
    // The transcript may lag the last message; last_assistant_message never does.
    const [texts, background] = readTranscript(payload.transcript_path, turnTextsReader(), backgroundTasksReader());
    const last = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message.trim() : '';
    if (last && texts.at(-1) !== last) texts.push(last);
    // A turn with no text still ends: idle, and its background tasks (none ends every other).
    return { ...base, kind: 'final', texts, background };
  }
  // A turn ended by an API error fires StopFailure instead of Stop; it waits for the human.
  if (payload?.hook_event_name === 'StopFailure') {
    const text = [payload.error_type ?? 'unknown', payload.error_message].filter(Boolean).join(': ');
    return { ...base, kind: 'final', status: 'failed', text };
  }
  const event = payload?.hook_event_name;
  if (event === 'PreToolUse' || event === 'PostToolUse' || event === 'PostToolUseFailure') {
    const task = event === 'PostToolUse' && payload.tool_name === 'TaskStop' ? stoppedTask(payload) : taskFor(payload);
    return { ...base, kind: 'activity', state: 'running', ...(task ? { task } : {}) };
  }
  if (event === 'Notification') {
    const state = NOTIFICATION_STATES[payload.notification_type];
    if (!state) return null;
    // What it waits for ("Claude needs your permission to use Bash") is worth a message.
    const text = state !== 'idle' && typeof payload.message === 'string' ? payload.message.trim() : '';
    return { ...base, kind: 'activity', state, ...(text ? { text } : {}) };
  }
  return null;
}

/** Stop output that continues the session with queued Telegram messages, or null. */
export function deliverOutput(deliver) {
  if (!Array.isArray(deliver) || !deliver.length) return null;
  const msgs = deliver.map((d) => `${TELEGRAM_MESSAGE}${d?.user ? ` (${d.user})` : ''}:\n${String(d?.text ?? '')}`);
  return { decision: 'block', reason: msgs.join('\n\n') };
}

// ── The claude process ──
// Claude Code gives every hook it runs CLAUDE_PID = ITS OWN pid (the CLI's hook environment sets
// `CLAUDE_PID: String(process.pid)` per process, so a nested claude's hooks carry the nested one;
// read from the installed CLI, 2026-11-17). The session's channel registered under that same
// process (session-bridge server.mjs, its nearest claude ancestor), so a call naming it routes on
// its first call however its session id came to be new: /clear, /resume, `claude --resume`,
// `--fork-session`, an agent-view resume. No process table is read on any hook.

/** The claude process running this hook, or undefined outside Claude Code. */
export const claudePidOfHook = (env = process.env) => Number.parseInt(env.CLAUDE_PID, 10) || undefined;

/**
 * One authenticated call to the hub. Resolves its result; `{ error }` when the daemon answered
 * with an error; null when it did not answer (down, hung, a torn reply).
 */
export function callHub(method, params, { runtimeFile = RUNTIME_FILE, timeoutMs = CALL_MS } = {}) {
  let rt;
  try { rt = JSON.parse(fs.readFileSync(runtimeFile, 'utf8')); } catch { return Promise.resolve(null); }
  if (!Number.isInteger(rt?.port) || typeof rt.token !== 'string') return Promise.resolve(null);
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: rt.port });
    const done = (v) => { clearTimeout(timer); sock.destroy(); resolve(v); };
    const timer = setTimeout(() => done(null), timeoutMs);
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { token: rt.token, ...params } }) + '\n'));
    sock.on('data', (d) => {
      buf += d;
      if (!buf.includes('\n')) return;
      try {
        const msg = JSON.parse(buf.slice(0, buf.indexOf('\n')));
        done(msg.error ? { error: msg.error } : msg.result ?? null);
      } catch { done(null); }
    });
    sock.on('error', () => done(null));
    sock.on('close', () => done(null));
  });
}

/** Start the detached sender unless one holds a fresh lease. True when one was started. */
export function startSender({ live = senderLive(), start = () => spawn(process.execPath,
  [fileURLToPath(import.meta.url), '--send-spool'], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref() } = {}) {
  if (live) return false;
  try { start(); return true; } catch { return false; }
}

// Delivery never waits for a particular event: EVERY run of this hook (prompt, tool call, stop,
// notification) that finds no live sender and the spool pending starts the one detached sender.
let senderStarted = false;
const ensureSender = () => { if (!senderStarted && !senderLive() && spoolPending()) senderStarted = startSender(); };

/** `--queue-backlog <file> [--dry-run]`: queue a kept file's prompts and answers for the sender, and say what it held. */
function queueKept(file, dryRun) {
  if (!file || !fs.existsSync(file)) {
    console.error('usage: node scripts/hooks/bridge-hook.js --queue-backlog <file> [--dry-run]  (a file of {at, call} lines, e.g. ~/.claude/bridge/spool.held.jsonl)');
    process.exitCode = 2;
    return;
  }
  const r = queueBacklog(path.resolve(file), { dryRun });
  console.log(`${dryRun ? 'would queue' : 'queued'} ${r.queued} prompts, answers and notices of ${r.sessions} sessions; ${r.activity} activity records are stale and stay behind`);
  if (!dryRun) { ensureSender(); console.log(`kept as ${path.basename(file)}.queued`); }
}

async function main() {
  if (process.argv.includes('--send-spool')) { await sendSpool({ send: (c) => callHub('mirror', c) }); return; }
  const backlog = process.argv.indexOf('--queue-backlog');
  if (backlog > 0) { queueKept(process.argv[backlog + 1], process.argv.includes('--dry-run')); return; }
  // A local-only session (ccla) is never mirrored: its prompts and answers stay on this machine.
  if (isLocalOnly()) return;
  // Most entries run async, so calls can reach the daemon out of order: the stamp orders them.
  const at = Date.now();
  if (!fs.existsSync(RUNTIME_FILE)) return;
  ensureSender();
  let raw = '';
  for await (const c of process.stdin) raw += c;
  const payload = JSON.parse(raw || '{}');
  const claudePid = claudePidOfHook();
  const route = { ...(typeof payload.transcript_path === 'string' && payload.transcript_path ? { transcriptPath: payload.transcript_path } : {}),
    ...(claudePid ? { claudePid } : {}) };
  const mirror = mirrorFor(payload);
  if (!mirror) return;
  // From here on: reading a large transcript above must not use up the time the call has.
  setTimeout(() => process.exit(0), RUN_MS).unref();
  const call = { ...mirror, ...route, at };
  // This session's spooled calls go first: this one joins them, so the daemon sees its calls in order.
  const r = sessionPending(call.sessionId) ? null : await callHub('mirror', call);
  const outcome = outcomeOf(r);
  if (outcome !== 'delivered') {
    if (outcome === 'refused') hold([JSON.stringify({ at, call })]);   // kept and counted, never dropped
    else spool(call, { now: at });
    ensureSender();
    return;
  }
  const out = payload.hook_event_name === 'Stop' && deliverOutput(r?.deliver);
  if (out) await new Promise((done) => process.stdout.write(JSON.stringify(out), done));
}

if (isMain(import.meta.url)) main().catch(() => {}).finally(() => process.exit());
