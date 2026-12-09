import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { LandingReader, landingConditions, landingConfig, landingRepos } from './landing.mjs';
import { tempDir } from '../shared/temp-dir.mjs';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const H = 3600000;
const iso = (ms) => new Date(ms).toISOString();
const report = (repos) => ({ schema: 1, repos });
const GREEN = { name: 'o/green', open: 0, oldest_s: null, blocker: null, red_since: null, rules: [] };
const RED = { name: 'o/red', open: 3, oldest_s: 7200, blocker: 'tests/base FAIL', red_since: iso(NOW - 5 * H), rules: [] };
const RULED = { name: 'o/ruled', open: 1, oldest_s: 60, blocker: null, red_since: iso(NOW - H), rules: ['main: required review blocks a normal merge'] };

test('config: off unless the local layer declares a command; the cadence is minutes', () => {
  assert.equal(landingConfig(undefined), null);
  assert.equal(landingConfig({}), null);
  assert.deepEqual(landingConfig({ command: ['py', '-m', 'door'] }), { command: ['py', '-m', 'door'], everyMs: 5 * 60000 });
  assert.equal(landingConfig({ command: ['py'], everyMinutes: 15 }).everyMs, 15 * 60000);
  assert.throws(() => landingConfig({ command: 'py -m door' }), /command.*argv/);
  assert.throws(() => landingConfig({ command: ['py'], everyMinutes: 0 }), /everyMinutes/);
});

test('report: another schema is refused naming the fix; nameless repos are dropped', () => {
  assert.throws(() => landingRepos({ schema: 2, repos: [] }), /schema 2 is not 1/);
  assert.deepEqual(landingRepos(report([GREEN, { open: 1 }])), [GREEN]);
});

test('conditions: red only past 4 h, and each blocking rule', () => {
  const c = landingConditions([GREEN, RED, RULED], NOW);
  assert.deepEqual(c.map((x) => x.alert), [
    { kind: 'landing-red', repo: 'o/red', since: RED.red_since, blocker: 'tests/base FAIL' },
    { kind: 'landing-rule', repo: 'o/ruled', rule: RULED.rules[0] },
  ]);
});

test('reader: once per condition, across a hand-over; recovery clears it so a return alerts again', async () => {
  const dir = tempDir('landing-');
  const stateFile = path.join(dir, 'state.json');
  let now = NOW, out = report([GREEN, RED, RULED]);
  const raised = [];
  const make = () => new LandingReader({ command: ['door'], everyMs: 60000, stateFile, raise: (a) => raised.push(a), run: async () => JSON.stringify(out), now: () => now });
  const r = make();
  await r.tick();
  assert.deepEqual(raised.map((a) => a.kind), ['landing-red', 'landing-rule']);
  assert.ok(raised.every((a) => /^land-[a-f0-9]{12}$/.test(a.id)));
  assert.deepEqual(r.view(), { at: NOW, repos: [GREEN, RED, RULED] });
  now += 60000;
  await make().tick();
  assert.equal(raised.length, 2, 'a standing condition is not alerted again by the next daemon');
  out = report([GREEN, { ...RED, red_since: null }, { ...RULED, rules: [] }]);
  await r.tick();
  out = report([GREEN, RED, RULED]);
  await r.tick();
  assert.equal(raised.length, 4, 'recovered, then back: alerted again');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reader: a failed read keeps the last report and logs why', async () => {
  const logs = [];
  const dir = tempDir('landing-');
  const r = new LandingReader({ command: ['door'], everyMs: 60000, stateFile: path.join(dir, 's.json'), log: (m) => logs.push(m), run: async () => { throw new Error('no forge'); }, now: () => NOW });
  await r.tick();
  assert.equal(r.view(), null);
  assert.match(logs[0], /landing: read failed \(no forge\)/);
  fs.rmSync(dir, { recursive: true, force: true });
});
