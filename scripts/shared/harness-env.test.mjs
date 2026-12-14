import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tempDir } from './temp-dir.mjs';
import path from 'node:path';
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
  assert.throws(() => identityNames({ python: path.join(tempDir('ccc-novenv-'), 'bin', 'python'), run: () => ({ status: 1, stderr: 'No module named dev_lab' }) }),
    /dev_lab\.dev\.native_session.*No module named dev_lab.*node scripts\/setup\/setup\.js/);
});

function fakeVenv(withBase) {
  const root = tempDir('ccc-venv-');
  const home = path.join(root, 'cpython-3.14.10');
  fs.mkdirSync(home);
  if (withBase) fs.writeFileSync(path.join(home, 'python.exe'), '');
  fs.mkdirSync(path.join(root, '.venv', 'Scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, '.venv', 'pyvenv.cfg'), `home = ${home}\nversion_info = 3.14.10\n`);
  return { root, python: path.join(root, '.venv', 'Scripts', 'python.exe') };
}
const TRAMPOLINE = { status: 1, stderr: 'uv trampoline failed to spawn Python child process: entity not found (os error 2)' };

test('a venv whose base python is gone names the reinstall door, not setup.js', () => {
  const { root, python } = fakeVenv(false);
  assert.throws(() => identityNames({ python, run: () => TRAMPOLINE }), (e) =>
    /base interpreter .* is missing \(removed or quarantined\)/.test(e.message) &&
    e.message.includes('uv python install 3.14.10 --reinstall') &&
    e.message.includes(`venvfollow --root ${root.replace(/\\/g, '/')}`) && !e.message.includes('setup.js'));
});

test('planted control: a present base keeps the setup.js door', () => {
  const { python } = fakeVenv(true);
  assert.throws(() => identityNames({ python, run: () => TRAMPOLINE }), /node scripts\/setup\/setup\.js/);
});

const ONE_TABLE = JSON.stringify({ harnesses: [{ agent: "claude", primary: "CLAUDE_CODE_SESSION_ID", auxiliary: [] }] });

test('a missing interpreter is rebuilt once, said, and the table read again', () => {
  const calls = [], said = [];
  let rebuilt = 0;
  const run = () => (calls.push(1), calls.length === 1 ? { error: { code: 'ENOENT' } } : { status: 0, stdout: ONE_TABLE });
  const names = identityNames({ run, rebuild: () => (rebuilt++, { ok: true }), say: (l) => said.push(l) });
  assert.deepEqual(names, { claude: ['CLAUDE_CODE_SESSION_ID'] });
  assert.equal(rebuilt, 1);
  assert.equal(calls.length, 2);
  assert.match(said.join('\n'), /missing.*rebuilding/);
});

test('a failed rebuild names its cause and the setup door', () => {
  const run = () => ({ error: { code: 'ENOENT' } });
  assert.throws(() => identityNames({ run, rebuild: () => ({ error: 'uv is not installed' }), say: () => {} }),
    /missing and the rebuild failed \(uv is not installed\).*node scripts\/setup\/setup\.js/);
});

test('planted control: an interpreter that runs but fails is never rebuilt', () => {
  let rebuilt = 0;
  assert.throws(() => identityNames({ run: () => ({ status: 1, stderr: 'boom' }), rebuild: () => (rebuilt++, { ok: true }), say: () => {} }));
  assert.equal(rebuilt, 0);
});
