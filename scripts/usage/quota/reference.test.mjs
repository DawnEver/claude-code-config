// Acceptance against the reference: the records ai-lab's `python -m ai_lab.usage` produced for one scripted history
// (fixtures/python-reference.json), replayed here from an empty store and read at the same three times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from '../../shared/temp-dir.mjs';
import { readRecords, recordPayload } from './cli.mjs';

const REF = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'python-reference.json'), 'utf8'));

/** Equal as JSON values, numbers to 1e-9 relative (float order of operations may differ in the last bit). */
function close(actual, expected, where = '$') {
  if (typeof expected === 'number' && typeof actual === 'number') {
    assert.ok(Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected)), `${where}: ${actual} != ${expected}`);
  } else if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual) && actual.length === expected.length, `${where}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
    expected.forEach((e, i) => close(actual[i], e, `${where}[${i}]`));
  } else if (expected && typeof expected === 'object') {
    assert.deepEqual(Object.keys(actual ?? {}).sort(), Object.keys(expected).sort(), `${where}: keys`);
    for (const k of Object.keys(expected)) close(actual[k], expected[k], `${where}.${k}`);
  } else {
    assert.equal(actual, expected, where);
  }
}

test('the reference history replays to the same windows and the same records at three times', () => {
  const root = tempDir();
  const home = path.join(root, 'h');
  const store = path.join(root, 'store');
  const at = (p) => path.join(root, ...p.split('/'));
  fs.mkdirSync(path.join(home, '.claude-team'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude-team', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'A@example.com', organizationName: 'Team A', organizationUuid: 'u1', seatTier: 'pro' } }));
  const agyDir = path.join(home, 'agy');
  fs.mkdirSync(agyDir);
  fs.writeFileSync(path.join(agyDir, 'cli.log'), 'x applyAuthResult: email=g@example.com\n');
  REF.steps.forEach((s, i) => {
    close(recordPayload(s.source, s.payload, store, { now: s.now, dir: s.path && at(s.path), agyDir, home }), s.got, `steps[${i}]`);
  });
  fs.writeFileSync(path.join(store, 'agy-probe.json'), JSON.stringify({ at: REF.steps[0].now, error: { cause: 'c', door: 'd' } }));
  const claudeDirs = [['team', path.join(home, '.claude-team')], ['gone', path.join(home, 'x')]];
  const unroot = (r) => ({ ...r, dirs: r.dirs.map((d) => `<root>/${path.relative(root, d).split(path.sep).join('/')}`) });
  for (const [name, { now, records }] of Object.entries(REF.reads)) {
    const got = readRecords(store, { now, machine: 'm1', claudeDirs, agyDir, home }).map(unroot);
    close(got, records, name);
  }
});
