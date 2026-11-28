import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickName } from './pick-name.mjs';

const MODELS = ['muse-glimmer-30b', 'qwen3-coder-30b-a3b', 'qwen3.8-27b'];

test('pickName: exact, then a unique prefix, then a unique contained part, then a unique near typo', () => {
  assert.deepEqual(pickName('qwen3.8-27b', MODELS), { name: 'qwen3.8-27b', match: 'exact' });
  assert.deepEqual(pickName('Muse', MODELS), { name: 'muse-glimmer-30b', match: 'prefix' }, 'case-insensitive');
  assert.deepEqual(pickName('coder', MODELS), { name: 'qwen3-coder-30b-a3b', match: 'contains' });
  assert.deepEqual(pickName('qwen3.8-72b', MODELS), { name: 'qwen3.8-27b', match: 'typo' });
});

test('pickName: an ambiguous or unknown name picks nothing', () => {
  assert.deepEqual(pickName('qwen', MODELS), { name: null, match: null }, 'two prefixes');
  assert.deepEqual(pickName('30b', MODELS), { name: null, match: null }, 'two contain it');
  assert.deepEqual(pickName('', MODELS), { name: null, match: null });
  assert.deepEqual(pickName('x', []), { name: null, match: null });
});

test('pickName: among prefix matches, the one every other extends wins', () => {
  const names = ['muse-glimmer-30b', 'muse-glimmer-30b-640k', 'qwen3.8-27b'];
  assert.deepEqual(pickName('muse', names), { name: 'muse-glimmer-30b', match: 'prefix' });
  assert.deepEqual(pickName('640', names), { name: 'muse-glimmer-30b-640k', match: 'contains' });
  assert.deepEqual(pickName('muse-glimmer-30b-6', names), { name: 'muse-glimmer-30b-640k', match: 'prefix' });
});
