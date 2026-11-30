import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'fs';
import { sessionPrs, workItem } from './session-prs.mjs';
import { ownPython } from './own-python.mjs';

test('every identity is sent in one call', () => {
  const seen = [];
  const r = sessionPrs(['claude:a', 'codex:b'], { python: 'py', run: (py, args, opts) => {
    seen.push(JSON.parse(opts.input));
    return { status: 0, stdout: JSON.stringify({ 'claude:a': [{ repo: 'h/o/r', number: 7, branch: 'x', at: 1 }] }) };
  } });
  assert.deepEqual(seen, [{ identities: ['claude:a', 'codex:b'] }]);
  assert.equal(r['claude:a'][0].number, 7);
});

test('a failing door throws naming it', () => {
  assert.throws(() => sessionPrs(['claude:a'], { python: 'py', run: () => ({ status: 1, stderr: 'boom\n' }) }),
    /session PRs failed: boom; door: dev_lab\.dev\.sessionprs\.open_rows/);
  assert.throws(() => sessionPrs(['claude:a'], { python: 'py', run: () => ({ error: new Error('ENOENT') }) }), /ENOENT/);
});

test('the work item is the PR: #N in the own repo, <repo>#N in another, else the branch', () => {
  const own = { repo: 'h/o/app', branch: 'feat/x' };
  assert.equal(workItem([], own), 'feat/x');
  assert.equal(workItem(undefined, own), 'feat/x');
  assert.equal(workItem([{ repo: 'h/o/app', number: 1164, branch: 'feat/x', at: 1 }], own), '#1164');
  assert.equal(workItem([{ repo: 'h/o/dev-lab', number: 1164, branch: 'y', at: 1 }], own), 'dev-lab#1164');
  // The PR from the session's own branch wins over a later one elsewhere; else the latest.
  assert.equal(workItem([{ repo: 'h/o/app', number: 2, branch: 'feat/x', at: 1 }, { repo: 'h/o/lib', number: 9, branch: 'z', at: 5 }], own), '#2');
  assert.equal(workItem([{ repo: 'h/o/lib', number: 3, branch: 'z', at: 1 }, { repo: 'h/o/lib', number: 9, branch: 'w', at: 5 }], own), 'lib#9');
});

test('the real door answers for a session with no record, and leaves out a refused identity', { skip: !existsSync(ownPython()) && 'no own interpreter' }, () => {
  const r = sessionPrs(['claude:0d6f1a2b-0000-4e5f-8a9b-nothing-recorded', 'claude:not a native id']);
  assert.deepEqual(r, { 'claude:0d6f1a2b-0000-4e5f-8a9b-nothing-recorded': [] });
});
