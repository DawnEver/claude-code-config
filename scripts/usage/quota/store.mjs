// scripts/usage/quota/store.mjs -- the one quota store: a series per account, beside the identity it belongs to.
//
// Each account is two files named by a hash of its key (no email in a file name): `<h>.jsonl`, its series
// (series.mjs), and `<h>.json`, its identity {key, source, account, pool, dirs} -- the login it is, the pool (agy)
// and every local dir (a Claude config dir, a Codex home) that recorded it, so a reader finds a dir's account
// without deriving its key. The key is the one spelling every consumer stores: `claude:<email>|<org>`,
// `codex:<email>`, `agy:<email>|<pool>`, `api:<provider>:<label>`.

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { isDeepStrictEqual } from 'util';
import { isObj, readSeries, recordSample, writeAtomic } from './series.mjs';

/** Where the store lives: this host's bridge state (machine-local, never synced). */
export const defaultStore = (home = os.homedir()) => path.join(home, '.claude', 'bridge', 'quota');

/** The account's one key: by its login (email, and the org for Claude), else `fallback` (no login known). */
export function accountKey(source, account, { fallback, pool = null }) {
  const a = account ?? {};
  const who = String(a.email || fallback).toLowerCase();
  if (source === 'claude') return `claude:${who}|${a.orgUuid || a.org || ''}`;
  return `${source}:${who}${pool ? `|${pool}` : ''}`;
}

const stem = (store, key) => path.join(store, crypto.createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16));

function readIdentity(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isObj(v) && typeof v.key === 'string' ? v : null;
  } catch { return null; }
}

/** Record `windows` for the account `identity` names, adding its dirs to the stored identity. */
export function observe(store, identity, windows, now) {
  const s = stem(store, identity.key);
  const held = readIdentity(`${s}.json`) ?? {};
  const dirs = [...new Set([...(held.dirs ?? []), ...(identity.dirs ?? [])])].sort();
  const merged = { ...identity, account: identity.account || held.account || null, dirs };
  if (!isDeepStrictEqual(merged, held)) writeAtomic(`${s}.json`, JSON.stringify(merged));
  return recordSample(`${s}.jsonl`, windows, now);
}

/** Record every agy pool of `email` in `store`. */
export function observeAgy(store, email, pools, now) {
  const trimmed = String(email ?? '').trim();
  if (!trimmed) return;
  for (const [pool, windows] of Object.entries(pools)) {
    const key = accountKey('agy', { email: trimmed }, { fallback: '', pool });
    observe(store, { key, source: 'agy', account: { email: trimmed }, pool, dirs: [] }, windows, now);
  }
}

/** Every stored identity, in key order. */
export function identities(store) {
  let names;
  try { names = fs.readdirSync(store); } catch { return []; }
  return names.filter((n) => n.endsWith('.json')).map((n) => readIdentity(path.join(store, n))).filter(Boolean)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** The series of the account `key`. */
export const seriesOf = (store, key) => readSeries(`${stem(store, key)}.jsonl`);
