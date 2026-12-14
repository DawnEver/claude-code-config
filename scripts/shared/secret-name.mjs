// scripts/shared/secret-name.mjs — which config key names hold a secret, for every redaction pass.
//
// A key whose name ends in `Env` / `_env` (`claudeApiKeyEnv`, `codex_api_key_env`) holds the NAME
// of an env var, not its value: redacting it once rewrote the synced settings with "<redacted>"
// as the variable name, and the launcher sent the key nowhere (B61).

const SECRET_NAME = /token|secret|password|passwd|credential|api[_-]?key|auth|^key$|_key$|-key$|bearer|cookie/i;
const NAMES_AN_ENV_VAR = /(Env|[_-]env)$/;

export const REDACTED = '<redacted>';

/** True when the value under key `name` is a secret to redact. */
export function isSecretName(name) {
  return SECRET_NAME.test(name) && !NAMES_AN_ENV_VAR.test(name);
}
