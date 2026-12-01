import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { wrapperPaths, removeLegacyProfileSources } from './install-cli-wrappers.js';
import { tempDir } from '../shared/temp-dir.mjs';

test('Windows wrapper paths include cmd and extensionless Git Bash entry points', () => {
  assert.deepEqual(wrapperPaths('C:\\host-bin', 'codc', true), [
    path.join('C:\\host-bin', 'codc.cmd'), path.join('C:\\host-bin', 'codc'),
  ]);
});

test('macOS and Linux use one extensionless executable wrapper', () => {
  assert.deepEqual(wrapperPaths('/usr/local/bin', 'codc', false), [path.join('/usr/local/bin', 'codc')]);
});

test('legacy profile source removal preserves unrelated content on Windows and POSIX', () => {
  const home = tempDir('wrapper-profile-');
  const win = path.join(home, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1');
  const zsh = path.join(home, '.zshrc');
  fs.mkdirSync(path.dirname(win), { recursive: true });
  fs.writeFileSync(win, 'keep\r\n. ~/.claude/scripts/runtime/aliases.ps1\r\n');
  fs.writeFileSync(zsh, 'keep\n. ~/.claude/scripts/runtime/aliases.sh\n');
  removeLegacyProfileSources(home, 'win32');
  removeLegacyProfileSources(home, 'darwin');
  assert.doesNotMatch(fs.readFileSync(win, 'utf8'), /aliases\.ps1/);
  assert.doesNotMatch(fs.readFileSync(zsh, 'utf8'), /aliases\.sh/);
  assert.match(fs.readFileSync(win, 'utf8'), /keep/);
  assert.match(fs.readFileSync(zsh, 'utf8'), /keep/);
});

// 2026-11-29: setup ran in a console opened before agy's install, `where agy` missed it, and agyc was skipped.
// The bin dir comes from ai-lab's one locator (PATH, then each agent's install dirs), under cc-config's python.
test('an agent binary is located through ai-lab, and a miss is null', async () => {
  const { locateBinDir } = await import('./install-cli-wrappers.js');
  const seen = [];
  const found = path.join('opt', 'agy', 'bin', 'agy');
  const dir = locateBinDir('agy', (name) => { seen.push(name); return `${found}\n`; });
  assert.equal(dir, path.dirname(found));
  assert.deepEqual(seen, ['agy']);
  assert.equal(locateBinDir('agy', () => { throw new Error('agy is not installed'); }), null);
});
