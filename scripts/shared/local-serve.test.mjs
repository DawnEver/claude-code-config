import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serveLocal } from './local-serve.mjs';

const read = () => ({ cache: { providers: { llamacpp: { url: 'http://127.0.0.1:8080' } } } });

test('a served provider reports the running server context window', async () => {
  let asked;
  const out = await serveLocal('llamacpp', { run: (a) => { asked = a; return { status: 0 }; }, read,
    fetchJson: async (url) => (url === 'http://127.0.0.1:8080/props' ? { default_generation_settings: { n_ctx: 196608 } } : null) });
  assert.deepEqual(asked, ['-m', 'ai_lab.serve', 'ensure', 'llamacpp', '--holder', String(process.pid)]);
  assert.deepEqual(out, { error: null, contextWindow: 196608 });
});

test('a failed ensure refuses the launch; an unreadable /props only drops the window', async () => {
  assert.match((await serveLocal('llamacpp', { run: () => ({ status: 1 }), read })).error, /ensure llamacpp failed/);
  const out = await serveLocal('llamacpp', { run: () => ({ status: 0 }), read, fetchJson: async () => { throw new Error('down'); } });
  assert.deepEqual(out, { error: null, contextWindow: null });
});

test('the launcher holds the server by its pid and releases it by the same pid', async () => {
  const { releaseLocal } = await import('./local-serve.mjs');
  const calls = [];
  const run = (a) => { calls.push(a); return { status: 0 }; };
  await serveLocal('llamacpp', { run, read, holder: 77, fetchJson: async () => ({}) });
  releaseLocal('llamacpp', { run, holder: 77 });
  assert.deepEqual(calls, [
    ['-m', 'ai_lab.serve', 'ensure', 'llamacpp', '--holder', '77'],
    ['-m', 'ai_lab.serve', 'release', 'llamacpp', '--holder', '77'],
  ]);
});

test('chooseLocalModel: the picked name, else the default; an unknown name lists every model', async () => {
  const { chooseLocalModel } = await import('./local-serve.mjs');
  const list = { models: ['muse-glimmer-30b', 'qwen3-coder-30b-a3b', 'qwen3.8-27b'], default: 'qwen3.8-27b' };
  assert.deepEqual(chooseLocalModel('coder', list), { model: 'qwen3-coder-30b-a3b', match: 'contains', error: null });
  assert.deepEqual(chooseLocalModel(null, list), { model: 'qwen3.8-27b', match: 'default', error: null });
  assert.match(chooseLocalModel('qwen', list).error, /no local model "qwen".*muse-glimmer-30b, qwen3-coder-30b-a3b, qwen3\.8-27b/);
  assert.deepEqual(chooseLocalModel(null, { models: [], default: null }), { model: null, match: null, error: null }, 'a single-model server');
});

test('serveLocal loads the chosen model and reads that model context', async () => {
  const calls = [];
  const out = await serveLocal('llamacpp', { run: (a) => { calls.push(a); return { status: 0 }; }, read, holder: 5, model: 'm1',
    fetchJson: async (url) => (url === 'http://127.0.0.1:8080/props?model=m1' ? { default_generation_settings: { n_ctx: 131072 } } : null) });
  assert.deepEqual(calls[0], ['-m', 'ai_lab.serve', 'ensure', 'llamacpp', '--holder', '5', '--model', 'm1']);
  assert.equal(out.contextWindow, 131072);
});

test('takeLocalModel: -l / --local-model leave argv; a missing value means list', async () => {
  const { takeLocalModel } = await import('./local-serve.mjs');
  const a = ['-l', 'coder', '-p', 'hi'];
  assert.equal(takeLocalModel(a), 'coder');
  assert.deepEqual(a, ['-p', 'hi']);
  const b = ['--local-model=muse', 'x'];
  assert.equal(takeLocalModel(b), 'muse');
  assert.deepEqual(b, ['x']);
  const c = ['-l', '-p', 'hi'];
  assert.equal(takeLocalModel(c), '', 'no value: list');
  assert.deepEqual(c, ['-p', 'hi']);
  assert.equal(takeLocalModel(['-p', 'hi']), null);
});

test('localChoice: lists with the default starred, or picks', async () => {
  const { localChoice } = await import('./local-serve.mjs');
  const list = () => ({ models: ['muse-glimmer-30b', 'qwen3.8-27b'], default: 'qwen3.8-27b' });
  assert.equal(localChoice('', 'llamacpp', { list }).listing, '  muse-glimmer-30b\n* qwen3.8-27b (default)\n');
  assert.equal(localChoice('mu', 'llamacpp', { list }).model, 'muse-glimmer-30b');
  assert.equal(localChoice(null, 'llamacpp', { list }).model, 'qwen3.8-27b');
  assert.match(localChoice('x', 'llamacpp', { list: () => ({ error: 'boom' }) }).error, /boom/);
});

test('localInvocation: rebuilds a local launch with the chosen model; -l on another provider is refused', async () => {
  const { localInvocation } = await import('./local-serve.mjs');
  const list = () => ({ models: ['muse-glimmer-30b', 'qwen3.8-27b'], default: 'qwen3.8-27b' });
  const local = (model) => ({ error: null, serve: 'llamacpp', model });
  assert.deepEqual(localInvocation('mu', local, { list }), { invocation: local('muse-glimmer-30b'), model: 'muse-glimmer-30b', match: 'prefix' });
  assert.equal(localInvocation('', local, { list }).listing, '  muse-glimmer-30b\n* qwen3.8-27b (default)\n');
  const api = () => ({ error: null, serve: undefined });
  assert.match(localInvocation('mu', api, { list }).error, /-l picks a model of a local provider/);
  assert.deepEqual(localInvocation(null, api, { list }), { invocation: api(), model: null, match: null });
});

test('localNotice: names the model, how it was picked, how to pick another, and the wait', async () => {
  const { localNotice } = await import('./local-serve.mjs');
  assert.deepEqual(localNotice({ model: 'qwen3.8-27b', match: 'default' }, 'ccla'), [
    'Local model: qwen3.8-27b (the default; `ccla -l` lists the others, `ccla -l <name>` picks one)',
    'Loading it on the local server: a cold start or a model switch takes about 20 s.',
  ]);
  assert.equal(localNotice({ model: 'qwen3-coder-30b-a3b', match: 'contains' }, 'codla')[0],
    'Local model: qwen3-coder-30b-a3b (matched by part of its name)');
  assert.equal(localNotice({ model: 'm', match: 'exact' }, 'ccla')[0], 'Local model: m');
  assert.deepEqual(localNotice({ model: null, match: null }, 'ccla'), ['Starting the local server: a cold start takes about 20 s.']);
});
