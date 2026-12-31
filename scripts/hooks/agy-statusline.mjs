#!/usr/bin/env node
// scripts/hooks/agy-statusline.mjs — Antigravity's statusLine command (settings.json
// `statusLine: {type: "command", command: "node <~/.claude/scripts>/hooks/agy-statusline.mjs"}`).
// agy writes its status JSON to stdin on every update; the quota tool reads its `quota` pools in place
// (recorded only on a host with a configured dashboard, as hud-hook.js for Claude) and this prints one
// line: model, context use, each pool's most-used window. Never fails the line and never imports the
// bridge/CLI stack on this hot path.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordsQuota } from '../shared/config.mjs';
import { isMain } from '../shared/is-main.mjs';
import { agyPools } from '../usage/quota/quota.mjs';
import { writeAtomic } from '../usage/quota/series.mjs';

const DEADLINE_MS = 4500;

/** The status line for a payload: `Claude Opus 5.5 (Low) · ctx 31% · gemini 5h 2% · claude 7d 40%`. */
export function statusText(p, pools = {}) {
  const parts = [];
  const model = p?.model?.display_name ?? p?.model?.id ?? (typeof p?.model === 'string' ? p.model : null);
  if (model) parts.push(model);
  const ctx = p?.context_window?.used_percentage;
  if (Number.isFinite(ctx)) parts.push(`ctx ${Math.round(ctx)}%`);
  for (const [pool, windows] of Object.entries(pools)) {
    const top = Object.entries(windows).sort(([, a], [, b]) => b.used - a.used)[0];
    if (top) parts.push(`${pool} ${top[0]} ${Math.round(top[1].used)}%`);
  }
  return parts.join(' · ') || 'agy';
}

/** Diagnostic snapshot without the unbounded `subagents` transcript list (which grows past 500 KB). */
export function snapshotPayload(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p) || !('subagents' in p)) return p;
  const { subagents, ...rest } = p;
  return Array.isArray(subagents) ? { ...rest, subagent_count: subagents.length } : rest;
}

function emit(line) {
  try { fs.writeSync(1, `${line}\n`); } catch { /* stdout closed */ }
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const c of process.stdin) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(chunks).toString('utf8');
}

async function recordAgyPools(p, pools, now) {
  if (!Object.keys(pools).length || !recordsQuota()) return;
  let email = String(p?.email ?? '').includes('@') ? p.email : null;
  if (!email) {
    const { agyEmail } = await import('../usage/quota/harnesses.mjs');
    email = agyEmail();
  }
  if (!email) return;
  const { defaultStore, observeAgy } = await import('../usage/quota/store.mjs');
  observeAgy(defaultStore(), email, pools, now);
}

async function main() {
  const raw = await readStdin();
  let p = null;
  try { p = JSON.parse(raw); } catch { /* not JSON */ }
  if (p && typeof p === 'object' && Object.keys(p).length > 0 && !process.env.NODE_TEST_CONTEXT && process.env.CC_CONFIG_AGY_SMOKE !== '1') {
    try {
      const dst = path.join(os.homedir(), '.claude', 'bridge', 'agy-statusline-last.json');
      writeAtomic(dst, JSON.stringify(snapshotPayload(p)));
    } catch { /* diagnostic snapshot only */ }
  }
  let pools = {};
  try {
    const now = Date.now();
    pools = agyPools(p, now);
    await recordAgyPools(p, pools, now);
  } catch { /* quota is optional */ }
  emit(statusText(p, pools));
}

if (isMain(import.meta.url)) {
  const timer = setTimeout(() => { emit('agy'); process.exit(0); }, DEADLINE_MS);
  timer.unref();
  main().catch(() => emit('agy')).finally(() => process.exit(0));
}
