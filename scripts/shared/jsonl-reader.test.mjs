import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { jsonlBatches } from './jsonl-reader.mjs';
import { tempDir } from './temp-dir.mjs';

const all = (...args) => [...jsonlBatches(...args)].flat();

test('jsonlBatches: every line whatever the chunk size, multi-byte text and lines longer than a chunk included', () => {
  const file = path.join(tempDir('jsonl-'), 't.jsonl');
  const entries = [{ t: '\u4e2d\u6587' }, { t: 'x'.repeat(100) }, { t: 1 }, { t: '\u00e9'.repeat(30) }];
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  for (const chunkBytes of [1, 7, 64, 4096]) assert.deepEqual(all(file, { offset: 0 }, { chunkBytes }), entries, `chunks of ${chunkBytes}`);
});

test('jsonlBatches: a kept position reads only what was appended; a line still being written waits for its end', () => {
  const file = path.join(tempDir('jsonl-'), 't.jsonl');
  const pos = { offset: 0 };
  fs.writeFileSync(file, '{"a":1}\nnot json\n{"a":2');
  assert.deepEqual(all(file, pos), [{ a: 1 }]);
  assert.equal(pos.offset, 17, 'the position stands before the unfinished line');
  fs.appendFileSync(file, '}');
  assert.deepEqual(all(file, pos), [{ a: 2 }], 'whole now, though its newline is not written yet');
  fs.appendFileSync(file, '\n{"a":3}\n');
  assert.deepEqual(all(file, pos), [{ a: 3 }]);
  assert.deepEqual(all(file, pos), []);
});
