// scripts/shared/codex-agents.mjs — the ONE statement of a Codex seat's agent width.
//
// User ruling D321: a workstation runs 6-10 lanes. Codex bounds concurrent agent threads
// per session with `[agents] max_concurrent_threads_per_session` (alias `max_threads`;
// codex-cli 0.172 refuses values below 1 and states no upper bound). The cap counts the
// root thread, so the composed cap is the lane width plus one.
//
// Every composed ~/.codex/config.toml states it (codex-config-compose.mjs
// withCodexAgentWidth); doctor's codex-agent-width check names a host file that drifted.
export const CODEX_LANE_WIDTH = 10;
export const CODEX_MAX_THREADS = CODEX_LANE_WIDTH + 1;
