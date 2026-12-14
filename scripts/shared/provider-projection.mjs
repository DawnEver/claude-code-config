// scripts/shared/provider-projection.mjs — join a host's projection rules with ai-lab's catalogue.
//
// claude_env_settings.json `providers.<name>` holds ONLY host projection rules: which env var
// each host reads the key from (`claudeApiKeyEnv`, `codexApiKeyEnv`). Everything else about a
// provider — url, per-protocol paths, the Claude-role model map, key usernames — is ai-lab's
// catalogue, read from the provider cache (provider-cache.mjs). A key is in the git credential
// store (credential-key.mjs). The fields that used to carry those facts here are refused by name.

import { readFileSync } from 'node:fs';

/** Retired `providers.<name>` fields and where each fact lives now. */
const RETIRED_PROVIDER_FIELDS = {
  url: "ai-lab's providers.toml (the provider cache)",
  claudePath: "ai-lab's providers.toml `anthropic_path`",
  codexPath: "ai-lab's providers.toml `openai_path`",
  models: "ai-lab's providers.toml `models`",
  apiKey: 'the git credential store (rerun setup to migrate it, or: python -m ai_lab.auth login <provider> --task session)',
};

const ENV_VAR_NAME = /^[A-Z_][A-Z0-9_]*$/;
const TEMPLATE = new URL('../../claude_env_settings.template.json', import.meta.url);

/** The template's value of providers.<provider>.<field>, or null when it has none. */
function templateValue(provider, field) {
  try { return JSON.parse(readFileSync(TEMPLATE, 'utf8')).providers?.[provider]?.[field] ?? null; } catch { return null; }
}

/** An error naming every *ApiKeyEnv rule of `provider` that is not an env var name, or null. */
function keyEnvNameError(provider, rules) {
  const bad = Object.entries(rules).filter(([f, v]) => f.endsWith('ApiKeyEnv') && !(typeof v === 'string' && ENV_VAR_NAME.test(v)));
  if (!bad.length) return null;
  return bad.map(([f, v]) => `providers.${provider}.${f} = ${JSON.stringify(v)} in claude_env_settings.json (or its .local override) is not an env var name (${ENV_VAR_NAME}); `
    + `it names the variable the key goes into, not a secret -- set it to claude_env_settings.template.json's ${JSON.stringify(templateValue(provider, f))}`).join('; ');
}

/** An error naming every retired field still present in the merged settings, or null. */
function retiredFieldsError(settings) {
  const found = [];
  for (const [name, block] of Object.entries(settings?.providers || {})) {
    for (const field of Object.keys(block || {})) {
      if (Object.hasOwn(RETIRED_PROVIDER_FIELDS, field)) found.push(`providers.${name}.${field} -> ${RETIRED_PROVIDER_FIELDS[field]}`);
    }
  }
  return found.length ? `retired provider field(s) in claude_env_settings[.local].json, delete them: ${found.join('; ')}` : null;
}

/**
 * The projection rules of `provider` joined with its catalogue row; a local row's rules default to
 * none. A retired field or an unknown name is reported before a broken cache (it needs an edit,
 * not a setup run).
 * @param {{provider: string, settings: object, readCache: () => ({cache: object} | {error: string})}} opts
 * @returns {{rules: object, row: object, available: string[]} | {error: string, available: string[]}}
 */
export function resolveProvider({ provider, settings, readCache }) {
  const available = Object.keys(settings?.providers || {}).sort();
  const retired = retiredFieldsError(settings);
  if (retired) return { error: retired, available };
  const unknown = { error: `Unknown provider: ${provider}. Available: ${available.join(', ') || '(none)'}`, available };
  const read = readCache();
  // A keyless local row (auth "local") has no key to project, so it needs no rules.
  const local = !read.error && read.cache.providers?.[provider]?.auth === 'local';
  const rules = settings?.providers?.[provider] ?? (local ? {} : null);
  if (!rules) return unknown;
  if (read.error) return { error: read.error, available };
  const row = read.cache.providers?.[provider];
  const badName = keyEnvNameError(provider, rules);
  if (badName) return { error: badName, available };
  if (!row) return { error: `provider ${provider} is not in the ai-lab catalogue (provider cache); add it to ai-lab's providers.toml, then rerun setup`, available };
  return { rules, row, available };
}

/** Every catalogue row with projection rules, or local (no rules needed): name -> {rules, row}. */
export function projectedProviders(settings, cache) {
  const out = {};
  for (const [name, row] of Object.entries(cache?.providers || {})) {
    const rules = settings?.providers?.[name] ?? (row?.auth === 'local' ? {} : null);
    if (rules) out[name] = { rules, row };
  }
  return out;
}
