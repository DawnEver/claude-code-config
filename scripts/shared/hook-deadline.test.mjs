// A hook that hangs ends itself at its deadline and leaves no child behind -- REAL processes, planted hangs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from './child-process.mjs';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const MODULE = new URL('./hook-deadline.mjs', import.meta.url).href;
const ENTRY = fileURLToPath(new URL('../hooks/claude-hook.mjs', import.meta.url));

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Run `args` with a stdin that is never closed (the planted hang); resolve its exit code, stderr and wall time. */
function hang(args) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], cwd: HERE });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const backstop = setTimeout(() => child.kill(), 30000);
    child.on('exit', (code) => { clearTimeout(backstop); resolve({ code, out, err, ms: Date.now() - started }); });
  });
}

// The planted hook: owns a sleeping child, prints its pid, arms a 1.5 s deadline, then waits on stdin forever.
const PLANTED = `
import { spawn } from './child-process.mjs';
import { armDeadline, own } from '${MODULE}';
const child = own(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'],
  { stdio: 'ignore', detached: process.platform !== 'win32', windowsHide: true }));
process.stdout.write(String(child.pid) + '\\n');
armDeadline('planted hang', 1500);
process.stdin.resume();
`;

test('a planted hang ends itself at its deadline, one line naming why, and its child is gone', async () => {
  const { code, out, err, ms } = await hang(['--input-type=module', '-e', PLANTED]);
  const pid = Number(out.trim());
  try {
    assert.equal(code, 0);
    assert.match(err, /\[deadline\] planted hang: ended itself at its 1\.5 s deadline/);
    assert.ok(ms < 15000, `it took ${ms} ms`);
    for (let n = 0; n < 50 && alive(pid); n += 1) await new Promise((done) => setTimeout(done, 100));
    assert.equal(alive(pid), false, `the owned child ${pid} outlived its hook`);
  } finally {
    if (alive(pid)) process.kill(pid);
  }
});

test('the hook entry never waits on an unclosed stdin past its own deadline', async () => {
  const { code, err, ms } = await hang([ENTRY, '--event', 'Notification']);
  assert.equal(code, 0);
  assert.match(err, /\[deadline\] claude-hook --event Notification --lane foreground: ended itself/);
  assert.ok(ms < 15000, `it took ${ms} ms`);
});
