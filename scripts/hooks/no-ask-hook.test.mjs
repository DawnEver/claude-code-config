import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from '../shared/child-process.mjs';
import { fileURLToPath } from 'node:url';
import { decide, REASON } from './no-ask-hook.js';
import { stepsFor } from './claude-hook.mjs';

const HOOK = fileURLToPath(new URL('./no-ask-hook.js', import.meta.url));
const REPO = fileURLToPath(new URL('../..', import.meta.url));

test('AskUserQuestion is denied, and the reason names the door: ask in the reply text', () => {
  const out = decide({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'q?' }] } });
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(out.hookSpecificOutput.permissionDecisionReason, REASON);
  assert.match(REASON, /reply text/);
  assert.match(REASON, /end the turn/);
  assert.match(REASON, /skip that question/);
  assert.doesNotMatch(REASON, /bridge/i);
  assert.match(REASON, /2026-11-29/);
});

test('PLANTED CONTROL: every other tool passes', () => {
  for (const tool of ['Bash', 'Read', 'AskUserQuestionX', 'mcp__x__AskUserQuestion']) {
    assert.equal(decide({ hook_event_name: 'PreToolUse', tool_name: tool }), null, tool);
  }
});

test('as a process: the deny reaches stdout, a Bash call prints nothing', () => {
  const run = (p) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(p), encoding: 'utf8' });
  const denied = run({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' });
  assert.equal(denied.status, 0);
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const passed = run({ hook_event_name: 'PreToolUse', tool_name: 'Bash' });
  assert.equal(passed.status, 0);
  assert.equal(passed.stdout, '');
});

test('the PreToolUse entry runs it for AskUserQuestion only, first', () => {
  const pre = (tool) => stepsFor('PreToolUse', 'foreground', { tool_name: tool }).map((s) => s.script);
  assert.equal(pre('AskUserQuestion')[0], 'hooks/no-ask-hook.js');
  assert.ok(!pre('Bash').includes('hooks/no-ask-hook.js'));
});

test('the settings template denies AskUserQuestion even with hooks off; PLANTED: one without the row fails', () => {
  const deniesAsk = (s) => (s.permissions?.deny ?? []).includes('AskUserQuestion');
  const template = JSON.parse(fs.readFileSync(path.join(REPO, 'claude_settings.template.json'), 'utf8'));
  assert.equal(deniesAsk(template), true);
  assert.equal(deniesAsk({ permissions: { deny: ['Bash(sudo *)'] } }), false);
});
