import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { policyDecision, readClaudePolicy, matchesBashAllow, claudeRulesText } from './claude-policy.mjs';
import { tempDir } from './temp-dir.mjs';

const policy = { allow: ['Bash', 'Read', 'Bash(git status)'], deny: ['Bash(git push --force*)', 'AskUserQuestion'] };
const call = (tool_name, command) => ({ tool_name, tool_input: command === undefined ? {} : { command } });

test('a bare allow row admits every call of that tool', () => {
  assert.equal(policyDecision(call('Read'), policy), 'allow');
  assert.equal(policyDecision(call('MultiEdit'), { allow: ['Edit'] }), 'allow', 'Claude files MultiEdit under Edit');
  assert.equal(policyDecision(call('Bash', 'npm test && git log'), policy), 'allow');
});

test('a deny row wins over the allow, even inside a compound command', () => {
  assert.equal(policyDecision(call('Bash', 'git push --force origin x'), policy), 'deny');
  assert.equal(policyDecision(call('Bash', 'git status && git push --force'), policy), 'deny');
  assert.equal(policyDecision(call('AskUserQuestion'), policy), 'deny');
});

test('a tool no row names gets no verdict (planted control: the host prompt stands)', () => {
  assert.equal(policyDecision(call('Write'), policy), null);
  assert.equal(policyDecision(call('PowerShell', 'ls'), { allow: ['Bash(git status)'], deny: [] }), null);
  assert.equal(policyDecision(call('PowerShell', 'git status'), { allow: ['Bash(git status)'], deny: [] }), 'allow');
  assert.equal(policyDecision({}, policy), null);
});

test('a scoped allow row never admits a compound command', () => {
  assert.equal(matchesBashAllow('git status; rm -rf x', ['Bash(git status*)']), false);
  assert.equal(matchesBashAllow('git status -s', ['Bash(git status *)']), true);
});

test('readClaudePolicy reads the live user settings; absent is no rows', () => {
  const home = tempDir('claude-policy-');
  try {
    assert.deepEqual(readClaudePolicy({ home }), { allow: [], deny: [] });
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Read'], deny: ['Bash(sudo *)'] } }));
    assert.deepEqual(readClaudePolicy({ home }), { allow: ['Read'], deny: ['Bash(sudo *)'] });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('claudeRulesText carries .claude/rules and CLAUDE.md only where AGENTS.md is absent', () => {
  const root = tempDir('claude-rules-');
  try {
    assert.equal(claudeRulesText(root), '', 'no checkout: nothing');
    fs.mkdirSync(path.join(root, '.git'));
    assert.equal(claudeRulesText(root), '', 'a checkout with no rules: nothing');
    fs.mkdirSync(path.join(root, '.claude', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude', 'rules', 'b.md'), '# B rule');
    fs.writeFileSync(path.join(root, '.claude', 'rules', 'a.md'), '# A rule');
    fs.writeFileSync(path.join(root, '.claude', 'rules', 'notes.txt'), 'ignored');
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'claude only');
    fs.mkdirSync(path.join(root, 'sub'));
    const text = claudeRulesText(path.join(root, 'sub'));
    assert.match(text, /CLAUDE\.md\n\nclaude only[\s\S]*rules\/a\.md\n\n# A rule[\s\S]*rules\/b\.md\n\n# B rule/);
    assert.doesNotMatch(text, /ignored/);
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'agy loads me');
    assert.doesNotMatch(claudeRulesText(root), /claude only/, 'agy loads AGENTS.md itself');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
