// scripts/shared/codex-model.mjs — the ONE statement of the fleet's default Codex model.
//
// Every composed ~/.codex/config.toml states it at the root (codex-config-compose.mjs
// withCodexDefaultModel); doctor's codex-model check names a host file that drifted.
// User ruling 2026-11-29: the Codex default is gpt-6.2-sol.
export const CODEX_DEFAULT_MODEL = 'gpt-6.2-sol';
