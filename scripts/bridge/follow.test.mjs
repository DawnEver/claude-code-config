import test from 'node:test';
import assert from 'node:assert/strict';
import { CheckoutFollow, look } from './follow.mjs';

const RUNTIME = '/home/u/runtime', CHECKOUT = '/home/u/config';

/** A git that answers for a checkout and its runtime worktree; `over` replaces an answer by its command. */
function fakeGit(over = {}) {
  const answers = {
    [`${RUNTIME} worktree list --porcelain`]: `worktree ${CHECKOUT}\nHEAD old\n\nworktree ${RUNTIME}\nHEAD old`,
    [`${CHECKOUT} fetch --quiet`]: '',
    [`${CHECKOUT} rev-parse @{upstream}`]: 'new',
    [`${CHECKOUT} rev-parse HEAD`]: 'old',
    [`${RUNTIME} rev-parse HEAD`]: 'old',
    [`${CHECKOUT} rev-parse --abbrev-ref origin/HEAD`]: 'origin/trunk',
    [`${CHECKOUT} rev-parse --abbrev-ref @{upstream}`]: 'origin/trunk',
    [`${CHECKOUT} rev-list --count @{upstream}..HEAD`]: '0',
    [`${CHECKOUT} status --porcelain --untracked-files=no`]: '',
    ...over,
  };
  return async ([, dir, ...args]) => {
    const key = `${dir} ${args.join(' ')}`;
    assert.ok(key in answers, `an unexpected git call: ${key}`);
    return answers[key] === null ? { status: 1, stdout: '' } : { status: 0, stdout: answers[key] };
  };
}

test('a clean checkout behind its branch moves, and so does a runtime somebody left behind a pulled one', async () => {
  assert.equal((await look({ runtime: RUNTIME, git: fakeGit() })).due, true);
  assert.equal((await look({ runtime: RUNTIME, git: fakeGit({ [`${CHECKOUT} rev-parse HEAD`]: 'new' }) })).due, true);
  const current = fakeGit({ [`${CHECKOUT} rev-parse HEAD`]: 'new', [`${RUNTIME} rev-parse HEAD`]: 'new' });
  assert.deepEqual(await look({ runtime: RUNTIME, git: current }), { checkout: CHECKOUT, target: 'new', due: false });
});

test('local work, another branch and a failed fetch leave it where it is, each with its reason', async () => {
  const cases = [
    [{ [`${CHECKOUT} status --porcelain --untracked-files=no`]: ' M uv.lock' }, /uncommitted changes/],
    [{ [`${CHECKOUT} rev-list --count @{upstream}..HEAD`]: '2' }, /2 commit\(s\) its upstream lacks/],
    [{ [`${CHECKOUT} rev-parse --abbrev-ref @{upstream}`]: 'origin/pr/x' }, /follows origin\/pr\/x/],
    [{ [`${CHECKOUT} fetch --quiet`]: null }, /fetch failed/],
    [{ [`${CHECKOUT} rev-parse @{upstream}`]: null }, /no upstream/],
    [{ [`${RUNTIME} worktree list --porcelain`]: null }, /no worktree/],
  ];
  for (const [over, why] of cases) {
    const found = await look({ runtime: RUNTIME, git: fakeGit(over) });
    assert.equal(found.due, false);
    assert.match(found.why, why);
  }
});

test('a target is tried once by a daemon, and a standing reason is said once', async () => {
  const said = [], started = [];
  const follow = new CheckoutFollow({ runtime: RUNTIME, git: fakeGit(), log: (l) => said.push(l), update: (c) => started.push(c) });
  assert.equal(await follow.tick(), true);
  assert.equal(await follow.tick(), false);
  assert.deepEqual(started, [CHECKOUT]);
  const dirty = new CheckoutFollow({ runtime: RUNTIME, git: fakeGit({ [`${CHECKOUT} status --porcelain --untracked-files=no`]: ' M a' }), log: (l) => said.push(l), update: () => assert.fail('moved over local work') });
  await dirty.tick();
  await dirty.tick();
  assert.equal(said.filter((l) => l.includes('uncommitted')).length, 1);
});
