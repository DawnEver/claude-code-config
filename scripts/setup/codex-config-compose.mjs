// scripts/setup/codex-config-compose.mjs — split and recompose ~/.codex/config.toml.
//
// codex_config.toml is NOT a hand-edited file, despite looking like one. Codex appends a
// `[projects.'<abs path>']` trust block on every new project directory it visits, plus
// `[hooks.state.*]` and `[notice]` runtime state. A live config held 30 project blocks
// spanning two usernames and three drive letters. Cloud-syncing the
// whole file therefore recreates the two-writers problem this repo's sync split exists to
// eliminate, and pollutes every host with the other hosts' dead absolute paths.
//
// So the file is split three ways:
//
//   head       hand-edited, SHARED  -> lives in the sync payload as codex_config.toml
//   generated  derived from claude_env_settings.json providers -> rebuilt every setup run
//   local      [projects.*] / [hooks.state.*] / [notice], MACHINE-ONLY -> never leaves the host
//
// `~/.codex/config.toml` is consequently a real file composed per host, not a symlink into
// the payload. See docs/sync-architecture.md § 3.
//
// SAFETY. The output of this splitter is written back over a CLOUD-SYNCED file, so a
// misparse is not a local annoyance — it is fleet-wide data loss. Two defenses:
//   1. The line scanner tracks TOML multi-line strings (""" / '''), so a line that merely
//      LOOKS like a table header inside a string is not treated as one. Without this, a
//      `[projects.x]` line inside a multi-line string split the file mid-string and
//      emitted unterminated TOML.
//   2. `partition()` assigns EVERY input line to exactly one bucket, so reconstruction is
//      lossless by construction, and `assertLossless()` verifies it before any caller
//      overwrites a file.

export {
  CODEX_TOML_START_MARKER,
  CODEX_TOML_END_MARKER,
} from './inject-codex-providers.mjs';

import {
  CODEX_TOML_START_MARKER as START,
  CODEX_TOML_END_MARKER as END,
} from './inject-codex-providers.mjs';
import { CODEX_DEFAULT_MODEL } from '../shared/codex-model.mjs';
import { CODEX_MAX_THREADS } from '../shared/codex-agents.mjs';
import { POLICY_CODEX_FEATURES, REMOTE_CONTROL } from '../shared/harness-policy.mjs';

/**
 * Dotted table prefixes Codex writes by itself. Anything under these is machine state and
 * must never reach the sync payload.
 *
 * `hooks.state` — NOT `hooks`. Codex's hook *state* is machine-local, but `[hooks]` and
 * any user-authored `[hooks.<something-else>]` is real configuration that belongs in the
 * shared head; claiming the whole `hooks` namespace silently deleted it.
 */
export const LOCAL_SECTION_PREFIXES = ['projects', 'notice', 'hooks.state'];

// `[marketplaces.<id>]` mixes configuration with runtime state and is deliberately NOT
// split, which is worth spelling out because it looks like an oversight:
//
//   source_type / source   configuration — a fresh host needs it to know where the
//                          marketplace comes from
//   last_updated           state — when THIS host last refreshed it
//   last_revision          state — the revision THIS host is at
//
// Claiming the whole table as local would strip the source config a new host needs, which
// is the same mistake the `hooks` note above records. Splitting it per KEY is not
// available either: the partitioner works per table, so the state lines would land in the
// local text without their `[marketplaces.*]` header and be re-emitted under whatever
// table precedes them — valid-looking TOML with the wrong meaning.
//
// So the state is shared. The cost is bounded: a host may believe the marketplace is at a
// revision it is not, and Codex re-checks. A correct fix needs a per-key local channel
// that re-emits the header with the retained keys — worth doing only if this ever bites.

/** Tables owned by the generator; never shared, even if found outside the markers. */
const GENERATED_PREFIXES = ['model_providers'];

function matchesPrefix(header, prefixes) {
  return prefixes.some(p => header === p || header.startsWith(p + '.'));
}

/**
 * Parse a table header, tolerating a trailing comment (`[tui]  # theme`) and surrounding
 * whitespace. Returns null for anything else — notably `[[array.of.tables]]`, which is
 * left as ordinary content of the preceding section rather than mis-split.
 */
function parseHeader(line) {
  const m = /^\s*\[([^[\]]+)\]\s*(?:#.*)?$/.exec(line);
  return m ? m[1].trim() : null;
}

/**
 * Assign every line of `text` to exactly one bucket.
 *
 * @returns {{lines: string[], kind: string[]}} kind[i] is one of
 *   'preamble' | 'shared' | 'generated' | 'local' | 'marker'
 */
export function partition(text = '') {
  const lines = String(text).split('\n');
  const kind = new Array(lines.length).fill('preamble');

  let current = 'preamble';
  let inGenerated = false;
  let openDelim = null; // '"""' or "'''" while inside a multi-line string

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // ── multi-line string tracking ────────────────────────────────────────────
    // Inside a multi-line string nothing is a header. Count delimiters on the line;
    // an odd count toggles the state.
    if (openDelim) {
      kind[i] = current;
      if ((line.split(openDelim).length - 1) % 2 === 1) openDelim = null;
      continue;
    }
    for (const d of ['"""', "'''"]) {
      if ((line.split(d).length - 1) % 2 === 1) { openDelim = d; break; }
    }

    const trimmed = line.trim();
    if (trimmed === START) { kind[i] = 'marker'; inGenerated = true; current = 'generated'; continue; }
    if (trimmed === END) { kind[i] = 'marker'; inGenerated = false; current = 'preamble'; continue; }

    const header = parseHeader(line);

    if (header) {
      if (matchesPrefix(header, GENERATED_PREFIXES)) {
        // A model_providers table anywhere — inside the markers or stranded outside them
        // by a lost end marker — belongs to the generator. Treating a stray one as shared
        // baked it into the payload and then collided with the regenerated block.
        current = 'generated';
      } else if (matchesPrefix(header, LOCAL_SECTION_PREFIXES)) {
        current = 'local';
        inGenerated = false;
      } else {
        current = 'shared';
        inGenerated = false;
      }
    } else if (inGenerated && current !== 'generated') {
      current = 'generated';
    }

    kind[i] = current;
  }

  return { lines, kind };
}

function collect(lines, kind, want) {
  return lines.filter((_, i) => kind[i] === want).join('\n').replace(/\s+$/, '');
}

/**
 * Split a codex config into its parts. `shared` includes the preamble scalars.
 */
export function splitCodexConfig(text = '') {
  const { lines, kind } = partition(text);

  const sectionsOf = (want) => {
    const out = [];
    let cur = null;
    for (let i = 0; i < lines.length; i++) {
      if (kind[i] !== want) { cur = null; continue; }
      const header = parseHeader(lines[i]);
      if (header) { cur = { header, lines: [lines[i]] }; out.push(cur); }
      else if (cur) cur.lines.push(lines[i]);
    }
    return out.map(s => ({ header: s.header, text: s.lines.join('\n').replace(/\s+$/, '') + '\n' }));
  };

  const preamble = collect(lines, kind, 'preamble');
  const generatedBody = lines
    .filter((_, i) => kind[i] === 'generated')
    .join('\n')
    .replace(/^\s*\n/, '')
    .replace(/\s+$/, '');

  return {
    preamble: preamble ? preamble + '\n' : '\n',
    shared: sectionsOf('shared'),
    generated: generatedBody ? generatedBody + '\n' : '',
    local: sectionsOf('local'),
  };
}

/**
 * Every non-local, non-generated line of `text`, in order — the shareable head.
 */
export function sharedHeadOf(text = '') {
  const { lines, kind } = partition(text);
  const keep = lines.filter((_, i) => kind[i] === 'preamble' || kind[i] === 'shared');
  return keep.join('\n').replace(/\s+$/, '') + '\n';
}

/** The machine-only tables, as text. */
export function localSectionsOf(text = '') {
  const { lines, kind } = partition(text);
  return lines.filter((_, i) => kind[i] === 'local').join('\n').replace(/\s+$/, '');
}

/**
 * Throw if splitting `text` would lose content. Callers MUST run this before overwriting
 * a file with a derived head — the payload is cloud-synced, so a silent drop propagates.
 */
export function assertLossless(text = '') {
  const { lines, kind } = partition(text);
  const seen = lines.filter((_, i) => kind[i] !== 'marker').length;
  const expected = lines.length - kind.filter(k => k === 'marker').length;
  if (seen !== expected) throw new Error('codex config partition lost lines');

  const open = /"""|'''/g;
  for (const bucket of ['preamble', 'shared', 'local']) {
    const body = lines.filter((_, i) => kind[i] === bucket).join('\n');
    const count = (body.match(open) || []).length;
    if (count % 2 !== 0) {
      throw new Error(
        `codex config: a multi-line string is split across the ${bucket} boundary; ` +
        'refusing to rewrite (this would emit unterminated TOML)',
      );
    }
  }
  return true;
}

const POLICY = 'shell_environment_policy';
const POLICY_SET = `${POLICY}.set`;
// JSON string escaping is a valid TOML basic string.
const tomlStr = (v) => JSON.stringify(String(v));
const keyRe = (k, prefix = '') => new RegExp(`^\\s*${prefix.replace('.', '\\.')}"?${k}"?\\s*=`);

/**
 * Merge `vars` into the head's `shell_environment_policy.set`, in whichever of TOML's
 * three spellings the head already uses (a `[..set]` table, an inline `set = { }`, or
 * dotted `set.K =` keys), else append a `[shell_environment_policy.set]` table. Never
 * duplicates a table and keeps the head's other keys. Our values win over the head's.
 *
 * Used only for the per-host file: the values are machine-specific (harness §8b).
 */
export function withShellEnvSet(head = '', vars = {}) {
  const keys = Object.keys(vars);
  if (keys.length === 0) return head;
  const lines = String(head).replace(/\s+$/, '').split('\n');
  const region = (name) => {
    const start = lines.findIndex(l => parseHeader(l) === name);
    if (start < 0) return null;
    let end = lines.findIndex((l, i) => i > start && parseHeader(l) !== null);
    if (end < 0) end = lines.length;
    while (end - 1 > start && !lines[end - 1].trim()) end--;
    return { start, end };
  };
  const insertKeys = ({ start, end }, prefix) => {
    const body = lines.slice(start + 1, end).filter(l => !keys.some(k => keyRe(k, prefix).test(l)));
    const ours = keys.map(k => `${prefix}${k} = ${tomlStr(vars[k])}`);
    lines.splice(start + 1, end - start - 1, ...body, ...ours);
  };

  const setTable = region(POLICY_SET);
  const policy = region(POLICY);
  if (setTable) {
    insertKeys(setTable, '');
  } else if (policy) {
    const inlineAt = lines.findIndex((l, i) => i > policy.start && i < policy.end
      && /^\s*set\s*=\s*\{.*\}\s*(#.*)?$/.test(l));
    const dotted = lines.some((l, i) => i > policy.start && i < policy.end && /^\s*set\./.test(l));
    if (inlineAt >= 0) {
      const merged = new Map();
      const inner = /\{(.*)\}/.exec(lines[inlineAt])[1];
      for (const m of inner.matchAll(/"?([A-Za-z0-9_-]+)"?\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/g)) merged.set(m[1], m[2]);
      for (const k of keys) merged.set(k, tomlStr(vars[k]));
      lines[inlineAt] = `set = { ${[...merged].map(([k, v]) => `${k} = ${v}`).join(', ')} }`;
    } else if (dotted) {
      insertKeys(policy, 'set.');
    } else {
      lines.push('', `[${POLICY_SET}]`, ...keys.map(k => `${k} = ${tomlStr(vars[k])}`));
    }
  } else {
    lines.push('', `[${POLICY_SET}]`, ...keys.map(k => `${k} = ${tomlStr(vars[k])}`));
  }
  return lines.join('\n').replace(/^\n+/, '') + '\n';
}

/**
 * Build the per-host `~/.codex/config.toml`. `features` (renderCodexFeatures) replaces the head's
 * `[features]` table whole; `model` (the host's declared model) replaces its root `model`.
 */
export function composeCodexConfig({ head = '', providersBlock = '', localSections = '', features = null, model = CODEX_DEFAULT_MODEL } = {}) {
  const projected = withCodexAgentWidth(withCodexDefaultModel(withoutRetiredCodexRootKey(head), model ?? CODEX_DEFAULT_MODEL));
  const chunks = [(features ? withCodexFeatures(projected, features) : projected).trim()];

  const body = providersBlock.trim();
  if (body) chunks.push([START, body, END].join('\n'));

  const tail = localSections.trim();
  if (tail) chunks.push(tail);

  return chunks.filter(Boolean).join('\n\n') + '\n';
}

/** Native Codex retired this root flag. Filter only the local projection, never shared input. */
export function withoutRetiredCodexRootKey(text = '') {
  return withoutRootKey(text, 'windows_wsl_setup_acknowledged');
}

/** The root `model` the text states, or null (a nested `model` key is not the root one). */
export function rootCodexModel(text = '') {
  const m = rootKeyLines(text, 'model').map(l => /^\s*["']?model["']?\s*=\s*["']([^"']*)["']/.exec(l)).find(Boolean);
  return m ? m[1] : null;
}

/**
 * The repo declares the default Codex model once (scripts/shared/codex-model.mjs); the host
 * projection states it at the root, replacing whatever root `model` the shared head carries.
 */
export function withCodexDefaultModel(text = '', model = CODEX_DEFAULT_MODEL) {
  return `model = ${tomlStr(model)}\n${withoutRootKey(text, 'model').replace(/^\n+/, '')}`;
}

// Codex reads the cap under either spelling; `max_threads` is its alias.
const AGENTS = 'agents';
const AGENT_CAP_KEY = 'max_concurrent_threads_per_session';
const agentCapLine = /^\s*["']?(?:max_concurrent_threads_per_session|max_threads)["']?\s*=\s*(\d+)/;

/** The `[agents]` table's line range (header .. before the next header), or null. */
function agentsRegion(lines) {
  const start = lines.findIndex(l => parseHeader(l) === AGENTS);
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && parseHeader(l) !== null);
  if (end < 0) end = lines.length;
  return { start, end };
}

/** The concurrent agent-thread cap `[agents]` states, or null. */
export function codexAgentThreads(text = '') {
  const lines = String(text).split('\n');
  const r = agentsRegion(lines);
  if (!r) return null;
  const m = lines.slice(r.start + 1, r.end).map(l => agentCapLine.exec(l)).find(Boolean);
  return m ? Number(m[1]) : null;
}

/**
 * The repo declares the seat's agent width once (scripts/shared/codex-agents.mjs); the host
 * projection states it in `[agents]`, replacing either spelling the shared head carries.
 */
export function withCodexAgentWidth(text = '', threads = CODEX_MAX_THREADS) {
  const lines = String(text).replace(/\s+$/, '').split('\n');
  const ours = `${AGENT_CAP_KEY} = ${threads}`;
  const r = agentsRegion(lines);
  if (r) {
    const body = lines.slice(r.start + 1, r.end).filter(l => !agentCapLine.test(l));
    while (body.length && !body[body.length - 1].trim()) body.pop();
    const gap = r.end < lines.length ? [''] : [];
    lines.splice(r.start + 1, r.end - r.start - 1, ours, ...body, ...gap);
  } else {
    lines.push('', `[${AGENTS}]`, ours);
  }
  return lines.join('\n').replace(/^\n+/, '') + '\n';
}

const withoutRootKey = (text, key) => scanRootKey(text, key).kept.join('\n');
const rootKeyLines = (text, key) => scanRootKey(text, key).removed;

/** Split root-level `key = ...` lines from the rest, tracking strings/collections so data is never touched. */
function scanRootKey(text, key) {
  const keyLine = new RegExp(`^\\s*(?:${key}|"${key}"|'${key}')\\s*=`);
  let root = true, quote = null, depth = 0, removing = false;
  const kept = [], removed = [];
  for (const line of String(text).split('\n')) {
    if (!quote && depth === 0) {
      if (/^\s*\[/.test(line)) root = false;
      removing = root && keyLine.test(line);
    }
    (removing ? removed : kept).push(line);
    // Track strings/collections so a same-named key inside data is never treated as root.
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (quote) {
        if (quote[0] === '"' && char === '\\') { i++; continue; }
        if (line.startsWith(quote, i)) { i += quote.length - 1; quote = null; }
      } else if (char === '#') break;
      else if (char === '"' || char === "'") {
        quote = line.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
        i += quote.length - 1;
      } else if (char === '[' || char === '{') depth++;
      else if (char === ']' || char === '}') depth--;
    }
  }
  return { kept, removed };
}

const FEATURES = 'features';

/** The `[features]` table's line range (header .. before the next header), or null. */
function tableRegion(lines, name) {
  const start = lines.findIndex(l => parseHeader(l) === name);
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && parseHeader(l) !== null);
  if (end < 0) end = lines.length;
  return { start, end };
}

/** `key = raw value` pairs of a table, in order (comments and blanks dropped). */
export function tableEntries(text = '', name = FEATURES) {
  const lines = String(text).split('\n');
  const r = tableRegion(lines, name);
  if (!r) return [];
  return lines.slice(r.start + 1, r.end)
    .map(l => /^\s*["']?([A-Za-z0-9_-]+)["']?\s*=\s*(.*?)\s*$/.exec(l))
    .filter(Boolean).map(m => [m[1], m[2]]);
}

/**
 * The managed `[features]` table: the template's keys in order, then policy (harness-policy.mjs) and the
 * host's remote_control, which policy admits only as false. A host declaring anything else is reported in
 * `refusals` and rendered false all the same.
 * @returns {{text: string, refusals: string[]}}
 */
export function renderCodexFeatures({ template = '', remoteControl = null } = {}) {
  const refusals = [];
  if (remoteControl !== null && remoteControl !== REMOTE_CONTROL.value)
    refusals.push(`${REMOTE_CONTROL.id}: the host declares remote_control = ${remoteControl}; every remote control is off (Telegram channel only), rendered ${REMOTE_CONTROL.value} -- fix the hosts-config [harness] row`);
  const entries = new Map(tableEntries(template, FEATURES));
  entries.set('remote_control', String(REMOTE_CONTROL.value));
  for (const [k, v] of Object.entries(POLICY_CODEX_FEATURES)) entries.set(k, JSON.stringify(v));
  return { text: [`[${FEATURES}]`, ...[...entries].map(([k, v]) => `${k} = ${v}`)].join('\n') + '\n', refusals };
}

/** Replace the text's `[features]` table with `features` (a rendered table), or append it. */
export function withCodexFeatures(text = '', features = '') {
  const lines = String(text).replace(/\s+$/, '').split('\n');
  const ours = String(features).replace(/\s+$/, '').split('\n');
  const r = tableRegion(lines, FEATURES);
  if (r) {
    const gap = r.end < lines.length ? [''] : [];
    lines.splice(r.start, r.end - r.start, ...ours, ...gap);
  } else {
    lines.push('', ...ours);
  }
  return lines.join('\n').replace(/^\n+/, '') + '\n';
}
