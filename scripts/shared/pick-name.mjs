// scripts/shared/pick-name.mjs -- what a typed short name means among a list of names.
//
// One rule for every quick pick (`-s <seat>`, `-l <local model>`): the exact name, else the ONE name it is
// a prefix of (or the one all of those extend), else the same for a contained part, else the ONE name within
// MAX_TYPO edits. Anything else picks nothing and the caller names every choice: guessing would run the
// wrong account or model.

const MAX_TYPO = 2;

const distance = (a, b) => {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
};

/** @returns {{name: string, match: 'exact'|'prefix'|'contains'|'typo'} | {name: null, match: null}} */
export function pickName(input, names) {
  const typed = String(input ?? '').trim().toLowerCase();
  if (!typed) return { name: null, match: null };
  if (names.includes(typed)) return { name: typed, match: 'exact' };
  for (const [match, hit] of [['prefix', (n) => n.startsWith(typed)], ['contains', (n) => n.includes(typed)]]) {
    const found = names.filter(hit);
    // Several, but one that every other extends (`muse` -> muse-x over muse-x-640k): that one.
    const root = found.reduce((a, b) => (a.length <= b.length ? a : b), found[0]);
    if (found.length && found.every((n) => n.startsWith(root))) return { name: root, match };
    if (found.length > 1) return { name: null, match: null };
  }
  const near = names.map((n) => [n, distance(typed, n)]).filter(([, d]) => d <= MAX_TYPO).sort((x, y) => x[1] - y[1]);
  if (near.length && (near.length === 1 || near[0][1] < near[1][1])) return { name: near[0][0], match: 'typo' };
  return { name: null, match: null };
}
