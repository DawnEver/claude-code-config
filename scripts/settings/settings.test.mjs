// Tests for scripts/settings/settings.mjs -- the one door onto the shared settings file.
// Every test uses a temp settings file; the real ~/.claude file is never touched.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runSettings } from './settings.mjs';
import { tempDir } from '../shared/temp-dir.mjs';

function fixture(value = { bridge: { allow: ['a'], name: 'x' }, other: 1 }) {
  const dir = tempDir('cc-settings-');
  const file = join(dir, 'claude_env_settings.json');
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  return { dir, file, read: () => JSON.parse(readFileSync(file, 'utf8')), raw: () => readFileSync(file, 'utf8') };
}

test('get prints the value at a dotted path', () => {
  const f = fixture();
  assert.deepEqual(runSettings(['get', 'bridge.allow'], { file: f.file }), { ok: true, out: '[\n  "a"\n]' });
});

test('get redacts secret-looking keys at any depth', () => {
  const f = fixture({ fabric: { token: 'Y7k', nested: { apiKey: 's', ok: 1 } } });
  const r = runSettings(['get', 'fabric'], { file: f.file });
  assert.ok(!r.out.includes('Y7k') && !r.out.includes('"s"'));
  assert.match(r.out, /"token": "<redacted>"/);
  assert.equal(runSettings(['get', 'fabric.token'], { file: f.file }).out, '<redacted>');
});

test('set writes JSON at a path, keeps every other key, 2-space and trailing newline', () => {
  const f = fixture();
  assert.equal(runSettings(['set', 'bridge.new.deep', '{"k":2}'], { file: f.file }).ok, true);
  assert.deepEqual(f.read(), { bridge: { allow: ['a'], name: 'x', new: { deep: { k: 2 } } }, other: 1 });
  assert.equal(f.raw(), JSON.stringify(f.read(), null, 2) + '\n');
  assert.deepEqual(readdirSync(f.dir), ['claude_env_settings.json']);
});

test('add appends to a list only if absent; remove and replace edit the list', () => {
  const f = fixture();
  runSettings(['add', 'bridge.allow', '"b"'], { file: f.file });
  runSettings(['add', 'bridge.allow', '"b"'], { file: f.file });
  assert.deepEqual(f.read().bridge.allow, ['a', 'b']);
  runSettings(['replace', 'bridge.allow', '"a"', '"c"'], { file: f.file });
  assert.deepEqual(f.read().bridge.allow, ['c', 'b']);
  runSettings(['remove', 'bridge.allow', '"b"'], { file: f.file });
  assert.deepEqual(f.read().bridge.allow, ['c']);
});

test('add creates an absent list', () => {
  const f = fixture();
  runSettings(['add', 'bridge.fresh', '1'], { file: f.file });
  assert.deepEqual(f.read().bridge.fresh, [1]);
});

test('remove/replace refuse an absent path or element, naming the cause', () => {
  const f = fixture();
  const before = f.raw();
  for (const argv of [['remove', 'bridge.none', '1'], ['remove', 'bridge.allow', '"z"'], ['replace', 'nope.x', '1', '2']]) {
    const r = runSettings(argv, { file: f.file });
    assert.equal(r.ok, false);
    assert.match(r.err, /absent|not in/);
  }
  assert.equal(f.raw(), before);
});

test('a value that is not JSON is refused with the door', () => {
  const f = fixture();
  const r = runSettings(['set', 'bridge.name', 'bare'], { file: f.file });
  assert.equal(r.ok, false);
  assert.match(r.err, /not JSON.*'"bare"'/s);
});

test('a target changed between read and write is refused, unwritten', () => {
  const f = fixture();
  const r = runSettings(['set', 'other', '2'], {
    file: f.file,
    beforeWrite: () => writeFileSync(f.file, JSON.stringify({ other: 9 }, null, 2) + '\n'),
  });
  assert.equal(r.ok, false);
  assert.match(r.err, /changed under you.*re-run/s);
  assert.deepEqual(f.read(), { other: 9 });
});

test('an unknown verb or missing argument prints the usage', () => {
  const f = fixture();
  assert.match(runSettings(['frob'], { file: f.file }).err, /usage: .*get <dotted\.path>/s);
  assert.match(runSettings(['set', 'a'], { file: f.file }).err, /usage/);
});

test('get never redacts an *ApiKeyEnv: it holds an env var name, not a secret', () => {
  const f = fixture({ providers: { deepseek: { claudeApiKeyEnv: 'ANTHROPIC_API_KEY', apiKey: 's' } } });
  const out = JSON.parse(runSettings(['get', 'providers.deepseek'], { file: f.file }).out);
  assert.deepEqual(out, { claudeApiKeyEnv: 'ANTHROPIC_API_KEY', apiKey: '<redacted>' });
});
