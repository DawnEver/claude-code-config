import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bridgeServers, runsFrom, fastForward, runUpdate } from './live-update.mjs';

const CO = String.raw`C:\co`;
const table = new Map([
  [10, { ppid: 1, cmd: String.raw`node C:\co\claude_plugins\session-bridge\server.mjs` }],
  [11, { ppid: 1, cmd: String.raw`"C:\Program Files\nodejs\node.exe" "C:\Users\u\.claude\bridge\runtime\claude_plugins\session-bridge\server.mjs"` }],
  [12, { ppid: 1, cmd: String.raw`node C:\co\scripts\bridge\daemon.mjs` }],
  [13, { ppid: 1, cmd: 'node /home/u/cc/claude_plugins/session-bridge/server.mjs' }],
]);

// A fake git answering HEAD from a queue; every call is recorded.
const fakeGit = ({ heads = ['aaa', 'bbb'], fail = null } = {}) => {
  const calls = [];
  const git = (args) => {
    calls.push(args.slice(2).join(' '));
    if (fail && args.includes(fail)) return { status: 1, stdout: '', stderr: `${fail} refused` };
    if (args[2] === 'rev-parse') return { status: 0, stdout: heads.shift() ?? 'bbb', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  return { git, calls };
};

test('bridgeServers finds every channel server and the file it runs, quoted or not; a daemon is not one', () => {
  const servers = bridgeServers(table);
  assert.deepEqual(servers.map((s) => s.pid), [10, 11, 13]);
  assert.ok(runsFrom(servers[0].server, CO));
  assert.ok(!runsFrom(servers[1].server, CO));
  assert.ok(runsFrom(servers[2].server, '/home/u/cc'));
});

test('fastForward fetches, then merges its upstream fast-forward only', () => {
  const { git, calls } = fakeGit();
  assert.deepEqual(fastForward({ checkout: '/co', git }), { ok: true, before: 'aaa', after: 'bbb' });
  assert.deepEqual(calls, ['rev-parse HEAD', 'fetch --quiet', 'merge --ff-only @{upstream}', 'rev-parse HEAD']);
});

test('a checkout that cannot fast-forward refuses with the reason and never runs setup', () => {
  const { git } = fakeGit({ fail: 'merge' });
  const lines = [];
  let reran = 0;
  assert.equal(runUpdate({ checkout: '/co', table, git, rerun: () => ++reran, log: (l) => lines.push(l) }), 1);
  assert.equal(reran, 0);
  assert.match(lines[0], /^ERR {3}update: cannot fast-forward.*merge refused/);
});

test('a checkout held by a live channel server is moved anyway, its new setup runs, and the server is named, never stopped', () => {
  const { git } = fakeGit();
  const lines = [];
  let reran = 0;
  assert.equal(runUpdate({ checkout: CO, table, git, rerun: () => { reran++; return 0; }, log: (l) => lines.push(l) }), 0);
  assert.equal(reran, 1);
  assert.match(lines[0], /aaa -> bbb/);
  const notes = lines.filter((l) => l.startsWith('NOTE'));
  assert.equal(notes.length, 1);
  assert.ok(notes[0].includes(`pid 10 still runs from ${CO}`));
  assert.match(notes[0], /next launch runs from the runtime worktree/);
});

test('the new setup\'s status is the door\'s status', () => {
  assert.equal(runUpdate({ checkout: '/co', table: new Map(), git: fakeGit().git, rerun: () => 1, log: () => {} }), 1);
});
