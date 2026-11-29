// scripts/shared/turn-provider.mjs -- the provider a turn spends: the one resolution, used by the host's
// scan (scripts/usage/scan.mjs, every new turn) and by the store's one-off backfill (scripts/dashboard/
// deploy.mjs provider-backfill, the rows stored before turns carried it). docs/usage.md "Provider".
//
// In order: the harness's native provider where the transcript states it (a Codex rollout's
// model_provider); else the model looked up in ai-lab's catalogue (each provider's `models`, read through
// ~/.claude/provider-cache.json); else the agent's own vendor (vocab.mjs AGENT_VENDORS); else 'unknown',
// stored by name, never dropped.

import { AGENT_VENDORS } from '../dashboard/public/shared/vocab.mjs';
import { readProviderCache } from './provider-cache.mjs';

/** A catalogue model id as a transcript reports it: Claude Code's context suffix (`[1m]`) is not sent. */
const bare = (model) => model.replace(/\[[^\]]*\]$/, '');

/** model -> provider over the catalogue's rows, the first row listing a model owning it. */
export function catalogueModels(cache) {
  const out = new Map();
  for (const [provider, row] of Object.entries(cache?.providers ?? {})) {
    for (const m of Object.values(row?.models ?? {})) if (typeof m === 'string' && !out.has(bare(m))) out.set(bare(m), provider);
  }
  return out;
}

/** A turn's provider: {agent, model, native} against `models` (catalogueModels). */
export const providerOf = ({ agent, model, native = null }, models) => native || models.get(model) || AGENT_VENDORS[agent] || 'unknown';

/**
 * The resolver over the current catalogue: (turn) => provider, and `error` when the cache was refused
 * (then only the native provider and the agent's vendor resolve; the error names the remedy).
 */
export function providerResolver(read = readProviderCache) {
  const got = read();
  const models = got.error ? new Map() : catalogueModels(got.cache);
  return Object.assign((turn) => providerOf(turn, models), { error: got.error ?? null });
}
