#!/usr/bin/env node
// compact-goal-hook.js — SessionStart step (source compact): re-inject the session's active /goal.
//
//   run by claude-hook.mjs --event SessionStart, matched on source=compact (the payload on stdin)
//
// A compaction's summary can lose the /goal the session works toward. The ONE source of the goal is
// the session transcript (`transcript_path`): its most recent /goal record with arguments. `/goal clear`
// ends it; a bare `/goal` only shows it. No copy of the goal is ever stored. The goal returns as
// additionalContext, which Claude Code adds to the new context. A read failure is one stderr line
// naming its cause, exit 0: the session is never broken.

import fs from 'node:fs';
import { isMain } from '../shared/is-main.mjs';

const MARK = '<command-name>/goal</command-name>';
const ARGS = /<command-name>\/goal<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/;

/** The text of one transcript record: a string content, or its text parts, at the top level or in `message`. */
function recordText(rec) {
  const c = rec?.message?.content ?? rec?.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter((p) => p?.type === 'text').map((p) => p.text).join('\n') : '';
}

/** The active goal in transcript `jsonl`: the last /goal setting, or null when none or cleared. */
export function activeGoal(jsonl) {
  const lines = jsonl.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('/goal')) continue;
    let rec;
    try { rec = JSON.parse(lines[i]); } catch { continue; }
    const text = recordText(rec);
    if (!text.trimStart().startsWith(MARK)) continue;   // a command record, not chat quoting one
    const goal = ARGS.exec(text)?.[1].trim();
    if (!goal) continue;                                 // a bare /goal shows the goal; it sets nothing
    return goal === 'clear' ? null : goal;
  }
  return null;
}

/** The SessionStart output for `goal`, else null. */
export function decide(goal) {
  if (!goal) return null;
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `Active goal (re-injected after compaction): ${goal}` } };
}

async function main() {
  let raw = '';
  for await (const c of process.stdin) raw += c;
  let payload = {};
  try { payload = JSON.parse(raw || '{}'); } catch { /* not a payload: no transcript to read */ }
  if (payload.source !== 'compact') return;
  const file = payload.transcript_path;
  if (!file) { process.stderr.write('[compact-goal-hook] no transcript_path in the SessionStart payload; the goal is not re-injected\n'); return; }
  let jsonl;
  try { jsonl = fs.readFileSync(file, 'utf8'); } catch (e) {
    process.stderr.write(`[compact-goal-hook] cannot read the transcript ${file}: ${e.code ?? e.message}; the goal is not re-injected\n`);
    return;
  }
  const out = decide(activeGoal(jsonl));
  if (out) await new Promise((done) => process.stdout.write(JSON.stringify(out), done));
}

if (isMain(import.meta.url)) main().finally(() => process.exit(0));
