import test from 'node:test';
import assert from 'node:assert/strict';
import { BalanceReader, balanceKeyFor, balanceEntries, readAccount } from './balances.mjs';
import { parseHostPush, SCHEMA_VERSION } from '../shared/dashboard-schema.mjs';
import { balanceView } from '../dashboard/public/view.mjs';

const cache = { providers: { deepseek: { host: 'api.deepseek.com', key_usernames: { session: 'api-key-session' } }, openai: { host: 'api.openai.com', key_usernames: { session: 'api-key-session' } } } };
const getKey = ({ host }) => (host === 'api.deepseek.com' ? { key: 'sk-test' } : { error: 'none' });
const deepseekBody = { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '457.22' }, { currency: 'USD', total_balance: '2.00' }] };

test('balances: a DeepSeek balance per currency is a balance account keyed by its configured entry; the key never leaves', async () => {
  const calls = [];
  const fetch = async (url, opts) => { calls.push([url, opts.headers.Authorization]); return { ok: true, json: async () => deepseekBody }; };
  const a = await readAccount({ provider: 'deepseek', label: null, keyUsername: null }, { cache, getKey, fetch, now: () => 1.7e12 });
  assert.deepEqual(calls, [['https://api.deepseek.com/user/balance', 'Bearer sk-test']]);
  assert.deepEqual([a.key, a.kind, a.provider], ['api:deepseek:default', 'balance', 'deepseek']);
  assert.deepEqual(a.balances, [{ currency: 'CNY', amount: 457.22 }, { currency: 'USD', amount: 2 }]);
  const lab = await readAccount({ provider: 'deepseek', label: 'lab', keyUsername: 'api-key-lab' }, { cache, getKey, fetch, now: () => 1.7e12 });
  assert.equal(lab.key, 'api:deepseek:lab', 'one key per configured entry, whatever key a host holds');
  assert.equal(balanceKeyFor('deepseek', [{ provider: 'deepseek', label: 'lab' }, { provider: 'deepseek', label: null }]), 'api:deepseek:default');
  assert.ok(!JSON.stringify(a).includes('sk-test'));
});

test('balances: a configured entry never vanishes: each wall it hits is its error, naming its cause and its door', async () => {
  const noKey = await readAccount({ provider: 'openai' }, { cache, getKey: () => ({ error: 'no key for api.openai.com in the git credential store; store one: x' }) });
  assert.equal(noKey.key, 'api:openai:default');
  assert.equal(noKey.error, 'unsupported: OpenAI exposes no balance API', 'no reader is said by name, key or not');
  const deepNoKey = await readAccount({ provider: 'deepseek' }, { cache, getKey: () => ({ error: 'no key for api.deepseek.com in the git credential store; store one: x' }) });
  assert.match(deepNoKey.error, /^no key api-key-session@api\.deepseek\.com/);
  const stale = await readAccount({ provider: 'deepseek' }, { cacheError: 'provider cache p is stale: x; rerun `node scripts/setup/setup.js`', getKey });
  assert.match(stale.error, /provider cache .* stale.*setup\.js/);
  const unknown = await readAccount({ provider: 'kimi' }, { cache, getKey });
  assert.match(unknown.error, /kimi is not in the provider catalogue/);
  const failed = await readAccount({ provider: 'deepseek' }, { cache, getKey, fetch: async () => ({ ok: false, status: 401 }) });
  assert.equal(failed.error, 'HTTP 401');
  for (const a of [noKey, deepNoKey, stale, unknown, failed]) assert.deepEqual([a.kind, a.balances], ['balance', []]);
});

test('balances: OpenRouter and Kimi have readers (credits left in USD; Kimi in the currency of its host)', async () => {
  const c = { providers: { openrouter: { host: 'openrouter.ai', key_usernames: { session: 'u' } }, kimi: { host: 'api.moonshot.cn', key_usernames: { session: 'u' } } } };
  const bodies = { 'https://openrouter.ai/api/v1/credits': { data: { total_credits: 25, total_usage: 7.5 } },
    'https://api.moonshot.cn/v1/users/me/balance': { code: 0, data: { available_balance: 49.58, voucher_balance: 46.58, cash_balance: 3 } } };
  const fetch = async (url) => ({ ok: true, json: async () => bodies[url] });
  const or = await readAccount({ provider: 'openrouter' }, { cache: c, getKey: () => ({ key: 'k' }), fetch });
  assert.deepEqual([or.error, or.balances], [null, [{ currency: 'USD', amount: 17.5 }]]);
  const kimi = await readAccount({ provider: 'kimi' }, { cache: c, getKey: () => ({ key: 'k' }), fetch });
  assert.deepEqual([kimi.error, kimi.balances], [null, [{ currency: 'CNY', amount: 49.58 }]]);
});

test('balances: entries validated; the reader refreshes in the background at most every interval', async () => {
  assert.deepEqual(balanceEntries([{ provider: 'deepseek', label: 'main' }, { label: 'x' }, null]), [{ provider: 'deepseek', label: 'main', keyUsername: null }]);
  let t = 0, reads = 0;
  const r = new BalanceReader({ entries: [{ provider: 'deepseek' }], everyMs: 1000, now: () => t, readCache: () => ({ cache }),
    readOne: async () => { reads++; return { key: 'api:deepseek:default', kind: 'balance', provider: 'deepseek', label: null, at: 1.7e12, balances: [] }; } });
  assert.deepEqual(r.read(), []);
  await r.pending;
  assert.equal(r.read().length, 1);
  assert.equal(reads, 1);
  t = 1000; r.read(); await r.pending;
  assert.equal(reads, 2);
  assert.deepEqual(new BalanceReader({}).read(), [], 'nothing configured: nothing read');
});

test('balances: a balance rides the push as an account; the schema bounds it and the view formats amounts', () => {
  const base = { schemaVersion: SCHEMA_VERSION, bootAt: 1, seq: 1, sessions: [] };
  const balance = (key, extra = {}) => ({ key, kind: 'balance', provider: 'deepseek', at: 1.7e12, ...extra });
  const p = parseHostPush({ ...base, accounts: [balance('api:deepseek:default', { balances: [{ currency: 'CNY', amount: 457.22 }, { currency: 'bad', amount: 1 }] }),
    balance('api:deepseek:sk-leak extra'), balance('api:other:default'), balance('deepseek:0123456789ab')] });
  assert.deepEqual(p.accounts, [{ key: 'api:deepseek:default', kind: 'balance', provider: 'deepseek', label: null, at: 1.7e12, error: null, balances: [{ currency: 'CNY', amount: 457.22 }] }]);
  const v = balanceView({ ...p.accounts[0], balances: [{ currency: 'CNY', amount: 457.22 }, { currency: 'USD', amount: 2 }] });
  assert.deepEqual([v.amounts, v.verdict, v.left, v.windows], ['¥457.22 · $2.00', 'ok', null, []]);
});
