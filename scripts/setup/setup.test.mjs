import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  parseSetupArgs,
  adoptSyncDir,
  linkSourceRoot,
  linkEntry,
  sameVolume,
  isHardLinked,
  CLAUDE_LINKS,
  CODEX_LINKS,
  SEAT_LINKS,
} from './setup.js';
import { execFileSync } from '../shared/child-process.mjs';
import { SYNC_PAYLOAD_FILES, readSyncDirPointer } from '../shared/sync-dir.mjs';
import { tempDir } from '../shared/temp-dir.mjs';

const tmp = (p) => tempDir(`setup-${p}-`);
const fakeHome = () => {
  const h = tmp('home');
  fs.mkdirSync(path.join(h, '.claude'), { recursive: true });
  return h;
};

// ── argv parsing ─────────────────────────────────────────────────────────────

test('parseSetupArgs: reads the flags setup understands', () => {
  assert.deepEqual(parseSetupArgs(['--replace']), {
    check: false, replace: true, update: false, initSyncDir: false, syncDir: undefined, syncDirFlagPresent: false,
    machine: undefined, machineFlagPresent: false,
  });
  assert.deepEqual(parseSetupArgs(['--sync-dir', '/x', '--init-sync-dir']), {
    check: false, replace: false, update: false, initSyncDir: true, syncDir: '/x', syncDirFlagPresent: true,
    machine: undefined, machineFlagPresent: false,
  });
  assert.equal(parseSetupArgs(['-r']).replace, true);
  assert.equal(parseSetupArgs(['--check']).check, true);
  assert.equal(parseSetupArgs(['--update']).update, true);
});

test('parseSetupArgs: --machine <NAME>', () => {
  const { machine, machineFlagPresent } = parseSetupArgs(['--machine', 'host-a']);
  assert.deepEqual({ machine, machineFlagPresent }, { machine: 'host-a', machineFlagPresent: true });
  assert.throws(() => parseSetupArgs(['--machine']), /--machine/);
});

test('parseSetupArgs: an unknown or malformed check can never request an installation', () => {
  for (const argv of [['--chek'], ['check'], ['--dry-run'], ['--update', '--chek'], ['--check=false'],
    ['--machine', '--check'], ['--sync-dir'], ['--check', '--replace'], ['--update', '--check'],
    ['--'], ['--machine=--check'], ['--update', '--machine', 'not a name'], ['--update', '--sync-dir='],
    ['--update', '--sync-dir=--check'], ['--sync-dir', ' '], ['--machine', 'a', '--machine', 'b']]) {
    assert.throws(() => parseSetupArgs(argv), /--check/, argv.join(' '));
  }
  assert.equal(parseSetupArgs(['--update', '--machine', 'host-a', '-r']).machine, 'host-a');
});

test('parseSetupArgs: setup() takes options, so a caller cannot leak its own argv', () => {
  // migrate.js calls setup() after parsing its OWN command line. When setup sniffed
  // process.argv directly, `node migrate.js --sync-dir /x` triggered a destructive file
  // move from a tool that advertises link cleanup.
  assert.equal(parseSetupArgs([]).syncDirFlagPresent, false);
});

// ── link table resolution ────────────────────────────────────────────────────

test("linkSourceRoot: base:'sync' resolves under syncDir, everything else under the repo", () => {
  const repoRoot = '/repo';
  const syncDir = '/payload';
  assert.equal(linkSourceRoot({ src: 'skills', base: undefined }, { repoRoot, syncDir }), repoRoot);
  assert.equal(linkSourceRoot({ src: 'claude_settings.json', base: 'sync' }, { repoRoot, syncDir }), syncDir);
});

test('linkSourceRoot: with no sync dir configured every entry resolves in the repo', () => {
  // The zero-config guarantee for users with no cloud storage.
  const repoRoot = '/repo';
  for (const link of [...CLAUDE_LINKS, ...CODEX_LINKS]) {
    assert.equal(linkSourceRoot(link, { repoRoot }), repoRoot, `${link.dest} escaped the repo`);
  }
});

test('exactly the payload files are marked base:sync', () => {
  const sync = [...CLAUDE_LINKS, ...CODEX_LINKS].filter(l => l.base === 'sync');
  assert.deepEqual(sync.filter(l => !l.optional).map(l => l.src).sort(), ['claude_env_settings.json', 'claude_settings.json']);
  // Private payload is synced but optional: a plain clone has none.
  assert.deepEqual(sync.filter(l => l.optional).map(l => l.src), ['private-markers', 'trusted-origins']);
  // codex_config.toml is intentionally NOT a link — it is composed per host.
  assert.equal([...CODEX_LINKS].some(l => l.src === 'codex_config.toml'), false);
});

// ── adoptSyncDir: the destructive move ───────────────────────────────────────

test('adoptSyncDir: moves payload files out of the repo and writes the pointer', () => {
  const home = fakeHome();
  const repoRoot = tmp('repo');
  const target = path.join(tmp('cloud'), 'payload');
  for (const f of SYNC_PAYLOAD_FILES) fs.writeFileSync(path.join(repoRoot, f), `body-of-${f}`);

  const r = adoptSyncDir(target, { repoRoot, home });

  assert.deepEqual(r.moved.sort(), [...SYNC_PAYLOAD_FILES].sort());
  for (const f of SYNC_PAYLOAD_FILES) {
    assert.equal(fs.readFileSync(path.join(target, f), 'utf8'), `body-of-${f}`);
    assert.ok(!fs.existsSync(path.join(repoRoot, f)), `${f} must be MOVED, not copied`);
  }
  assert.equal(readSyncDirPointer(home), path.resolve(target));
});

test('adoptSyncDir: never clobbers an existing sync copy — it is the shared one', () => {
  const home = fakeHome();
  const repoRoot = tmp('repo');
  const target = tmp('cloud');
  fs.writeFileSync(path.join(repoRoot, 'claude_settings.json'), 'STALE repo copy');
  fs.writeFileSync(path.join(target, 'claude_settings.json'), 'REAL shared copy');

  const r = adoptSyncDir(target, { repoRoot, home });

  assert.equal(fs.readFileSync(path.join(target, 'claude_settings.json'), 'utf8'), 'REAL shared copy');
  assert.ok(r.skipped.includes('claude_settings.json'));
  assert.ok(fs.existsSync(path.join(repoRoot, 'claude_settings.json')), 'stale copy is reported, not silently deleted');
});

test('adoptSyncDir: writes the pointer only AFTER the files are in place', () => {
  // If the pointer were written first and a move then threw, the next plain setup run
  // would see a half-populated dir and template-seed the rest into cloud storage.
  const home = fakeHome();
  const repoRoot = tmp('repo');
  const target = path.join(tmp('cloud'), 'payload');
  fs.writeFileSync(path.join(repoRoot, 'claude_settings.json'), 'x');

  assert.equal(readSyncDirPointer(home), null);
  adoptSyncDir(target, { repoRoot, home });
  assert.equal(readSyncDirPointer(home), path.resolve(target));
  assert.ok(fs.existsSync(path.join(target, 'claude_settings.json')));
});

test('adoptSyncDir: is a no-op move when the target IS the repo', () => {
  const home = fakeHome();
  const repoRoot = tmp('repo');
  fs.writeFileSync(path.join(repoRoot, 'claude_settings.json'), 'x');

  const r = adoptSyncDir(repoRoot, { repoRoot, home });
  assert.deepEqual(r.moved, []);
  assert.ok(fs.existsSync(path.join(repoRoot, 'claude_settings.json')));
});

test('adoptSyncDir: is idempotent', () => {
  const home = fakeHome();
  const repoRoot = tmp('repo');
  const target = path.join(tmp('cloud'), 'payload');
  fs.writeFileSync(path.join(repoRoot, 'claude_settings.json'), 'x');

  adoptSyncDir(target, { repoRoot, home });
  const second = adoptSyncDir(target, { repoRoot, home });

  assert.deepEqual(second.moved, [], 'nothing left to move');
  assert.equal(fs.readFileSync(path.join(target, 'claude_settings.json'), 'utf8'), 'x');
});

// ── hard links vs cross-volume copies ────────────────────────────────────────

// A working tree on D: with ~/.claude on C: cannot be hard linked. Find a writable
// root on a different volume so that case can be exercised for real; returns null
// on a single-volume host (macOS), where these tests are skipped.
function secondVolumeTmp() {
  if (process.platform !== 'win32') return null;
  const baseDev = fs.statSync(tempDir('setup-vol-')).dev;
  for (const letter of ['D', 'E', 'F', 'C']) {
    const root = `${letter}:/`;
    try {
      if (!fs.existsSync(root)) continue;
      const dir = tempDir('setup-xvol-', root);
      if (fs.statSync(dir).dev !== baseDev) return dir;
    } catch {
      // Root not writable — try the next one.
    }
  }
  return null;
}

const XVOL = secondVolumeTmp();
const xvolSkip = XVOL ? false : 'needs a second writable volume';
// XVOL sits at a volume root rather than under the temp root; tempDir still removes it at exit.
const HARDLINK = { src: 'config.json', dest: 'config.json', type: 'file', hardlink: true };

test('sameVolume: true within one volume, false across two', { skip: xvolSkip }, () => {
  const a = tmp('vol');
  assert.equal(sameVolume(a, a), true);
  assert.equal(sameVolume(a, XVOL), false);
});

test('linkEntry: a hardlink entry on one volume really is hard linked', () => {
  const src = path.join(tmp('src'), 'config.json');
  const dest = path.join(tmp('dest'), 'config.json');
  fs.writeFileSync(src, '{"a":1}');

  const r = linkEntry(src, dest, HARDLINK, false);
  assert.equal(r.kind, 'hardlink');
  assert.ok(isHardLinked(src, dest));
});

test('linkEntry: across volumes a hardlink entry falls back to a copy, not an error', { skip: xvolSkip }, () => {
  const src = path.join(tmp('src'), 'config.json');
  const dest = path.join(tempDir('dest-', XVOL), 'config.json');
  fs.writeFileSync(src, '{"a":1}');

  const r = linkEntry(src, dest, HARDLINK, false);
  assert.equal(r.kind, 'copy');
  // The consumer rejects symlinks, so the fallback must be a genuine regular file.
  assert.ok(fs.lstatSync(dest).isFile() && !fs.lstatSync(dest).isSymbolicLink());
  assert.equal(fs.readFileSync(dest, 'utf8'), '{"a":1}');
});

test('linkEntry: an up-to-date cross-volume copy is satisfied, not re-reported', { skip: xvolSkip }, () => {
  const src = path.join(tmp('src'), 'config.json');
  const dest = path.join(tempDir('dest-', XVOL), 'config.json');
  fs.writeFileSync(src, '{"a":1}');
  linkEntry(src, dest, HARDLINK, false);

  const second = linkEntry(src, dest, HARDLINK, false);  assert.equal(second.status, 'ok', 'a matching copy is the satisfied state');
  assert.match(second.message, /copy/);
});

test('linkEntry: a drifted cross-volume copy is never overwritten without --replace', { skip: xvolSkip }, () => {
  const src = path.join(tmp('src'), 'config.json');
  const dest = path.join(tempDir('dest-', XVOL), 'config.json');
  fs.writeFileSync(src, '{"a":1}');
  fs.writeFileSync(dest, '{"edited-live":true}');

  const r = linkEntry(src, dest, HARDLINK, false);
  assert.equal(r.status, 'skip');
  assert.match(r.message, /drifted/);
  assert.equal(fs.readFileSync(dest, 'utf8'), '{"edited-live":true}', 'live edits survive');
});

test('linkEntry: --replace re-syncs a drifted copy and keeps the old one', { skip: xvolSkip }, () => {
  const src = path.join(tmp('src'), 'config.json');
  const dest = path.join(tempDir('dest-', XVOL), 'config.json');
  fs.writeFileSync(src, '{"a":1}');
  fs.writeFileSync(dest, '{"edited-live":true}');

  const r = linkEntry(src, dest, HARDLINK, true);
  assert.equal(r.kind, 'copy');
  assert.equal(fs.readFileSync(dest, 'utf8'), '{"a":1}');
  assert.equal(fs.readFileSync(`${dest}.setup-bak`, 'utf8'), '{"edited-live":true}');
});

// claude-hud's config moved from a tracked file to a gitignored per-machine one. On a host
// that pulls that change, the working tree is left holding a plain file whose CONTENT is
// already correct — only its identity is stale. Demanding --replace there would be noise,
// and the same reasoning already applies to the symlink case above.
test('linkEntry: an identical plain file is re-linked, not reported as unlinked', () => {
  const src = path.join(tmp('src'), 'config.json');
  const dest = path.join(tmp('dest'), 'config.json');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(src, '{"a":1}');
  fs.writeFileSync(dest, '{"a":1}');           // same content, different inode

  const r = linkEntry(src, dest, HARDLINK, false);
  assert.equal(r.kind, 'hardlink');
  assert.ok(isHardLinked(src, dest), 'must actually be linked afterwards');
});

test('linkEntry: a plain file with DIFFERENT content is still protected', () => {
  const src = path.join(tmp('src'), 'config.json');
  const dest = path.join(tmp('dest'), 'config.json');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(src, '{"a":1}');
  fs.writeFileSync(dest, '{"edited-live":true}');   // the consumer's own edits

  const r = linkEntry(src, dest, HARDLINK, false);
  // the skip path reports `status`, the success path `kind` — hence the two spellings
  assert.equal(r.status, 'skip', 'local edits must never be overwritten without --replace');
  assert.equal(fs.readFileSync(dest, 'utf8'), '{"edited-live":true}');
});

// The backup path of the cross-volume --replace test above, reached on one volume, so every
// host -- not only a two-volume Windows runner -- checks that a kept copy holding no secret is
// the live edit byte for byte: redaction may rewrite a secret, never the formatting.
test('linkEntry: --replace keeps a secret-free drifted file byte for byte', () => {
  const src = path.join(tmp('src'), 'config.json');
  const dest = path.join(tmp('dest'), 'config.json');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(src, '{"a":1}');
  fs.writeFileSync(dest, '{"edited-live":true}');

  const r = linkEntry(src, dest, HARDLINK, true);
  assert.equal(r.kind, 'hardlink');
  assert.equal(fs.readFileSync(`${dest}.setup-bak`, 'utf8'), '{"edited-live":true}');
});

// ── the per-machine claude-hud config ────────────────────────────────────────

test('ensureClaudeHudConfig: materializes the real config from the tracked template', async () => {
  const { ensureClaudeHudConfig } = await import('./setup.js');
  const repo = tmp('repo');
  const dir = path.join(repo, 'claude_plugins', 'claude-hud');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.template.json'), '{"lineLayout":"compact"}');

  assert.equal(ensureClaudeHudConfig(repo), true);
  assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), '{"lineLayout":"compact"}');
});

test('ensureClaudeHudConfig: never clobbers the machine-tuned config', async () => {
  const { ensureClaudeHudConfig } = await import('./setup.js');
  const repo = tmp('repo');
  const dir = path.join(repo, 'claude_plugins', 'claude-hud');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.template.json'), '{"lineLayout":"compact"}');
  fs.writeFileSync(path.join(dir, 'config.json'), '{"lineLayout":"expanded","maxWidth":120}');

  assert.equal(ensureClaudeHudConfig(repo), false);
  assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'),
    '{"lineLayout":"expanded","maxWidth":120}');
});

test('ensureClaudeHudConfig: repairs a 256-color index written as a string, in place', async () => {
  const { ensureClaudeHudConfig } = await import('./setup.js');
  const repo = tmp('repo');
  const dir = path.join(repo, 'claude_plugins', 'claude-hud');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.template.json'), '{}');
  const real = path.join(dir, 'config.json');
  fs.writeFileSync(real, JSON.stringify({ maxWidth: 120, colors: { custom: '208', label: 'dim', git: '#ff8800' } }));
  const linked = path.join(repo, 'linked.json');
  fs.linkSync(real, linked);   // the ~/.claude side of the hard link

  assert.equal(ensureClaudeHudConfig(repo), true);
  const fixed = JSON.parse(fs.readFileSync(linked, 'utf8'));
  assert.deepEqual(fixed, { maxWidth: 120, colors: { custom: 208, label: 'dim', git: '#ff8800' } });
  assert.equal(ensureClaudeHudConfig(repo), false);
});

test('a seat dir links what Claude Code reads from its config dir, and the base dir plugins', () => {
  assert.deepEqual(SEAT_LINKS.map((l) => l.dest).sort(), ['CLAUDE.md', 'keybindings.json', 'output-styles', 'plugins', 'settings.json', 'skills']);
  const plugins = SEAT_LINKS.find((l) => l.dest === 'plugins');
  assert.equal(linkSourceRoot(plugins, { repoRoot: '/repo', syncDir: '/payload', claudeRoot: '/home/u/.claude' }), '/home/u/.claude');
});

// ── no repo-root mirror of the payload (2026-11-08) ─────────────────────────

test('setup exports no repo-root mirror: the payload is never hard-linked into the checkout', async () => {
  const mod = await import('./setup.js');
  for (const name of ['repoMirrorLinks', 'mirrorPayload']) assert.equal(name in mod, false, name);
});

test('every payload name at the repo root is gitignored and none is tracked', () => {
  const repo = path.resolve(import.meta.dirname, '../..');
  // A stray copy left by the retired repo-root mirror must still never be committed.
  const names = [...new Set([...SYNC_PAYLOAD_FILES, ...CLAUDE_LINKS.filter((l) => l.base === 'sync').map((l) => l.src)])];
  for (const n of [...names, `${names[0]}.setup-bak`]) {
    assert.doesNotThrow(() => execFileSync('git', ['check-ignore', '-q', '--no-index', n], { cwd: repo }), `${n} not ignored`);
  }
  // Planted control: a tracked file is not ignored.
  assert.throws(() => execFileSync('git', ['check-ignore', '-q', '--no-index', 'package.json'], { cwd: repo, stdio: 'pipe' }));
  const tracked = execFileSync('git', ['ls-files', '--', ...names], { cwd: repo, encoding: 'utf8' });
  assert.equal(tracked.trim(), '');
});

test('checkHarnessConfig: agrees after a render, DRIFTs (false) on a hand edit, writes nothing', async () => {
  const { checkHarnessConfig } = await import('./setup.js');
  const { composeCodexConfigFile } = await import('./codex-config-file.mjs');
  const { tempDir } = await import('../shared/temp-dir.mjs');
  const syncDir = tempDir('check-sync-'), dir = tempDir('check-codex-');
  fs.writeFileSync(path.join(syncDir, 'codex_config.toml'), '[features]\nremote_control = true\n');
  fs.writeFileSync(path.join(syncDir, 'claude_env_settings.json'), '{}');
  const hostInputs = { machine: 'WS9', model: 'm', providers: null, remoteControl: false, why: null };
  composeCodexConfigFile({ syncDir, envSettingsPath: path.join(syncDir, 'claude_env_settings.json'), codexDir: dir, hostInputs, readCache: () => ({ cache: null }) });
  const lines = [];
  const scriptsDir = tempDir('check-scripts-');
  const { installCodexHooks } = await import('./codex-hooks.mjs');
  installCodexHooks({ codexDir: dir, scriptsDir });
  assert.equal(checkHarnessConfig({ syncDir, dir, hostInputs, scriptsDir, readCache: () => ({ cache: null }), log: l => lines.push(l) }), true, lines.join('\n'));
  const target = path.join(dir, 'config.toml');
  fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace('remote_control = false', 'remote_control = true'));
  const before = fs.readFileSync(target, 'utf8');
  lines.length = 0;
  assert.equal(checkHarnessConfig({ syncDir, dir, hostInputs, scriptsDir, readCache: () => ({ cache: null }), log: l => lines.push(l) }), false);
  assert.match(lines.join('\n'), /DRIFT[\s\S]*- remote_control = true[\s\S]*\+ remote_control = false/);
  assert.equal(fs.readFileSync(target, 'utf8'), before);
});
