import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOwnEnv, devLabSource, requiresPython } from './own-env.mjs';
import { OWN_ROOT } from '../shared/own-python.mjs';

const SOURCE = 'dev-lab @ git+https://github.com/DawnEver/dev-lab.git@integrate/main';

test('the dev-lab source is read from this checkout\'s pyproject, never restated', () => {
  assert.equal(devLabSource(), SOURCE);
});

// 2026-11-29: `uv sync --frozen` rebuilt <root>/.venv IN PLACE while ccc sessions ran their launcher from it;
// Windows refused to remove .venv\Scripts (os error 5). The family door builds beside and repoints the link.
test('setup builds its own environment through the family door, beside the live one', () => {
  let called;
  let options;
  const res = buildOwnEnv({ run: (cmd, args, opts) => { called = [cmd, ...args]; options = opts; return { status: 0, stdout: '', stderr: '' }; } });
  // 2026-11-29: setup ran dep from another cwd and dep refused (a primary checkout's env moves only from it).
  assert.equal(options.cwd, OWN_ROOT);
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(called, ['uv', 'run', '--no-project', '--python', '>=3.14,<3.15', '--with', SOURCE, 'python', '-m', 'dev_lab.dev.dep', '--bootstrap', OWN_ROOT]);
  // 2026-11-29: without --python uv picked 3.13 and could not resolve dev-lab (>=3.14): the root's requires-python.
  assert.equal(called[called.indexOf('--python') + 1], requiresPython({ root: OWN_ROOT }));
  assert.ok(!called.includes('sync'), 'no in-place uv sync: nothing deletes the env a live process runs from');
});

test('a missing uv or a refused build refuses by name, quoting the door\'s reason', () => {
  assert.match(buildOwnEnv({ run: () => ({ error: Object.assign(new Error('spawn uv ENOENT'), { code: 'ENOENT' }) }) }).error, /uv is not installed/);
  const refused = buildOwnEnv({ run: () => ({ status: 1, stdout: 'building\nREFUSED: .venv built but not published: held by pid 7\n', stderr: '' }) });
  assert.match(refused.error, /dev_lab\.dev\.dep --bootstrap .* failed: REFUSED: .venv built but not published: held by pid 7/);
});
