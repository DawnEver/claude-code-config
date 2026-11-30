import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ForgeWake, NEWS_MARKER, awaitArgs } from './forge-wake.mjs';

const NEWS = `TASK-HEARS-ITS-FORGE-EVENTS: ${NEWS_MARKER}:\nPR #7 merged`;
const TIMEOUT = 'TASK-HEARS-ITS-FORGE-EVENTS: nothing in 1200 s; re-arm: python -m dev_lab.dev.forgefeed await --session s';

/** A fake await door answering `results` in order, then blocking until aborted. */
function fakeDoor(results) {
  const sessions = [];
  const run = (session, { signal }) => {
    sessions.push(session);
    if (results.length) return Promise.resolve(results.shift());
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ code: null }), { once: true }));
  };
  return { run, sessions };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test('awaitArgs names the dev-lab await door for the session with a bound', () => {
  assert.deepEqual(awaitArgs('abc', '5min'), ['-m', 'dev_lab.dev.forgefeed', 'await', '--session', 'abc', '--timeout', '5min']);
});

test('news is delivered; a timeout re-arms without delivering', async () => {
  const door = fakeDoor([{ code: 0, stdout: TIMEOUT }, { code: 0, stdout: NEWS + '\n' }]);
  const got = [];
  const wake = new ForgeWake({ session: 's1', deliver: (t) => got.push(t), run: door.run, sleep: async () => {} }).start();
  await settle();
  await wake.stop();
  assert.deepEqual(got, [NEWS]);
  assert.deepEqual(door.sessions, ['s1', 's1', 's1']);
});

test('a refusal surfaces once per distinct text and backs off growing', async () => {
  const refusal = { code: 1, stderr: 'TASK-HEARS-ITS-FORGE-EVENTS: no session to wake' };
  const door = fakeDoor([refusal, refusal, { code: 2, stderr: 'other' }, { code: 0, stdout: NEWS }]);
  const said = [], slept = [], got = [];
  const wake = new ForgeWake({ session: 's', deliver: (t) => got.push(t), refused: (t) => said.push(t), run: door.run,
    sleep: async (ms) => { slept.push(ms); }, backoffMs: [1, 2, 3] }).start();
  await settle();
  await wake.stop();
  assert.deepEqual(said, ['TASK-HEARS-ITS-FORGE-EVENTS: no session to wake', 'other']);
  assert.deepEqual(slept, [1, 2, 3]);
  assert.deepEqual(got, [NEWS]);
});

test('a failed hand-off names the taken events instead of dropping them', async () => {
  const door = fakeDoor([{ code: 0, stdout: NEWS }]);
  const said = [];
  const wake = new ForgeWake({ session: 's', deliver: () => { throw new Error('no channel'); }, refused: (t) => said.push(t), run: door.run }).start();
  await settle();
  await wake.stop();
  assert.match(said[0], /not delivered: no channel\n.*PR #7 merged/s);
});

test('stop aborts the running await and ends the loop', async () => {
  const door = fakeDoor([]);
  const wake = new ForgeWake({ session: 's', deliver: () => {}, run: door.run }).start();
  await settle();
  await wake.stop();
  assert.equal(wake.stopped, true);
  assert.equal(door.sessions.length, 1);
});
