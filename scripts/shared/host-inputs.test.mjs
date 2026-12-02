import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readHostInputs, parseHostInputs, HOST_INPUTS_DOOR } from './host-inputs.mjs';

const door = (doc, status = 0) => (python, args) => {
  assert.deepEqual(args, HOST_INPUTS_DOOR);
  return { status, stdout: JSON.stringify(doc), stderr: status ? 'boom' : '' };
};

test('the host declaration is read through the machine-file door: machine, model, providers, remote_control', () => {
  const got = readHostInputs({ python: 'py', run: door({ host: 'WS9',
    harness: { codex_model: 'gpt-6.2-sol', codex_providers: ['deepseek', 'llamacpp'], remote_control: false } }) });
  assert.deepEqual(got, { machine: 'WS9', model: 'gpt-6.2-sol', providers: ['deepseek', 'llamacpp'], remoteControl: false, why: null });
});

test('an undeclared [harness] leaves every input null (the repo defaults apply)', () => {
  assert.deepEqual(readHostInputs({ run: door({ host: null, harness: {} }) }),
    { machine: null, model: null, providers: null, remoteControl: null, why: null });
});

test('a failed or malformed door fails open with a why naming where to declare it', () => {
  for (const run of [door({}, 1), () => ({ error: new Error('ENOENT') }), door({ host: 'WS9', harness: { remote_control: 'no' } })]) {
    const got = readHostInputs({ run });
    assert.equal(got.model, null);
    assert.match(got.why, /hosts-config .*\[harness\]/);
  }
});

test('parseHostInputs refuses wrong shapes by name', () => {
  assert.throws(() => parseHostInputs({ harness: { codex_providers: 'deepseek' } }), /codex_providers/);
  assert.throws(() => parseHostInputs({ harness: { codex_model: '' } }), /codex_model/);
  assert.throws(() => parseHostInputs({ host: 'a b' }), /machine name/);
});
