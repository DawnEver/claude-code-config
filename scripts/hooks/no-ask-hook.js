#!/usr/bin/env node
// no-ask-hook.js — PreToolUse step: a Claude Code session never uses AskUserQuestion (user ruling 2026-11-29).
//
//   run by claude-hook.mjs --event PreToolUse for tool_name AskUserQuestion (the payload on stdin)
//
// The dialog blocks the session at its terminal until someone answers there; with several sessions per
// workstation driven over Telegram and the dashboard, nobody is. A question belongs in the reply text,
// which the bridge mirrors. The deny names that door. The settings template's `permissions.deny` row
// "AskUserQuestion" is the backstop that holds with hooks off.

import { isMain } from '../shared/is-main.mjs';

export const REASON = 'AskUserQuestion is refused (user ruling 2026-11-29). Write the question in your reply text and end the turn. '
  + 'If the user does not answer, skip that question and keep iterating on the other tasks already decided.';

/** The PreToolUse output for `payload`: a deny for AskUserQuestion, else null. */
export function decide(payload) {
  if (payload?.tool_name !== 'AskUserQuestion') return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REASON } };
}

async function main() {
  let raw = '';
  for await (const c of process.stdin) raw += c;
  let payload = {};
  try { payload = JSON.parse(raw || '{}'); } catch { /* not a payload: nothing to deny */ }
  const out = decide(payload);
  if (out) await new Promise((done) => process.stdout.write(JSON.stringify(out), done));
}

if (isMain(import.meta.url)) main().finally(() => process.exit(0));
