---
name: no-ask-user-question
description: User ruling 2026-11-29 ("A + B") -- Claude Code sessions never use AskUserQuestion; a PreToolUse step denies it and the template's permissions.deny row backs it
title: AskUserQuestion is refused in every ccc-configured Claude session
created: 2026-11-29
tags: [ruling, hooks, bridge, permissions]
---

# AskUserQuestion is refused (user ruling 2026-11-29, "A + B")

- Why: the dialog blocks a session at its terminal; with several sessions per workstation driven over
  Telegram and the dashboard, a question belongs in the reply text, which the bridge mirrors.
- A: `scripts/hooks/no-ask-hook.js`, the first PreToolUse step of `claude-hook.mjs`, denies it with a
  reason (user's wording): write the question in your reply text and end the turn; if the user does
  not answer, skip that question and keep iterating on the other tasks already decided. No bridge mention.
- B: `"AskUserQuestion"` in `claude_settings.template.json` `permissions.deny`; `settings-hooks.mjs --apply`
  now carries the template's deny rows (a floor) into the payload, and doctor `payload-hooks-drift` names
  `permissions.deny` when one is missing.
- The bridge's Claude question path (hook `--question`, adapter `question`/`answer`, `answered locally`) was
  removed. `elicitation_dialog` (MCP) still drives Needs input. Codex `request_user_input` is untouched:
  no ruling on Codex yet.
