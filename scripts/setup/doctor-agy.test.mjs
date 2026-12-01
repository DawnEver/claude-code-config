import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkAgyConfig, checkRuleFileSize } from './doctor.js';
import { installAgyConfig, installAgyPermissions } from './agy-config.mjs';
import { tempDir } from '../shared/temp-dir.mjs';

test('checkAgyConfig: silent without agy, FAIL on missing hook or legacy session-bridge MCP, WARN until a hook ran', t => {
  const home = tempDir('doctor-agy-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agyHome = path.join(home, '.gemini', 'config');
  const scriptsDir = path.join(home, '.claude', 'scripts');
  const marketDir = path.join(home, 'family', 'cc-market');
  assert.deepEqual(checkAgyConfig({ agyHome, scriptsDir, marketDir }), []);
  fs.mkdirSync(agyHome, { recursive: true });
  fs.writeFileSync(path.join(agyHome, 'mcp_config.json'), JSON.stringify({
    mcpServers: { 'session-bridge': { command: 'node', args: ['C:/repo/claude_plugins/session-bridge/server.mjs'] } },
  }));
  const ids = checkAgyConfig({ agyHome, scriptsDir, marketDir }).map(f => f.id);
  assert.ok(ids.includes('agy-native-hooks') && ids.includes('agy-mcp'));
  installAgyConfig({ agyDir: agyHome, scriptsDir, marketDir, smoke: () => ({ ok: true }) });
  assert.deepEqual(checkAgyConfig({ agyHome, scriptsDir, marketDir }).map(f => f.level), ['WARN']);
});

test('checkRuleFileSize: passes under 24,000 bytes and FAILs when AGENTS.md or GLOBAL-AGENTS.md exceeds it', t => {
  const root = tempDir('doctor-rulesize-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'short\n');
  fs.writeFileSync(path.join(root, 'GLOBAL-AGENTS.md'), 'short\n');
  assert.deepEqual(checkRuleFileSize(root), []);
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'x'.repeat(24001));
  const f = checkRuleFileSize(root);
  assert.equal(f.length, 1);
  assert.equal(f[0].id, 'rule-file-size');
  assert.equal(f[0].level, 'FAIL');
});

test('checkAgyConfig: FAIL agy-trust while a declared checkout is not an agy trusted workspace', t => {
  const home = tempDir('doctor-agy-trust-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agyHome = path.join(home, '.gemini', 'config');
  const scriptsDir = path.join(home, '.claude', 'scripts');
  const lab = path.join(home, 'lab');
  fs.mkdirSync(lab);
  installAgyConfig({ agyDir: agyHome, scriptsDir, marketDir: null, smoke: () => ({ ok: true }) });
  const trust = () => checkAgyConfig({ agyHome, scriptsDir, repos: { lab } }).filter(f => f.id === 'agy-trust');
  assert.equal(trust().length, 1);
  assert.match(trust()[0].message ?? JSON.stringify(trust()[0]), /lab/);
  const settings = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ trustedWorkspaces: [lab] }));
  assert.deepEqual(trust(), []);
});

test('checkAgyConfig: FAIL agy-permissions when Claude shell rows are not projected into agy settings.json', t => {
  const home = tempDir('doctor-agy-perms-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agyHome = path.join(home, '.gemini', 'config');
  const scriptsDir = path.join(home, '.claude', 'scripts');
  const claudeSettingsFile = path.join(home, '.claude', 'settings.json');
  const settingsFile = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const ledgerFile = path.join(agyHome, 'harness-hooks', 'permissions.json');
  fs.mkdirSync(path.dirname(claudeSettingsFile), { recursive: true });
  fs.writeFileSync(claudeSettingsFile, JSON.stringify({ permissions: { allow: ['Bash'], deny: ['Bash(git push --force*)'] } }));
  installAgyConfig({ agyDir: agyHome, scriptsDir, marketDir: null, smoke: () => ({ ok: true }) });
  const perms = () => checkAgyConfig({ agyHome, scriptsDir, settingsFile, claudeSettingsFile }).filter(f => f.id === 'agy-permissions');
  assert.equal(perms().length, 1);
  assert.equal(perms()[0].level, 'FAIL');
  installAgyPermissions({ settingsFile, claudeSettingsFile, ledgerFile });
  assert.deepEqual(perms(), []);
});
