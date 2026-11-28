---
name: local-llama-ccla-codla
description: ccla/codla launch Claude Code and Codex on the local llama.cpp provider, local-only; the relock PR is blocked on a memory amend
title: ccla and codla on local llama.cpp, local-only sessions
created: 2026-11-27
tags: [providers, llama.cpp, codex, bridge, usage, privacy]
---

# ccla / codla on local llama.cpp (2026-11-27)

## Landed on integrate/main
- #63 `ccla` (Claude Code) and `codla` (Codex) on ai-lab's keyless `llamacpp` row (ai-lab #67).
  A local row (`auth = "local"`) needs no projection rule and no key (`resolveProvider`,
  `projectedProviders`). Claude Code base URL = catalogue anthropic endpoint minus trailing `/v1`
  (`claudeBaseUrl`); Codex block has no `env_key`, `wire_api = "responses"` (llama-server serves it).
- `scripts/shared/local-serve.mjs`: both launchers run `ai_lab.serve ensure <provider>` first; Codex gets
  the running server's `/props` n_ctx as `model_context_window` (one source: the server).
- Local-only (`scripts/shared/local-only.mjs`): `HARNESS_LOCAL_ONLY=1` gates `bridge-hook.js`; the Codex
  bridge drops threads/rollouts whose provider is `auth = "local"` (`isMainSession`, `CodexLocalObserver`);
  ccla adds `--strict-mcp-config --disallowedTools WebSearch,WebFetch` and
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`; codla `mcp_servers={}`, `web_search="disabled"`,
  `analytics.enabled=false`.
- #66 usage scanner never sends a session whose model is any role model of a local row
  (`localModelTest`, re-read per collect).

## Lesson
- A `[model_providers.<id>]` named like a Codex built-in (`openai`, `ollama`, `lmstudio`, `oss`) makes
  Codex refuse the WHOLE config.toml. Hit live: link self-heal recomposed `~/.codex/config.toml` from a
  feature branch in the live checkout. `CODEX_BUILTIN_PROVIDERS` now skips them. Working a branch in the
  live checkout is live for every session -- restore main after.
- `forge` merged #63 before a later push to its branch: push follow-ups as a new PR.

## Later in the session (2026-11-28)
- Several local models behind one llama-server router (ai-lab #73): serve.toml `[llamacpp.models.<name>]`
  tables are the one source, the INI preset is rendered. `ccla -l <name>` / `codla -l <name>` pick one by the
  `-s` rule (scripts/shared/pick-name.mjs: exact, prefix, contained part, near typo; the shortest match every
  other extends wins); a bare `-l` lists them.
- The server stops with the last ccla/codla (release on exit, plus ai-lab's watcher when a window is closed).
- codla + a model not in ~/.codex/models.json fell back to Codex's own metadata: codex.js now writes
  models-local.json with an entry for the chosen model.
- Relocking dev-lab now needs Python 3.14 (cc-config declares 3.13): relock ai-lab and lab-commons only.
- Memory and task files are ASCII only: a user's words are translated and marked (user, translated).
- `<project>` is frozen; its v1 lives in the `<org>` Gitea v1 repo -- connect <project>-v1 there.
