import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hooksDrift, applyTemplateHooks } from './settings-hooks.mjs';
import { checkPayloadShape } from './doctor.js';
import { tempDir } from '../shared/temp-dir.mjs';
import { execFileSync } from '../shared/child-process.mjs';

const NEW = { SessionStart: [{ hooks: [{ type: 'command', command: 'node ~/.claude/scripts/hooks/claude-hook.mjs --event SessionStart', timeout: 30 }] }] };
const OLD = { SessionStart: [{ hooks: [{ type: 'command', command: 'node ~/.claude/scripts/hooks/sync-hook.js --pull', timeout: 90 }] }],
  PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node ~/.claude/scripts/hooks/bridge-hook.js' }] }] };

function fixture(live) {
  const dir = tempDir('settings-hooks-');
  const settingsPath = path.join(dir, 'claude_settings.json');
  const templatePath = path.join(dir, 'claude_settings.template.json');
  fs.writeFileSync(settingsPath, JSON.stringify(live, null, 4) + '\n');
  fs.writeFileSync(templatePath, JSON.stringify({ env: {}, hooks: NEW }, null, 4));
  return { dir, settingsPath, templatePath, repo: dir };   // not a git repo: no upstream to trail
}

test('hooksDrift names each event whose wiring differs; key order is not drift', () => {
  assert.deepEqual(hooksDrift({ hooks: OLD }, { hooks: NEW }), ['PostToolUse', 'SessionStart']);
  const reordered = { SessionStart: [{ hooks: [{ timeout: 30, command: NEW.SessionStart[0].hooks[0].command, type: 'command' }] }] };
  assert.deepEqual(hooksDrift({ hooks: reordered }, { hooks: NEW }), []);
  assert.deepEqual(hooksDrift({}, {}), []);
});

test('applyTemplateHooks: the template hooks land, every personal key stays, the hard link survives', () => {
  const f = fixture({ env: { MINE: '1' }, model: 'opus', hooks: OLD });
  const mirror = path.join(f.dir, 'mirror.json');
  fs.linkSync(f.settingsPath, mirror);   // as setup hard-links the payload into ~/.claude without symlink rights
  try {
    assert.deepEqual(applyTemplateHooks(f), { changed: true, events: ['PostToolUse', 'SessionStart'] });
    const live = JSON.parse(fs.readFileSync(f.settingsPath, 'utf8'));
    assert.deepEqual(live, { env: { MINE: '1' }, model: 'opus', hooks: NEW });
    assert.equal(fs.readFileSync(mirror, 'utf8'), fs.readFileSync(f.settingsPath, 'utf8'), 'written in place: the linked name sees it');
    assert.equal(fs.statSync(f.settingsPath).nlink, 2, 'still one file record');
    assert.match(fs.readFileSync(f.settingsPath, 'utf8'), /^\{\n {4}"env"[\s\S]*\}\n$/, 'its 4-space shape and final newline');
    const before = fs.statSync(f.settingsPath).mtimeMs;
    assert.deepEqual(applyTemplateHooks(f), { changed: false, events: [] }, 'idempotent');
    assert.equal(fs.statSync(f.settingsPath).mtimeMs, before, 'an in-sync payload is not rewritten');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('doctor: a payload whose hooks differ from the template is a FAIL naming the door; an equal one is not', () => {
  const f = fixture({ env: {}, hooks: OLD });
  try {
    const [drift] = checkPayloadShape(f.dir, f.dir, ['claude_settings.json']);
    assert.equal(drift?.id, 'payload-hooks-drift');
    assert.equal(drift.level, 'FAIL');
    assert.match(drift.detail, /settings-hooks\.mjs --apply/);
    applyTemplateHooks(f);
    assert.deepEqual(checkPayloadShape(f.dir, f.dir, ['claude_settings.json']), []);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

const gitIn = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', '-c', 'init.templateDir=', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A clone of a bare origin; `behind` commits then land on origin and are fetched (never merged). */
function trailingClone(behind) {
  const dir = tempDir('settings-hooks-git-');
  const origin = path.join(dir, 'origin.git'), clone = path.join(dir, 'clone'), other = path.join(dir, 'other');
  gitIn(dir, 'init', '--bare', '-b', 'main', origin);
  gitIn(dir, 'clone', origin, other);
  gitIn(other, 'commit', '--allow-empty', '-m', 'base');
  gitIn(other, 'push', 'origin', 'HEAD:main');
  gitIn(dir, 'clone', origin, clone);
  for (let i = 0; i < behind; i++) gitIn(other, 'commit', '--allow-empty', '-m', `ahead ${i}`);
  if (behind) { gitIn(other, 'push', 'origin', 'HEAD:main'); gitIn(clone, 'fetch'); }
  return { dir, clone };
}

test('applyTemplateHooks refuses from a checkout behind its upstream, naming the count and the door; nothing is written', () => {
  const f = fixture({ env: {}, hooks: OLD });
  const g = trailingClone(3);
  try {
    const before = fs.readFileSync(f.settingsPath, 'utf8');
    assert.throws(() => applyTemplateHooks({ ...f, repo: g.clone }),
      (e) => /3 commit\(s\) behind origin\/main/.test(e.message) && /fast-forward/i.test(e.message)
        && /pull --ff-only/.test(e.message) && /last fetch/.test(e.message));
    assert.equal(fs.readFileSync(f.settingsPath, 'utf8'), before, 'the shared payload is untouched');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); fs.rmSync(g.dir, { recursive: true, force: true }); }
});

test('applyTemplateHooks applies from a checkout level with its upstream', () => {
  const f = fixture({ env: {}, hooks: OLD });
  const g = trailingClone(0);
  try {
    assert.equal(applyTemplateHooks({ ...f, repo: g.clone }).changed, true);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); fs.rmSync(g.dir, { recursive: true, force: true }); }
});

test('the template deny rows are a floor: a payload missing one drifts, apply adds it and keeps its own rows', () => {
  const tpl = { permissions: { deny: ['AskUserQuestion'] }, hooks: NEW };
  assert.deepEqual(hooksDrift({ permissions: { deny: ['Bash(x)'] }, hooks: NEW }, tpl), ['permissions.deny'], 'PLANTED: a payload without the row');
  assert.deepEqual(hooksDrift({ permissions: { deny: ['Bash(x)', 'AskUserQuestion'] }, hooks: NEW }, tpl), [], 'extra personal rows are not drift');
  const f = fixture({ env: {}, permissions: { allow: ['Read'], deny: ['Bash(x)'] }, hooks: NEW });
  try {
    fs.writeFileSync(f.templatePath, JSON.stringify({ env: {}, ...tpl }, null, 4));
    assert.deepEqual(applyTemplateHooks(f), { changed: true, events: ['permissions.deny'] });
    assert.deepEqual(JSON.parse(fs.readFileSync(f.settingsPath, 'utf8')).permissions, { allow: ['Read'], deny: ['Bash(x)', 'AskUserQuestion'] });
    assert.deepEqual(applyTemplateHooks(f), { changed: false, events: [] }, 'idempotent');
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('setup step: applyHooksStep reports UPDATED, then OK, and ERR on an unreadable payload', async () => {
  const { applyHooksStep } = await import('./settings-hooks.mjs');
  const f = fixture({ model: 'opus', hooks: OLD });
  try {
    assert.match(applyHooksStep(f).line, /^UPDATED .*PostToolUse, SessionStart/);
    assert.deepEqual(applyHooksStep(f), { ok: true, line: `OK    ${f.settingsPath}: hooks already match the template` });
    const r = applyHooksStep({ ...f, settingsPath: path.join(f.dir, 'absent.json') });
    assert.equal(r.ok, false);
    assert.match(r.line, /^ERR   .*absent\.json/);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('setup.js runs the hooks step, so a re-render carries template hooks into the payload', () => {
  const src = fs.readFileSync(new URL('./setup.js', import.meta.url), 'utf8');
  assert.match(src, /applyHooksStep\(/);
});
