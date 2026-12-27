// scripts/shared/jsonl-reader.mjs — read a JSONL file in chunks, from an offset.
// Transcripts run to hundreds of MB, and the bridge reads them on every turn end (bridge-hook.js)
// and every few minutes (usage/scan.mjs): what one reading holds is one chunk (or one longer
// line), never the file, and a reader that keeps its position reads only what was appended.

import fs from 'fs';

export const CHUNK_BYTES = 1024 * 1024;

function parseLines(text, damaged) {
  const entries = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e = null;
    try { e = JSON.parse(line); } catch { /* damaged */ }
    if (!e || typeof e !== 'object') e = damaged?.(line);
    if (e) entries.push(e);
  }
  return entries;
}

/**
 * The entries (objects; a line that is none is skipped, or what `damaged(line)` makes of it) of `file` from `pos.offset` on, one array per chunk read. `pos.offset` moves past
 * each line handed out, so the same `pos` reads on later. A last line without its newline is
 * handed out once it parses; until then it is still being written and stays unread.
 */
export function* jsonlBatches(file, pos = { offset: 0 }, { chunkBytes = CHUNK_BYTES, damaged = null } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(1, size - pos.offset)));
    let at = pos.offset;
    let carry = [];   // the pieces of a line whose end is not read yet
    while (at < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - at), at);
      if (!n) break;
      at += n;
      const end = buf.subarray(0, n).lastIndexOf(10);
      if (end < 0) { carry.push(Buffer.from(buf.subarray(0, n))); continue; }
      const text = Buffer.concat([...carry, buf.subarray(0, end)]).toString('utf8');
      carry = end + 1 < n ? [Buffer.from(buf.subarray(end + 1, n))] : [];
      pos.offset = at - (n - end - 1);
      yield parseLines(text, damaged);
    }
    if (carry.length) {
      const last = parseLines(Buffer.concat(carry).toString('utf8'));
      if (last.length) { pos.offset = at; yield last; }
    }
  } finally { fs.closeSync(fd); }
}
