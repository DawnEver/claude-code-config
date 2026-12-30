import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installBridge, placeRuntime } from './runtime-checkout.mjs';

const okEnv = () => ({ ok: true });

// A fake git: `rev-parse HEAD` answers per directory; every call is recorded.
const fakeGit = (heads, { exists = true } = {}) => {
  const calls = [];
  const git = (args) => {
    calls.push(args.join(' '));
    if (args[2] === 'rev-parse') return { status: 0, stdout: `${heads[args[1]]}\n` };
    return { status: 0, stdout: '' };
  };
  return { git, calls, exists: () => exists };
};

test('a stale runtime moves to the checkout HEAD, then the service reinstalls', () => {
  const { git, calls, exists } = fakeGit({ '/co': 'bbb', '/rt': 'aaa' });
  const order = [];
  const ok = installBridge({ checkout: '/co', runtime: '/rt', git, exists, buildEnv: okEnv, reinstall: () => { order.push(calls.length); return true; } });
  assert.deepEqual(ok, { ok: true });
  assert.ok(calls.includes('-C /rt checkout --force --detach bbb'));
  assert.equal(order[0], calls.length, 'the reinstall follows the move');
});

test('a runtime at HEAD is not moved, and the service still reinstalls', () => {
  const { git, calls, exists } = fakeGit({ '/co': 'aaa', '/rt': 'aaa' });
  let reinstalled = 0;
  assert.deepEqual(installBridge({ checkout: '/co', runtime: '/rt', git, exists, buildEnv: okEnv, reinstall: () => ++reinstalled }), { ok: true });
  assert.equal(reinstalled, 1);
  assert.ok(!calls.some((c) => c.includes('checkout')));
});

test('a missing runtime is added as a detached worktree of the checkout before the reinstall', () => {
  const { git, calls, exists } = fakeGit({ '/co': 'aaa' }, { exists: false });
  assert.deepEqual(installBridge({ checkout: '/co', runtime: '/rt', git, exists, buildEnv: okEnv, reinstall: () => true }), { ok: true });
  assert.deepEqual(calls.filter((c) => c.includes('worktree')), ['-C /co worktree add --detach /rt HEAD']);
});

test('a failed move skips the reinstall: the runtime never moves without one, nor a reinstall run stale code', () => {
  const git = (args) => (args[2] === 'rev-parse' ? { status: 0, stdout: args[1] === '/co' ? 'b' : 'a' } : { status: 1, stdout: '' });
  let reinstalled = 0;
  assert.match(installBridge({ checkout: '/co', runtime: '/rt', git, exists: () => true, buildEnv: okEnv, reinstall: () => ++reinstalled }).error, /checkout --force --detach b failed/);
  assert.equal(reinstalled, 0);
});

test('placeRuntime adds a missing worktree at the checkout HEAD and leaves an existing one where it is', () => {
  const missing = fakeGit({}, { exists: false });
  assert.equal(placeRuntime({ checkout: '/co', runtime: '/rt', git: missing.git, exists: missing.exists }), true);
  assert.deepEqual(missing.calls, ['-C /co worktree add --detach /rt HEAD']);
  const present = fakeGit({ '/co': 'bbb', '/rt': 'aaa' });
  assert.equal(placeRuntime({ checkout: '/co', runtime: '/rt', git: present.git, exists: present.exists }), true);
  assert.deepEqual(present.calls, [], 'never moved here: only installBridge moves it, with the reinstall');
  assert.equal(placeRuntime({ checkout: '/co', runtime: '/rt', git: () => ({ status: 128, stdout: '' }), exists: () => false }), false);
});

test('every install builds the runtime env after the move and before the reinstall', () => {
  const { git, exists } = fakeGit({ '/co': 'bbb', '/rt': 'aaa' });
  const order = [];
  const res = installBridge({ checkout: '/co', runtime: '/rt', git, exists,
    buildEnv: (root) => { order.push(`env ${root}`); return { ok: true }; }, reinstall: () => order.push('reinstall') });
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(order, ['env /rt', 'reinstall']);
});

test('a runtime env that cannot be built fails loudly and skips the reinstall', () => {
  const { git, exists } = fakeGit({ '/co': 'aaa', '/rt': 'aaa' });
  let reinstalled = 0;
  const res = installBridge({ checkout: '/co', runtime: '/rt', git, exists,
    buildEnv: () => ({ error: 'uv is not installed' }), reinstall: () => ++reinstalled });
  assert.equal(res.error, 'runtime environment: uv is not installed');
  assert.equal(reinstalled, 0);
});
