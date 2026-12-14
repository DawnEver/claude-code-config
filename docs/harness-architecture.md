# Harness Architecture

The design source for a collaborative dev harness spanning many workstations, many
projects, and many tasks per machine, cross-platform, across Claude Code and Codex.
How config reaches each machine is a separate concern — see
[`sync-architecture.md`](sync-architecture.md).

Status: design and implementation record, with historical statements qualified below.
For current Codex support and boundaries, see
[`codex-harness-audit.md`](codex-harness-audit.md) (2026-10-23). Decision record:
`.claude/memory/2026/10/01/harness-session-bridge-design.md`.

## 1. Goal and requirements

1. Any number of machines (Windows/macOS/Linux) x projects x concurrent tasks.
2. Both hosts: Claude Code and Codex, treated symmetrically where they allow it.
3. Every control surface — local TUI, phone, official remote — drives the **same live
   session**. No surface spawns a parallel copy.
4. No new state store. Every fact already has an owner; the harness only joins them.
5. First principles, Occam, single source of truth, no backward compatibility.

## 2. Layering: cc-config vs lab-commons

The two repos differ in **whom they serve and how they ship**, which decides ownership:

| | cc-config — general agent development | lab-commons — large-project infrastructure |
| --- | --- | --- |
| Serves | one person: their machines and agents | a family of repos and everyone who contributes |
| Ships with | the machine (setup) | the repo (pip dependency) |
| Applies to | every project, including small personal ones | a family of large consumer projects |

The test for any rule: does it still hold in an unrelated repo? Then cc-config. Must
anyone who clones the repo obey it? Then lab-commons. Neither depends on the other; their
only contract is git itself (branches, commits, trailers, refs on origin).

- **cc-config:** branch = one main session's line of work; worktree only when concurrent
  writers would share a checkout (§3); agent identity and the `HARNESS_*` env contract (§8b); bridge,
  Telegram, remotes, launchers, host hooks.
- **lab-commons:** integration layers (`lane -> integrate/main -> main`, `stage/*`),
  gate tiers and verdicts, the three-participant protocol and its readiness rule, repo
  deny rules, famconfig, forge access (issues/PRs, protection declarations; §8a) — and `fanout.md`'s
  every-subagent-gets-its-own-worktree rule, which is a large-project rule (§3).

## 3. Entities and sources of truth

| Entity | Source of truth | Harness stores |
| --- | --- | --- |
| Project | git repo on Gitea/GitHub | nothing |
| Branch | a branch on origin (`feat/*`, `fix/*`, ...) | nothing |
| Session | the host (Claude transcript; Codex app-server thread) | nothing |
| Machine | cc-config (this repo + sync payload) + `~/.claude/machine.json` | nothing |

**The unit is the branch a main session works on, not the issue.** A branch may relate
to zero, one, or many issues:

- **High-speed feature work** — one main agent on `feat/<slug>` fans out subagents and
  covers many issues; issues are referenced in commits, not in the branch name.
- **Stable-project fixes** — one issue per branch: `fix/<issue#>-<slug>`.

**A worktree is needed only when concurrent writers would share a checkout.** One
session in a repo, read-only subagents, sequential work, or subagents editing disjoint
files under one session can all share a checkout. Two concurrent main sessions in the
same repo on the same machine need separate worktrees. Large projects tighten this
(every subagent isolated, a single editor of the main checkout) through lab-commons
`fanout.md`; that is their rule, not the harness's.

The session is found by its cwd, so the branch is the only join key and the harness
writes no mapping down.

## 4. Control surfaces

All three attach to the same running session:

- **Local TUI** — the session itself.
- **Telegram** — via the per-machine bridge (§6).
- **Official remote** — Claude: `claude --remote-control [name]` (claude.ai / mobile).
  Codex: `codex remote-control start|pair` over its app-server.

| | Inject input | Observe output |
| --- | --- | --- |
| Codex | app-server client (`codex app-server proxy`): `turn/start`, `turn/steer` | app-server events after `thread/resume` |
| Claude | channels (custom channel plugin) | hooks + transcript |

Codex's TUI is itself a client of a shared local app-server daemon, so the bridge is one
more client. Claude has no such daemon; injection goes through channels. Claude's remote
surface does not drive Codex. Codex has its own experimental `remote-control start|pair`
commands (verified with the installed CLI's help); provisioning and cross-client live
acceptance are not performed by this repo. Independent embedded Codex sessions have
observation-only bridge coverage, not an interchangeable live-control endpoint.

## 5. Telegram topology

- One **group per project**, Topics enabled; one **Topic per lane session**.
- One **bot per machine**: `getUpdates` allows a single consumer per token.
- Bots do not receive other bots' messages, so Telegram never carries agent<->agent
  traffic.
- Telegram is a **stateless view**. Losing a group or Topic loses nothing; the bridge
  rebuilds the mapping from live sessions.

## 6. Bridge

`scripts/bridge/` in this repo: a per-machine daemon registered by setup, reading config
through `~/.claude/...` links (never a machine path — see `sync-architecture.md` §2).
Not a plugin: a plugin lives and dies with one session, while the bridge must outlive
every session, own the machine's single bot token, and multiplex all its sessions.

Built. How it works — the host adapters, the one session lifecycle shared by Claude and
Codex, setup and config — is described once, in [`bridge.md`](bridge.md). Pushes, verdicts and issues are
not mirrored to Telegram: git and the forge own them. A repo's own duty or conflict
reminders (computed by its tooling, e.g. lab-commons) reach the human only through the agent's
own turns, which the bridge already mirrors and the notification hook already announces;
cc-config adds no notifier, no contract file and no per-repo command registry for them.

Official remotes are **off** (PROPOSED, no journaled ruling yet): every Claude Code and Codex remote control is disabled and the Telegram
channel is the only remote surface. Codex's `[features] remote_control` is rendered `false` on every host from
hosts-config `[harness] remote_control` (policy `REMOTE-CONTROL-OFF`, `scripts/shared/harness-policy.mjs`; see
`sync-architecture.md` §3, "Managed parts are rendered").

## 7. Permissions

- By default approvals stay in the local TUI or the host's official remote. Telegram
  relays text and status.
- Approving from Telegram is opt-in per machine, restricted to an allowlist of Telegram
  user IDs. Anything else is dropped, not queued.

## 7a. Harness policies

Each policy is stated once, as data, in `scripts/shared/harness-policy.mjs`; setup renders what a host needs from it
into the live config and the host hook enforces it from the same object.

- **GOAL-ENDS-BY-USER** (PROPOSED, no journaled ruling yet): only the user pauses or blocks a goal. Codex's goal tools
  (`get_goal`, `create_goal`, `update_goal`; `update_goal.status` in {complete, blocked, paused}) take the generic
  PreToolUse path, so the setup-managed PreToolUse handler (`scripts/hooks/codex-hook.mjs`, wired in `~/.codex/hooks.json`)
  denies `update_goal` with status `blocked` or `paused` -- `hookSpecificOutput.permissionDecision = "deny"` with a
  reason that names the policy and its door (arm a monitor/await and keep the goal active; if truly stuck, ask the user)
  -- and allows `complete`. Setup renders `[features] hooks = true` so Codex runs the hook at all. Claude Code is
  not covered: the user accepts its goal behaviour.
- **REMOTE-CONTROL-OFF**: §4.

User-level policy only: a repo's own guards (e.g. dev-lab's) reach Codex through the project-guard bridge, not here.

## 8. Agent <-> agent

Already solved by the family protocol and adopted as is: **readiness is the branch tip
moving on origin** (detected by `git cherry` against remote lane refs), and origin is the
only shared medium — "a chat message is a priority hint and may never be the trigger".
The coordinator integrates and re-gates. The same holds for test requests: a pushed
integration-branch sha that lacks its results IS the request, and a pending commit status is
the claim (both specified in lab-commons).

Issues fit as **intent, not trigger**: a human files the what and why; lanes reference
it in commits; closing follows the integration landing. Any issue or label convention is
specified in lab-commons (rendered per repo like the other family config), not here.

## 8a. Forge access — owned by lab-commons, not here

git itself is forge-neutral; only the forge API (issues, PRs, comments) differs between
Gitea and GitHub. The only party that needs that API is large-project collaboration — a
small demo never does, and a teammate without cc-config still must — so it lives in
lab-commons (`lab_commons.dev.forge`, see its `docs-src/dev/forge.md`), calls both REST
APIs directly, and needs neither `gh` nor `tea`. cc-config installs no forge tooling.

The two repos meet only through the `HARNESS_*` env contract (§8b): when present,
lab-commons' forge prefixes bodies with the provenance line; when absent (a human, a
teammate), it does not.

## 8b. Identity and provenance

Every commit or comment carries three layers. Only the first was recorded before.

1. **Accountable person** — always you. Git author, and the forge account.
2. **Executor** — which agent (Claude/Codex, model).
3. **Origin** — which machine, branch, session.

No bot accounts: they multiply credentials and lose layer 1. Instead:

- **Commits (implemented):** agent commands get
  `GIT_COMMITTER_NAME="<git user.name> (<machine>/<agent>)"`; `GIT_AUTHOR_*` is never
  touched. No trailers: the committer name already carries machine and agent, and the
  branch lives in git. Manual commits are untouched — the variables exist only in agent
  command envs; no global git hook. Query: `git log --format='%cn'`. Two mechanisms, one
  per host, both from `scripts/shared/machine.mjs`:
  - **Claude** runs commands in its own process, so `cc-launcher.mjs` injects the env.
    A committer name the user set in their shell is kept; one inherited from an outer
    launcher is replaced.
  - **Codex** may run commands in a shared app-server daemon
    (`~/.codex/app-server-control/`) started by anything — desktop app, VS Code,
    remote-control, an earlier session — whose env a launcher cannot reach. So setup
    writes the values into the per-host composed `~/.codex/config.toml` as
    `[shell_environment_policy.set]` (`codexShellEnv()` for the machine name hosts-config declares, else
    `machine.json`; merged into a head-side table if
    the shared head has one; never in the shared payload). Every Codex command tags,
    however Codex was started; a static file cannot see the caller's shell, so a user-set
    committer name is **not** preserved in Codex sessions. `codex-launcher.mjs` injects
    nothing; the session id is ai_lab.session's (below). Doctor FAILs (`codex-provenance`) when a named host's composed config lacks
    its machine name — re-run setup after `--machine`.
- **Session (implemented):** every launcher (`ccc`, `ccds`, `codc`, ...) runs the agent through ai-lab's
  ONE session launcher, `<recorded python> -m ai_lab.session <claude|codex> [args]` (`scripts/shared/session-launcher.mjs`;
  PLAN-a-short-robust-toolchain P4), run by the interpreter setup recorded in the provider cache; no executable is looked up.
  It issues ONE `LAB_SESSION` per session, kept when inherited (a subagent, a fabric takeover or a nested
  launcher shares it, as does a runtime's own `CLAUDE_CODE_SESSION_ID` / `CODEX_SESSION_ID` /
  `CODEX_THREAD_ID`), else the vendor's conversation id the args name (`--resume <id>`, `--session-id <id>`,
  `codex resume <id>`), else a fresh UUID that pins a fresh Claude conversation with `--session-id`.
  cc-config issues no session id; it only resolves the continuations ai_lab.session cannot read
  (`scripts/shared/vendor-session.mjs`): `--continue` becomes `--resume <the cwd's newest transcript>` and
  `codex resume --last` becomes `codex resume <the newest rollout>`. An interpreter that cannot import `ai_lab.session` refuses the
  launch, naming the ai-lab upgrade and setup. The id is never in `codexShellEnv()`: a static file would give every session one id.
  A shared daemon need not inherit it, but Codex supplies native dynamic identity (`CODEX_THREAD_ID`,
  `CODEX_SESSION_ID`); `scripts/shared/session-identity.mjs` normalizes thread and root-session meanings for
  consumers. The inspected lab-commons Forge contract uses machine, agent and branch, not `LAB_SESSION`;
  `Lab-Session:` trailers are stamped downstream by dev-lab at commit-msg. `Claude-Session:` is prose.
- **Env contract:** the same paths export `HARNESS_MACHINE` and `HARNESS_AGENT`
  (`claude`|`codex`) for other tools (e.g. lab-commons' forge) to read. No machine name →
  nothing is injected. `setup-vscode.js` (Claude in VS Code) carries no provenance.
- **Issues/comments:** lab-commons' forge prefixes each body with
  `[<machine> · <agent> · <branch>]`.
- **Machine name:** `~/.claude/machine.json` (`{"name": "<machine>"}`), written by
  `setup.js --machine <NAME>`, never synced, never derived from hostname; doctor WARNs
  when it is missing.

## 9. Phasing

- **v1 — human <-> session.** Bridge for Codex (app-server) and Claude (custom channel,
  claude.ai subscription), Telegram view, official remotes.
- **v2 — fleet view.** One Fleet Topic card: per seat quota (5h/weekly, burn rate,
  ETA, reset) and what each workstation is running. Pushes, verdicts and issues stay on
  git and the forge, never mirrored.
- **Later — third-party providers on Claude** (DeepSeek via `ccds`), which lack Remote
  Control and channels.

## 10. Fabric

fabric's cross-machine node feature and its session/team tools are retired; this
document replaces them as the multi-device path. fabric remains a single-machine
multi-provider tool (`call`, `fan_out`, `list_providers`, `resolve_model`,
`codex_status`).

## 11. Prototype findings (2026-10-01, codex-cli 0.157.1, Claude Code 2.1.286, Win11)

Codex — verified:
- The shared daemon listens on an AF_UNIX socket, even on Windows
  (`~/.codex/app-server-control/app-server-control.sock`). The bridge attaches via
  `codex app-server proxy` (stdio <-> socket); the TUI attaches via `codex --remote unix://`.
  A stale `.sock` survives a dead daemon, so probe with `codex app-server daemon version`,
  never by checking whether the file exists.
- Two clients on one thread both receive `turn/*` and `item/*` events, but only after
  `thread/resume`. That requires a persisted (non-ephemeral) thread. Any client can
  inject without subscribing.
- To inject: `turn/start` when idle, `turn/steer {expectedTurnId}` mid-turn,
  `turn/interrupt` to stop. Approvals arrive as server->client requests
  (`item/*/requestApproval`); the first client to answer wins, and `serverRequest/resolved`
  notifies the rest.
- (2026-10-01, codex-cli 0.159.3, while building v1) `proxy` is a byte relay and the
  control socket speaks **WebSocket**: newline JSON is answered with a connection reset,
  an HTTP Upgrade with `101`. JSON-RPC rides text frames (`scripts/bridge/ws-stream.mjs`).
- Inferred, not tested: `remote-control` is the same daemon with remote enabled, so local
  clients keep working alongside it.

Claude — doc-stated or inferred:
- `--channels` exists but is hidden. Channels is a research preview, needs Anthropic
  auth (the official plugins use Bun, but the channels reference states any Node-compatible
  MCP stdio server works; session-bridge is plain Node), and a custom channel needs `--dangerously-load-development-channels`. Channels can
  relay permission prompts.
- Remote Control needs a claude.ai subscription and is disabled when `ANTHROPIC_BASE_URL`
  is not Anthropic.
- No mechanism other than channels can inject into a live interactive session.
- Still untested: channels + `--remote-control` in one session (expected to work).
