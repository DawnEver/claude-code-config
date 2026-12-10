#!/usr/bin/env node
// scripts/settings/settings.mjs -- the one door through which an agent changes the shared
// settings (`~/.claude/claude_env_settings.json`, a link into the user's synced folder).
// The file is live shared state: a change is made only on the user's explicit request.
//
//   node scripts/settings/settings.mjs get <dotted.path>
//   node scripts/settings/settings.mjs set <dotted.path> <json>
//   node scripts/settings/settings.mjs add <dotted.path> <json>                     (append to a list if absent)
//   node scripts/settings/settings.mjs remove <dotted.path> <json>                  (from a list)
//   node scripts/settings/settings.mjs replace <dotted.path> <old-json> <new-json>  (in a list)
//
// The path is resolved once, by ENV_SETTINGS_PATH (scripts/shared/config.mjs); the write goes
// to the link's real target (a rename over the link would replace the link itself), through a
// temp file in that directory, and is refused if the file changed since it was read.

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ENV_SETTINGS_PATH } from '../shared/config.mjs';
import { isSecretName, REDACTED } from '../shared/secret-name.mjs';
import { writeFileAtomic } from '../setup/codex-config-file.mjs';

const DOOR = 'node scripts/settings/settings.mjs';
const USAGE = `usage: ${DOOR}
  get <dotted.path>
  set <dotted.path> <json>
  add <dotted.path> <json>
  remove <dotted.path> <json>
  replace <dotted.path> <old-json> <new-json>`;
const ARITY = { get: 1, set: 2, add: 2, remove: 2, replace: 3 };

const hash = (text) => createHash('sha256').update(text).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function redact(value, keyName = '') {
  if (isSecretName(keyName)) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redact(v));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  }
  return value;
}

function parseJson(text) {
  try { return { value: JSON.parse(text) }; } catch {
    return { err: `value ${JSON.stringify(text)} is not JSON; quote a string as JSON, e.g. '"${text}"'` };
  }
}

/** Walk to the parent of the last segment; `create` builds absent objects on the way. */
function locate(root, dotted, create) {
  const keys = dotted.split('.');
  let node = root;
  for (const k of keys.slice(0, -1)) {
    if (node[k] === undefined && create) node[k] = {};
    if (!node[k] || typeof node[k] !== 'object') return null;
    node = node[k];
  }
  return { parent: node, key: keys.at(-1) };
}

const absent = (path, file) => `${path} is absent in ${file}; see what is there with: ${DOOR} get <parent.path>`;

function edit(doc, verb, path, values, file) {
  const at = locate(doc, path, verb === 'set' || verb === 'add');
  if (!at) return absent(path, file);
  const { parent, key } = at;
  if (verb === 'set') { parent[key] = values[0]; return null; }
  if (verb === 'add' && parent[key] === undefined) parent[key] = [];
  const list = parent[key];
  if (list === undefined) return absent(path, file);
  if (!Array.isArray(list)) return `${path} is not a list; replace it whole with: ${DOOR} set ${path} <json>`;
  const index = list.findIndex((v) => same(v, values[0]));
  if (verb === 'add') { if (index < 0) list.push(values[0]); return null; }
  if (index < 0) return `${JSON.stringify(values[0])} is not in ${path}; see it with: ${DOOR} get ${path}`;
  if (verb === 'remove') list.splice(index, 1); else list[index] = values[1];
  return null;
}

/** Run one verb; returns {ok, out} or {ok: false, err}. `beforeWrite` is a test seam. */
export function runSettings(argv, { file = ENV_SETTINGS_PATH, beforeWrite = () => {} } = {}) {
  const [verb, path, ...raw] = argv;
  if (!Object.hasOwn(ARITY, verb) || !path || raw.length !== ARITY[verb] - 1) return { ok: false, err: USAGE };
  const target = fs.realpathSync(file);
  const text = fs.readFileSync(target, 'utf8');
  const doc = JSON.parse(text);
  if (verb === 'get') {
    const at = locate(doc, path, false);
    if (!at || at.parent[at.key] === undefined) return { ok: false, err: absent(path, file) };
    const shown = redact(at.parent[at.key], at.key);
    return { ok: true, out: typeof shown === 'string' ? shown : JSON.stringify(shown, null, 2) };
  }
  const values = [];
  for (const r of raw) {
    const p = parseJson(r);
    if (p.err) return { ok: false, err: p.err };
    values.push(p.value);
  }
  const err = edit(doc, verb, path, values, file);
  if (err) return { ok: false, err };
  beforeWrite();
  if (hash(fs.readFileSync(target, 'utf8')) !== hash(text)) {
    return { ok: false, err: `${file} changed under you -- the synced folder's other end saved; re-run` };
  }
  writeFileAtomic(target, JSON.stringify(doc, null, 2) + '\n');
  return { ok: true, out: `${verb} ${path}: written` };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = runSettings(process.argv.slice(2));
  if (r.ok) console.log(r.out); else { console.error(r.err); process.exitCode = 1; }
}
