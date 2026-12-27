// scripts/usage/transcripts.mjs — a host transcript -> its turns as metadata (docs/usage.md).
// Pure: entries in, rows out. A parser takes a transcript's entries as they are read (`push`) and
// gives its rows so far (`result`), so a growing transcript is read on, never from its start
// again (scan.mjs); it keeps ids and counts, none of the entries. The transcripts are the only
// source of usage there is: every model call carries its model and token usage, every prompt its
// time, cwd and branch. Nothing of the conversation's text leaves this module: a row holds ids,
// times, counts and tool names.
//
// Tokens are normalized to one meaning on both hosts: `input` uncached, `cache_read`,
// `cache_write`, `output` (reasoning included) and `reasoning` (of output). Codex's input
// counts its cached part; Claude's does not.

const ms = (t) => { const v = Date.parse(t); return Number.isFinite(v) ? v : null; };
const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

/** The rows of a whole transcript text. */
function parseAll(parser, text, facts) {
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { parser.push(JSON.parse(line)); } catch { /* a line still being written, or damaged */ }
  }
  return parser.result(facts);
}

/** A turn's rows, one per model, from its calls: [{model, usage, at}] + tools. */
function rowsOf(t) {
  const byModel = new Map();
  for (const c of t.calls) {
    const r = byModel.get(c.model) ?? { model: c.model, calls: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0 };
    r.calls++;
    for (const k of ['input', 'cache_read', 'cache_write', 'output', 'reasoning']) r[k] += c.usage[k];
    byModel.set(c.model, r);
  }
  const tools = Object.keys(t.tools).length ? JSON.stringify(t.tools) : null;
  // The turn's tools go on its first model's row: a tool is the turn's, not a model's.
  return [...byModel.values()].map((r, i) => ({ turn: t.id, started_at: t.start, ended_at: Math.max(t.start, t.end), origin: t.origin,
    client: t.client, branch: t.branch, cwd: t.cwd, ...r, tools: i === 0 ? tools : null }));
}

const CLAUDE_ORIGINS = { human: 'human', sdk: 'sdk', peer: 'peer', task_notification: 'task' };

/** Whether a Claude user entry is a prompt (not a tool result, not injected context). */
function isPrompt(e) {
  if (e.type !== 'user' || e.isMeta || e.toolUseResult !== undefined) return false;
  const c = e.message?.content;
  return typeof c === 'string' || (Array.isArray(c) && !c.some((b) => b?.type === 'tool_result'));
}

/**
 * A Claude Code transcript (`<config dir>/projects/<project>/<session>.jsonl`, or a subagent's
 * `<session>/subagents/agent-<id>.jsonl` with `subagent` true) -> {session, turns, costs}.
 * Streamed calls repeat one message id per content block: a call counts once, at its last usage.
 */
export const claudeTranscript = (text, options) => parseAll(claudeParser(options), text);

export function claudeParser({ subagent = false } = {}) {
  let session = null;
  const turns = [];
  const seen = new Map();   // message id -> its call
  let cur = null;
  let costs = [];
  const open = (e, origin) => {
    if (cur) cur.toolIds = null;   // only the open turn's calls can repeat
    cur = { id: subagent ? `${e.agentId ?? 'agent'}:${e.uuid}` : e.uuid, start: ms(e.timestamp), end: ms(e.timestamp),
      origin, client: e.entrypoint ?? null, branch: e.gitBranch ?? null, cwd: e.cwd ?? null, calls: [], tools: {} };
    turns.push(cur);
  };
  const push = (e) => {
    session ??= e.sessionId ?? null;
    if (e.type === 'cost-state') {
      costs = Object.entries(e.modelUsage ?? {}).filter(([, u]) => u?.costUSD > 0).map(([model, u]) => ({ model, cost_usd: u.costUSD }));
      return;
    }
    const at = ms(e.timestamp);
    if (at === null) return;
    if (isPrompt(e) && !(subagent && cur)) {
      open(e, subagent ? 'subagent' : CLAUDE_ORIGINS[e.turnOrigin] ?? (e.promptSource === 'system' ? 'system' : 'human'));
      return;
    }
    if (e.type === 'assistant') {
      const m = e.message;
      if (!m?.usage || !m.model || m.model === '<synthetic>') return;
      if (!cur) open(e, subagent ? 'subagent' : 'system');   // calls before any prompt (a resumed or compacted start)
      const u = m.usage;
      const usage = { input: n(u.input_tokens), cache_read: n(u.cache_read_input_tokens), cache_write: n(u.cache_creation_input_tokens),
        output: n(u.output_tokens), reasoning: n(u.output_tokens_details?.thinking_tokens) };
      const call = seen.get(m.id);
      if (call && call.turn === cur) call.usage = usage;
      else if (!call) { const c = { model: m.model, usage, turn: cur }; seen.set(m.id ?? `${e.uuid}`, c); cur.calls.push(c); }
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type === 'tool_use' && typeof b.name === 'string' && !cur.toolIds?.has(b.id)) {
          (cur.toolIds ??= new Set()).add(b.id);
          cur.tools[b.name] = (cur.tools[b.name] ?? 0) + 1;
        }
      }
      cur.end = Math.max(cur.end, at);
    } else if (cur && e.type === 'user' && e.toolUseResult !== undefined) cur.end = Math.max(cur.end, at);   // a tool result
  };
  return { push, result: () => ({ session, turns: turns.filter((t) => t.calls.length && t.start !== null).flatMap(rowsOf), costs }) };
}

/**
 * A Codex rollout (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`) -> {session, repositoryUrl, provider, turns}.
 * Per call usage is `token_usage_record` (by turn id); an older rollout without it falls back to
 * each `token_count` event's `last_token_usage`, counted when the running total moves.
 */
export const codexTranscript = (text) => parseAll(codexParser(), text);

export function codexParser() {
  let session = null;
  let meta = {};
  const turns = new Map();
  let cur = null;
  let lastTotal = null;
  let hasRecords = false;   // known once one is read: until then both forms are counted, each on its own
  const turnFor = (id, at) => {
    let t = turns.get(id);
    if (!t) {
      t = { id, start: at, end: at, origin: 'system', client: meta.client ?? null, branch: meta.branch ?? null, cwd: meta.cwd ?? null, model: null, calls: [], counted: [], tools: {} };
      turns.set(id, t);
    }
    return t;
  };
  const push = (e) => {
    const at = ms(e.timestamp);
    const p = e.payload ?? {};
    if (e.type === 'session_meta') {
      session ??= p.id ?? p.session_id ?? null;
      meta = { cwd: p.cwd ?? null, client: [p.originator, p.source].filter(Boolean).join('/') || null,
        branch: p.git?.branch ?? null, repositoryUrl: p.git?.repository_url ?? null, provider: p.model_provider ?? null };
      return;
    }
    if (at === null) return;
    const pt = `${e.type}:${p.type ?? ''}`;
    if (pt === 'event_msg:task_started' && p.turn_id) { cur = turnFor(p.turn_id, at); return; }
    if (e.type === 'turn_context') {
      cur = turnFor(p.turn_id ?? cur?.id ?? `t${turns.size}`, at);
      cur.model = p.model ?? cur.model;
      cur.cwd = p.cwd ?? cur.cwd;
      return;
    }
    if (!cur) return;
    cur.end = Math.max(cur.end, at);
    // A prompt: the older event, or (the app-server's rollouts) a user-role message.
    if (pt === 'event_msg:user_message' || (pt === 'response_item:message' && p.role === 'user')) cur.origin = 'human';
    else if (pt === 'event_msg:task_complete') cur = null;
    else if (e.type === 'response_item' && /^(function_call|custom_tool_call|local_shell_call)$/.test(p.type)) {
      const name = p.name ?? (p.type === 'local_shell_call' ? 'shell' : null);
      if (name) cur.tools[name] = (cur.tools[name] ?? 0) + 1;
    } else if (e.type === 'token_usage_record' || pt === 'event_msg:token_count') {
      const record = e.type === 'token_usage_record';
      const u = record ? p.usage : p.info?.last_token_usage;
      if (!u) return;
      if (record) hasRecords = true;
      else {
        const total = p.info?.total_token_usage?.total_tokens;
        if (total === lastTotal) return;   // a rate-limit update repeats the last usage
        lastTotal = total;
      }
      const t = record && p.turn_id ? turnFor(p.turn_id, at) : cur;
      (record ? t.calls : t.counted).push({ model: null, usage: { input: Math.max(0, n(u.input_tokens) - n(u.cached_input_tokens)), cache_read: n(u.cached_input_tokens),
        cache_write: n(u.cache_write_input_tokens), output: n(u.output_tokens), reasoning: n(u.reasoning_output_tokens) } });
    }
  };
  const result = () => {
    const rows = [...turns.values()].map((t) => ({ ...t, calls: (hasRecords ? t.calls : t.counted).map((c) => ({ ...c, model: t.model ?? 'unknown' })) }))
      .filter((t) => t.calls.length).flatMap(rowsOf);
    // `provider`: the [model_providers.<name>] the rollout ran on ('openai' = the subscription).
    return { session, repositoryUrl: meta.repositoryUrl ?? null, provider: meta.provider ?? null, turns: rows, costs: [] };
  };
  return { push, result };
}

/**
 * An Antigravity transcript (`~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript.jsonl`)
 * -> {session, turns, costs}. The session is its conversation id (the brain dir; `session` names
 * it, the transcript does not). A turn opens at each USER_INPUT (human) or SYSTEM_MESSAGE (a
 * subagent's message or a timer: system); every PLANNER_RESPONSE is one model call with its own
 * usage: `input_tokens` uncached, `cache_read_tokens`, `output_tokens`. agy records no cwd and no branch.
 */
export const agyTranscript = (text, { session = null, subagent = false } = {}) => parseAll(agyParser({ session }), text, { subagent });

/** `result` takes `subagent`: agy's metadata names a conversation as one only after it has begun. */
export function agyParser({ session = null } = {}) {
  const turns = [];
  let cur = null;
  let subagentParent = null;
  const subagents = {};
  const open = (e, at, origin) => {
    cur = { id: `${session ?? 'agy'}:${e.step_index ?? turns.length}`, start: at, end: at,
      origin, client: 'agy', branch: null, cwd: null, calls: [], tools: {} };
    turns.push(cur);
  };
  const push = (e) => {
    const at = ms(e.created_at);
    if (at === null) return;
    if (e.type === 'GENERIC' && typeof e.content === 'string') {
      if (e.content.includes('"conversationId"') && e.content.includes('"workspaceUris"')) {
        const cid = /"conversationId"\s*:\s*"([0-9a-f-]{36})"/i.exec(e.content)?.[1];
        const uri = /"workspaceUris"\s*:\s*\[\s*"([^"]+)"/.exec(e.content)?.[1];
        if (cid && uri) subagents[cid] = uri;
      }
      if (!subagentParent) {
        const m = /[\\/]\.gemini[\\/]antigravity[^\\/]*[\\/]worktrees[\\/]([0-9a-f-]{36})(?:[\\/]|"|'|\s|$)/i.exec(e.content);
        if (m) subagentParent = m[1];
      }
    }
    if (e.type === 'USER_INPUT') { open(e, at, 'human'); return; }
    if (e.type === 'SYSTEM_MESSAGE') { open(e, at, 'system'); return; }
    if (e.type === 'PLANNER_RESPONSE' && e.model) {
      if (!cur) open(e, at, 'system');
      cur.calls.push({ model: e.model, usage: { input: n(e.input_tokens), cache_read: n(e.cache_read_tokens), cache_write: 0, output: n(e.output_tokens), reasoning: 0 } });
      for (const t of Array.isArray(e.tool_calls) ? e.tool_calls : []) if (typeof t?.name === 'string') cur.tools[t.name] = (cur.tools[t.name] ?? 0) + 1;
    }
    if (cur) cur.end = Math.max(cur.end, at);
  };
  return { push, result: ({ subagent = false } = {}) => ({ session, subagents, subagentParent, costs: [],
    turns: turns.filter((t) => t.calls.length).map((t) => (subagent ? { ...t, origin: 'subagent' } : t)).flatMap(rowsOf) }) };
}
