/**
 * Every process cc-config starts goes through ONE door, `scripts/shared/child-process.mjs` (user ruling D232):
 * a console child of a console-less parent (the bridge daemon, a detached sender, a hook) flashes a window
 * unless it is started with `windowsHide: true`. A module importing `child_process` around the door is that
 * flash again, so the scan below refuses it everywhere the repo keeps code.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync, hiddenArgs, windowlessSpawn, TRAMPOLINE } from './child-process.mjs';
import { openSync, closeSync, existsSync } from 'node:fs';
import { tempDir } from './temp-dir.mjs';
import { rmSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const DOOR = 'scripts/shared/child-process.mjs';
/** This guard itself: its planted controls spell every raw import shape as text. */
const SELF = 'scripts/shared/child-process.test.mjs';
/** An import, a dynamic import or a require naming the raw module (a string literal, so text inside a template counts). */
const RAW = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"](?:node:)?child_process['"]/g;
/** Text the raw module may appear in: a generated inline command that runs in another interpreter, with its reason. */
const STANDALONE = {
  'scripts/setup/codex-hooks.mjs': 'a `node -e` body Codex runs as text; it passes windowsHide itself',
};

export const rawImports = (text) => [...text.matchAll(RAW)].map((m) => text.slice(0, m.index).split('\n').length);

function codeFiles() {
  const out = execFileSync('git', ['ls-files', '--', 'scripts', 'claude_plugins', 'skills', 'system-prompt'], { cwd: ROOT, encoding: 'utf8' });
  return out.split('\n').filter((f) => /\.(m|c)?js$/.test(f));
}

test('every process in the repo starts through the windowless door', () => {
  const files = codeFiles();
  assert.ok(files.length > 100, `scanned only ${files.length} files: the corpus moved`);
  const found = files
    .filter((f) => f !== DOOR && f !== SELF && !(f in STANDALONE))
    .flatMap((f) => rawImports(readFileSync(join(ROOT, f), 'utf8')).map((line) => `${f}:${line}`));
  assert.deepEqual(found, [], `import these from ${DOOR} (windowsHide): ${found.join(', ')}`);
  for (const f of Object.keys(STANDALONE)) {
    assert.match(readFileSync(join(ROOT, f), 'utf8'), /windowsHide:\s*true/, `${f} must hide its own spawn`);
  }
});

test('the planted control: each raw import shape is flagged and the door is not', () => {
  for (const body of ["import { spawn } from 'child_process';", "import { spawn } from \"node:child_process\";",
    "const m = await import('node:child_process');", "require('child_process').spawnSync('x')"]) {
    assert.equal(rawImports(body).length, 1, body);
  }
  assert.equal(rawImports("import { spawn } from './child-process.mjs';").length, 0);
  assert.equal(relative(ROOT, join(ROOT, DOOR)).replace(/\\/g, '/'), DOOR);
});

test('the door hides the window and keeps every caller option', () => {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'utf8' });
  assert.equal(r.stdout, 'ok');
  const env = spawnSync(process.execPath, ['-e', 'process.stdout.write(process.env.X)'],
    { encoding: 'utf8', env: { ...process.env, X: 'kept' } });
  assert.equal(env.stdout, 'kept');
  assert.equal(execFileSync(process.execPath, ['-e', 'process.stdout.write("f")'], { encoding: 'utf8' }), 'f');
});

test('hiddenArgs adds windowsHide to every call shape, and an explicit false stays false', () => {
  const cb = () => {};
  assert.deepEqual(hiddenArgs(['git']), ['git', [], { windowsHide: true }]);
  assert.deepEqual(hiddenArgs(['git', ['status']]), ['git', ['status'], { windowsHide: true }]);
  assert.deepEqual(hiddenArgs(['git', { cwd: 'x' }]), ['git', [], { windowsHide: true, cwd: 'x' }]);
  assert.deepEqual(hiddenArgs(['git', ['s'], { cwd: 'x' }, cb]), ['git', ['s'], { windowsHide: true, cwd: 'x' }, cb]);
  assert.deepEqual(hiddenArgs(['git', ['s'], cb]), ['git', ['s'], { windowsHide: true }, cb]);
  assert.deepEqual(hiddenArgs(['git', ['s'], { windowsHide: false }]), ['git', ['s'], { windowsHide: false }]);
  assert.deepEqual(hiddenArgs(['echo hi', cb], { argv: false }), ['echo hi', { windowsHide: true }, cb]);
});

test('a detached Windows spawn goes through the trampoline; elsewhere and attached it is untouched', () => {
  const opts = { detached: true, stdio: 'ignore', windowsHide: true, cwd: 'c', shell: true };
  const [file, args, options] = windowlessSpawn(['py', ['-m', 'x'], opts], { platform: 'win32', node: 'node' });
  assert.equal(file, 'node');
  assert.deepEqual(args, ['-e', TRAMPOLINE, JSON.stringify(['py', ['-m', 'x'], { shell: true }])]);
  assert.deepEqual(options, { detached: true, stdio: 'ignore', windowsHide: true, cwd: 'c' });
  assert.deepEqual(windowlessSpawn(['py', [], opts], { platform: 'linux' }), ['py', [], opts]);
  const attached = { stdio: 'ignore', windowsHide: true };
  assert.deepEqual(windowlessSpawn(['py', [], attached], { platform: 'win32' }), ['py', [], attached]);
});

test('a detached child gets its piped stdin, writes its stdout file, and reports its exit code', async (t) => {
  const dir = tempDir('child-process-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outFile = join(dir, 'out.txt');
  const out = openSync(outFile, 'w');
  const child = spawn(process.execPath, ['-e',
    "let d='';process.stdin.on('data',x=>d+=x).on('end',()=>{process.stdout.write('got:'+d);process.exit(3)})"],
  { detached: true, stdio: ['pipe', out, out] });
  closeSync(out);
  child.stdin.end('PAYLOAD');
  const code = await new Promise((done) => child.on('exit', done));
  assert.equal(code, 3);
  assert.ok(existsSync(outFile));
  assert.equal(readFileSync(outFile, 'utf8'), 'got:PAYLOAD');
});
