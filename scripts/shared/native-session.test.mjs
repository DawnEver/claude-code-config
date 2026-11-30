import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'fs';
import { createHash } from 'crypto';
import { displayNames } from './native-session.mjs';
import { ownPython } from './own-python.mjs';

const fake = (out) => (py, args, opts) => ({ status: 0, stdout: JSON.stringify(out(JSON.parse(opts.input))) });

test('every identity is sent in one call with the machine', () => {
  const r = displayNames(['claude:a', 'codex:b'], 'host-a', { python: 'py', run: fake(({ machine, identities }) =>
    Object.fromEntries(identities.map(i => [i, `${machine}:${i}`]))) });
  assert.deepEqual(r, { 'claude:a': 'host-a:claude:a', 'codex:b': 'host-a:codex:b' });
});

test('a failing door throws naming it', () => {
  assert.throws(() => displayNames(['claude:a'], 'h', { python: 'py', run: () => ({ status: 1, stderr: 'boom\n' }) }),
    /boom; door: dev_lab\.dev\.native_session\.display_name/);
  assert.throws(() => displayNames(['claude:a'], 'h', { python: 'py', run: () => ({ error: new Error('ENOENT') }) }), /ENOENT/);
});

test('the real door: <machine> · <agent> · six hex of sha256(native id)', { skip: !existsSync(ownPython()) && 'no own interpreter' }, () => {
  const native = '0d6f1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b';
  const r = displayNames([`claude:${native}`], 'host-a');
  assert.equal(r[`claude:${native}`], `host-a · claude · ${createHash('sha256').update(native).digest('hex').slice(0, 6)}`);
});

test('the real door widens a colliding suffix and leaves out a refused identity', { skip: !existsSync(ownPython()) && 'no own interpreter' }, () => {
  const r = displayNames(['claude:a', 'codex:b', 'claude:not a native id'], 'h');
  assert.deepEqual(Object.keys(r), ['claude:a', 'codex:b']);
  assert.match(r['codex:b'], /^h · codex · [0-9a-f]{6,}$/);
});
