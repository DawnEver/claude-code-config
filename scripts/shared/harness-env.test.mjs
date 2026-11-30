import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identityNames, ownIdentityEnv } from './harness-env.mjs';

const TABLE = { harnesses: [
  { agent: 'claude', primary: 'CLAUDE_CODE_SESSION_ID', auxiliary: [] },
  { agent: 'codex', primary: 'CODEX_THREAD_ID', auxiliary: ['CODEX_SESSION_ID'] },
  { agent: 'agy', primary: 'ANTIGRAVITY_CONVERSATION_ID', auxiliary: ['ANTIGRAVITY_TRAJECTORY_ID'] },
] };
const names = identityNames({ run: () => ({ status: 0, stdout: JSON.stringify(TABLE) }) });

test('the names are dev-lab native_session.json rows: primary and auxiliary per agent', () => {
  assert.deepEqual(names.codex, ['CODEX_THREAD_ID', 'CODEX_SESSION_ID']);
  assert.deepEqual(names.claude, ['CLAUDE_CODE_SESSION_ID']);
});

test('a Codex spawn carries no Claude or agy identity and names itself', () => {
  const env = { CLAUDE_CODE_SESSION_ID: 'c', ANTIGRAVITY_CONVERSATION_ID: 'a', HARNESS_AGENT: 'claude', PATH: 'p', LAB_SESSION: 'l' };
  const out = ownIdentityEnv('codex', env, names);
  assert.deepEqual(out, { HARNESS_AGENT: 'codex', PATH: 'p', LAB_SESSION: 'l' });
  assert.equal(env.CLAUDE_CODE_SESSION_ID, 'c'); // the caller's env is never mutated
});

test("planted control: the harness's OWN identity survives", () => {
  const out = ownIdentityEnv('codex', { CODEX_THREAD_ID: 't', CODEX_SESSION_ID: 's', CLAUDE_CODE_SESSION_ID: 'c' }, names);
  assert.deepEqual(out, { CODEX_THREAD_ID: 't', CODEX_SESSION_ID: 's', HARNESS_AGENT: 'codex' });
});

test('an agent the table does not declare is refused by name', () => {
  assert.throws(() => ownIdentityEnv('gemini', {}, names), /gemini.*native_session\.json/);
});

test('an unreadable table names its door', () => {
  assert.throws(() => identityNames({ run: () => ({ status: 1, stderr: 'No module named dev_lab' }) }),
    /dev_lab\.dev\.native_session.*No module named dev_lab.*node scripts\/setup\/setup\.js/);
});
