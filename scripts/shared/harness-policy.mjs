// scripts/shared/harness-policy.mjs -- the ONE statement of harness policies setup renders into a host's
// config and the host hooks enforce. Each policy is data here; setup (codex-config-compose.mjs) renders what
// it needs into the live file, and the hook (scripts/hooks/codex-hook.mjs) reads the same object.

// Only installed Codex events may name receipt files. Installation and observation use the same set.
export const CODEX_HOOK_EVENTS = Object.freeze([
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'SessionEnd',
]);

/**
 * GOAL-ENDS-BY-USER (PROPOSED: no journaled ruling found; awaits the user receipt): only the user pauses or blocks a goal. Codex's goal tools take
 * the generic PreToolUse path, so its `update_goal` call is refused for a status the agent may not set
 * (codex-rs ext/goal spec: status in {complete, blocked, paused}). Claude Code is not covered: the user
 * accepts its goal behavior.
 */
export const GOAL_ENDS_BY_USER = Object.freeze({
  id: 'GOAL-ENDS-BY-USER',
  tool: 'update_goal',
  deniedStatuses: Object.freeze(['blocked', 'paused']),
  reason: 'GOAL-ENDS-BY-USER: only the user pauses or blocks a goal. If you are waiting on background work '
    + 'or a notification, arm a monitor/await and keep the goal active; if truly stuck, ask the user.',
  // Codex runs no hook unless its hooks feature is on: the policy needs it.
  codexFeatures: Object.freeze({ hooks: true }),
});

/**
 * REMOTE-CONTROL-OFF (PROPOSED: no journaled ruling found; awaits the user receipt): every Claude Code and Codex remote control is off; the Telegram channel
 * is the only remote surface. The host declaration states it (hosts-config `[harness] remote_control`);
 * the render refuses any other value.
 */
export const REMOTE_CONTROL = Object.freeze({ id: 'REMOTE-CONTROL-OFF', value: false });

/** The `[features]` keys policy states, overriding the template's and the host's. */
export const POLICY_CODEX_FEATURES = Object.freeze({ ...GOAL_ENDS_BY_USER.codexFeatures });

/** The PreToolUse verdict for a Codex tool call under GOAL-ENDS-BY-USER: a deny output, or null. */
export function goalEndsByUser(input = {}) {
  const tool = String(input.tool_name ?? '').split('.').at(-1);
  if (tool !== GOAL_ENDS_BY_USER.tool) return null;
  const status = input.tool_input?.status;
  if (!GOAL_ENDS_BY_USER.deniedStatuses.includes(status)) return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: GOAL_ENDS_BY_USER.reason } };
}
