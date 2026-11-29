// scripts/bridge/balances.mjs — API platform balances as dashboard accounts (docs/dashboard.md "Accounts").
//
// A balance account is a provider plus the credential it is read with: declared in the shared
// settings as `bridge.balances: [{provider, label?, keyUsername?}]`, never with a key. The key is
// the provider's session key from the git credential store (scripts/shared/credential-key.mjs),
// its host from ai-lab's provider cache. A configured entry never vanishes: a wall it hits (the
// cache refused, the provider not in it, no key on this host, the read failing) is its error,
// naming the cause and the remedy. Each provider is one reader below:
// (key) -> {balances: [{currency, amount}]}; a provider with no balance endpoint is "unsupported".

import { fetchKey, sessionUsername } from '../shared/credential-key.mjs';
import { readProviderCache } from '../shared/provider-cache.mjs';

const TIMEOUT_MS = 15000;   // a hung request must not stall every later refresh

const json = async (res) => {
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

/** provider -> async ({key, host, fetch}) -> {balances: [{currency, amount}]}. */
const READERS = {
  // https://api-docs.deepseek.com/api/get-user-balance
  async deepseek({ key, host, fetch }) {
    const body = await json(await fetch(`https://${host}/user/balance`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(TIMEOUT_MS) }));
    return { balances: (body.balance_infos ?? []).map((b) => ({ currency: String(b.currency), amount: Number(b.total_balance) }))
      .filter((b) => Number.isFinite(b.amount)) };
  },
  // https://openrouter.ai/docs/api-reference/get-credits: credits bought and spent, in USD.
  async openrouter({ key, host, fetch }) {
    const { data } = await json(await fetch(`https://${host}/api/v1/credits`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(TIMEOUT_MS) }));
    const amount = Number(data?.total_credits) - Number(data?.total_usage);
    return { balances: Number.isFinite(amount) ? [{ currency: 'USD', amount }] : [] };
  },
  // https://platform.moonshot.cn/docs/api/balance: the .cn platform bills in CNY, the .ai one in USD.
  async kimi({ key, host, fetch }) {
    const { data } = await json(await fetch(`https://${host}/v1/users/me/balance`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(TIMEOUT_MS) }));
    const amount = Number(data?.available_balance);
    return { balances: Number.isFinite(amount) ? [{ currency: host.endsWith('.cn') ? 'CNY' : 'USD', amount }] : [] };
  },
};

/** Providers known to expose no balance to an API key (Anthropic, OpenAI: spend only, via an Admin key). */
const PROVIDER_NAMES = { anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Gemini', qwen: 'Qwen', glm: 'GLM', ollama: 'Ollama' };

/**
 * A balance account's identity is its configured entry (provider + label), the one place the
 * account is declared: every host reading it, whatever key it holds, reports the same account.
 */
const balanceKey = (entry) => `api:${entry.provider}:${entry.label ?? 'default'}`;

/** The account an API-key session on `provider` spends: its unlabeled entry (the launcher's key), else the first. */
export function balanceKeyFor(provider, entries) {
  const mine = entries.filter((e) => e.provider === provider);
  const e = mine.find((x) => !x.label) ?? mine[0];
  return e ? balanceKey(e) : null;
}

/** The configured entries, valid ones only. */
export function balanceEntries(raw) {
  return (Array.isArray(raw) ? raw : []).filter((e) => typeof e?.provider === 'string')
    .map((e) => ({ provider: e.provider, label: typeof e.label === 'string' ? e.label : null,
      keyUsername: typeof e.keyUsername === 'string' ? e.keyUsername : null }));
}

/**
 * One entry -> its dashboard account (kind 'balance'). Never null: what stops the read is the
 * account's error. `cacheError` is the provider cache's refusal (readProviderCache), remedy included.
 */
export async function readAccount(entry, { cache, cacheError = null, getKey = fetchKey, fetch = globalThis.fetch, now = Date.now } = {}) {
  const base = { key: balanceKey(entry), kind: 'balance', provider: entry.provider, label: entry.label ?? null, at: now() };
  const fail = (error) => ({ ...base, balances: [], error: String(error).slice(0, 200) });
  const reader = READERS[entry.provider];
  if (!reader) return fail(`unsupported: ${PROVIDER_NAMES[entry.provider] ?? entry.provider} exposes no balance API`);
  if (!cache) return fail(cacheError ?? 'no provider cache');
  const row = cache.providers?.[entry.provider];
  if (!row?.host) return fail(`${entry.provider} is not in the provider catalogue (ai-lab providers.toml)`);
  const username = entry.keyUsername ?? sessionUsername(entry.provider, row).username;
  const got = username ? getKey({ host: row.host, username }) : { error: `no key username for ${entry.provider} in the provider catalogue` };
  if (got.error) return fail(got.error);
  try {
    const { balances } = await reader({ key: got.key, host: row.host, fetch });
    return { ...base, balances: balances.sort((a, b) => a.currency.localeCompare(b.currency)), error: null };
  } catch (e) { return fail(e.message ?? e); }
}

/**
 * Reads every configured account at most every `everyMs`, in the background: `read()` is
 * synchronous for the dashboard push and returns the last completed reading.
 */
export class BalanceReader {
  constructor({ entries = [], everyMs = 15 * 60000, log = () => {}, now = Date.now, readCache = () => readProviderCache(), readOne = readAccount }) {
    Object.assign(this, { entries, everyMs, log, now, readCache, readOne });
    this.last = [];
    this.at = -Infinity;
    this.pending = null;
  }

  read() {
    if (this.entries.length && !this.pending && this.now() - this.at >= this.everyMs) {
      this.pending = this.refresh().catch((e) => this.log(`balances: ${e.message}`))
        .finally(() => { this.at = this.now(); this.pending = null; });
    }
    return this.last;
  }

  async refresh() {
    const { cache = null, error: cacheError = null } = this.readCache();
    this.last = await Promise.all(this.entries.map((e) => this.readOne(e, { cache, cacheError })));
  }
}
