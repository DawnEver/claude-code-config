import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from '../shared/child-process.mjs';
import { fileURLToPath } from 'node:url';
import { activeGoal, decide } from './compact-goal-hook.js';
import { tempDir } from '../shared/temp-dir.mjs';

const HOOK = fileURLToPath(new URL('./compact-goal-hook.js', import.meta.url));

// The two shapes a /goal record has in a real transcript: a user message whose content is text parts
// (the command, then its local-command-stdout), and a system record whose content is one string.
const goalParts = (args, stdout) => JSON.stringify({ type: 'user', message: { role: 'user', content: [
  { type: 'text', text: `<command-name>/goal</command-name>\n            <command-message>goal</command-message>\n            <command-args>${args}</command-args>\n` },
  { type: 'text', text: `<local-command-stdout>${stdout}</local-command-stdout>\n` },
] } });
const goalSystem = (args) => JSON.stringify({ type: 'system', subtype: 'local_command', level: 'info',
  content: `<command-name>/goal</command-name>\n            <command-message>goal</command-message>\n            <command-args>${args}</command-args>` });
const chat = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
const lines = (...l) => l.join('\n') + '\n';

test('the most recent /goal setting is the active goal, from either record shape', () => {
  assert.equal(activeGoal(lines(goalParts('old goal', 'Goal set: old goal'), chat('hi'), goalSystem(`${String.fromCodePoint(0x7b2c, 0x4e00)} "quoted" goal`), chat('go'))), `${String.fromCodePoint(0x7b2c, 0x4e00)} "quoted" goal`);
  assert.equal(activeGoal(lines(goalSystem('a'), goalParts('b', 'Goal set: b'))), 'b');
});

test('a clear ends the goal; a later setting starts a new one', () => {
  assert.equal(activeGoal(lines(goalParts('a', 'Goal set: a'), goalParts('clear', 'Goal cleared: a'))), null);
  assert.equal(activeGoal(lines(goalParts('clear', 'Goal cleared: a'), goalSystem('next'))), 'next');
});

test('PLANTED CONTROL: a bare /goal (status query), chat that mentions /goal, and junk lines set nothing', () => {
  assert.equal(activeGoal(lines(goalParts('a', 'Goal set: a'), goalParts('', 'Goal: a'))), 'a');
  assert.equal(activeGoal(lines(chat('please run <command-name>/goal</command-name> later'), '{not json', '')), null);
  assert.equal(activeGoal(''), null);
});

test('decide: the goal goes into additionalContext with its label; none prints nothing', () => {
  const out = decide('ship it');
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.equal(out.hookSpecificOutput.additionalContext, 'Active goal (re-injected after compaction): ship it');
  assert.equal(decide(null), null);
});

test('as a process: compact re-injects, other sources and no goal print nothing, a read failure names its cause and exits 0', () => {
  const dir = tempDir();
  const t = path.join(dir, 't.jsonl');
  fs.writeFileSync(t, lines(goalParts('ship it', 'Goal set: ship it')));
  const run = (p) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(p), encoding: 'utf8' });
  const hit = run({ hook_event_name: 'SessionStart', source: 'compact', transcript_path: t });
  assert.equal(hit.status, 0);
  assert.match(JSON.parse(hit.stdout).hookSpecificOutput.additionalContext, /ship it$/);
  assert.equal(run({ hook_event_name: 'SessionStart', source: 'startup', transcript_path: t }).stdout, '');
  fs.writeFileSync(t, lines(chat('no goal here')));
  assert.equal(run({ source: 'compact', transcript_path: t }).stdout, '');
  const miss = run({ source: 'compact', transcript_path: path.join(dir, 'absent.jsonl') });
  assert.equal(miss.status, 0);
  assert.equal(miss.stdout, '');
  assert.match(miss.stderr, /^\[compact-goal-hook\] cannot read the transcript .*absent\.jsonl.*\n$/);
  const none = run({ source: 'compact' });
  assert.equal(none.status, 0);
  assert.match(none.stderr, /no transcript_path/);
});
