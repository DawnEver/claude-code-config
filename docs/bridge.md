# Session bridge: Telegram <-> live sessions

Per-machine daemon that mirrors supported Claude Code and Codex sessions on this machine
into Telegram, and injects your replies back into the **same** session where its live
transport supports control. Independent Codex rollouts have an explicitly read-only
fallback, described below. Why it is shaped
this way: [`harness-architecture.md`](harness-architecture.md) §4-7. This page is the
single description of how it works. Pushes, verdicts and issues are
not mirrored: git and the forge own them.

```
Telegram ── getUpdates / sendMessage ──> daemon.mjs  (one per machine, owns the bot token; host-agnostic)
                                           ├─ codex-adapter.mjs  ── codex app-server proxy ──> shared Codex daemon
                                           └─ claude-adapter.mjs <── 127.0.0.1 TCP ── session-bridge channel + bridge-hook.js
```

## One model for both hosts

Each host adapter turns its host's protocol into the same events — `up {id, cwd, branch?,
backlog[]}`, `prompt {id, text, turnId?}`, `message {id, text, turnId?, itemId?}`, `progress {id, text}`,
`final {id, text, turnId?, status?}`, `approval {id, ref, summary, answerable}`, `down {id}`
— and offers the same interface: `inject`, `status`, `answerApproval`, `answerQuestion`, and `interrupt` where
the host has one (Codex and Antigravity). `daemon.mjs` has no host-specific branch; everything below
holds for Claude, Codex and Antigravity alike.

**Only main sessions are bridged.** Each adapter decides with one predicate,
`isMainSession`, before it emits `up`; anything else never registers, never gets a Topic,
and is never mirrored:

- Codex (`codex-adapter.mjs`, from the Thread fields): main iff `parentThreadId` is null
  and the source kind is in `bridge.codexSources` (default `["cli", "vscode"]`). The kind is a string
  `source` itself (`cli`, `vscode`, `exec`, `appServer`, `unknown`) or an object source's
  key (`custom`, `subAgent`); a missing source is `unknown`. Note that the shared-daemon TUI
  (`codc`) currently reports `vscode`. A user fork (`forkedFromId`, no parent) counts by its
  own source. `thread/started` is judged from its payload
  without a resume; other threads are resumed once to learn it, and never again.
- Claude (`claude_plugins/session-bridge/server.mjs`): in-process subagents never touch the
  bridge. A nested `claude` process (a plugin's `claude -p`, `ccc -p` run from a session's
  shell) is detected because it inherited an outer session's `CLAUDE_PID` (a top-level
  session sets none for its MCP servers), or because a second claude process (the CLI
  binary itself, not a shim or launcher naming it) sits above its own in the process tree.
  The tree walk is best-effort: under Git Bash (MSYS) the Windows parent chain stops at
  `sh.exe`, but a session's shell always carries `CLAUDE_PID`. `channel-<pid>.log` records
  the ancestry and the decision. Its channel keeps serving MCP and registers only as NESTED
  (never a Topic): the daemon answers that process's hook calls `nested`, so they are
  deliberately not mirrored, and leave the hooks' spool.
  The channel answers MCP at once and runs its start probes (the dev-lab declaration and the
  process table, up to 30 s each) on a worker thread (`start-probes.mjs`), dialing the daemon
  only when they answer (`startChannel`). Run synchronously they once outlasted Claude Code's
  MCP connect timeout under load: a fork's channel was killed before it registered, so the
  fork never got a Topic and its hooks spooled unrouted (2026-11-27).
- A Topic a session got before it was known to be non-main is closed quietly
  (`dismiss`) and deleted with the other ended Topics.

### Topics

- **One bot per machine** (`getUpdates` allows one consumer per token); the daemon refuses
  to start twice.
- **One forum group per project**, Topics enabled. Project = origin repo name of the
  session's cwd, so all worktrees of a repo share a group. Unknown projects go to
  `bridge.fallbackChatId`; without one the session is registered but not mirrored.
- **One Topic per session**, titled `[<name> | ]<machine> · <agent> · <suffix> | <project> | <branch>`. The middle part is the session's display, owned by dev-lab (`dev_lab.dev.native_session.display_name` over its table `native_session.json`: the first 6 hex of sha256 of the native session id, extended only while another live session of the group shares it), called through `scripts/shared/native-session.mjs` under cc-config's own interpreter, never re-derived here; when that door fails the bridge logs it once and titles `<machine> · <agent>` without a suffix. The seat is on the status card and the dashboard, not the title. `<name>` is the session's own name: Claude's `/rename` (`custom-title`), else its agent-view name, else its generated title (`ai-title`), read incrementally from the transcript on every hook; Codex's `thread.name` (`thread/name/updated`). A rename retitles the Topic. A session with no name yet keeps the plain title; a group dedicated to one repo can drop `<project>` with `bridge.projects.<repo>.projectInTitle`: `"main"` (keep it only on main/master) or `"never"` (default `"always"`).
  Display-only project names drop a trailing `studio` or `lab` (separated by spaces,
  hyphens or underscores); configuration/routing still use the full origin repo name.
  Ended cached Topics do not reserve suffixes.
  Reattachments rename old active Topics in place, preserving Topic/session IDs. Historical inactive Topics are not bulk rewritten.
- **Mentions are cleared.** Posts are silent; a request still waiting after the grace gets one `@you waiting for you`. Once anything follows it in the Topic (a later post, or the human writing there), that message is deleted, so Telegram's @ badge for the Topic goes away.
- `~/.claude/bridge/topics.json` (`chatId|<agent>:<id>` -> `{topicId, title, closedAt?}`) lets
  a session re-attach to its Topic after a daemon restart or a `--resume`; it is a cache,
  deleting it only means new Topics.

### Session lifecycle (`scripts/bridge/lifecycle.mjs`)

| From | Event | To | Telegram |
| --- | --- | --- | --- |
| — | `up` (new session) | none | nothing |
| — | `up` (cached Topic) | open / closed as cached | status card edited in place (a closed Topic reopens on activity) |
| none | activity | open | create Topic; the status card is its first message (Telegram pins it) |
| open | no activity for `idleCloseMinutes` | closed | close Topic, record `closedAt` (no message) |
| closed | activity | open | reopen the **same** Topic, clear `closedAt` |
| open | `down` | ended | status card edited to `Ended`, close Topic, record `closedAt` (no message) |
| closed / none | `down` | ended | nothing |

- **Events are messages, state is edits**: `up` and `down` post nothing; a session that
  never does anything costs no Telegram call at all. Lifecycle state is shown only by
  editing the status card.
- **Activity** = any prompt, progress, final, approval, attachment, or Telegram inject.
  The Topic is created lazily on the first one, so idle leftovers (the Codex daemon keeps
  threads loaded after their TUI exits) never get a Topic.
- **Deletion**: at startup and hourly, a Topic closed more than `deleteClosedAfterHours`
  ago is deleted (`deleteForumTopic`) and dropped from the cache — also when an idle-closed
  session is still registered (a Codex thread the app-server keeps loaded); its next
  activity creates a fresh Topic. Only a session that reopened its Topic keeps it.
  The hourly run (not the startup one, while sessions still re-register) also closes
  **orphans** — cached open Topics no registered session holds, whose session died while
  the daemon was down — so they age out on the same clock.
- **Telegram drift**: a post refused because the Topic was closed by hand reopens it; a
  Topic deleted by hand is recreated; either way the post is resent once.

### Ordering and echoes

- Every Telegram write of a session runs on one queue, so a final never overtakes its
  prompt and the close never overtakes the last post.
- While a session is brought up (Topic opening, backlog replay), its live events are held,
  then released after the backlog minus the turns the backlog already carried (keyed by
  turn id: a turn that completes during bring-up is reported both ways).
- A prompt injected from the Topic is not echoed back as `> <prompt>`; an inject that
  never echoes is forgotten after 10 minutes.

## Hosts

### Codex

Start sessions with `codc` for the full launcher checkpoints. Do not equate a `codex`
process with a shared-daemon thread: older sessions and explicit `--no-daemon` sessions
can use an embedded app-server. Current CLI documentation describes shared-daemon mode
as the default ([CLI reference](https://developers.openai.com/codex/cli/reference));
the actual connection, not the executable name, determines control support.
With `bridge.botToken` set, `codc` adds `--remote unix://` to every
interactive launch (bare, a prompt, `resume`, `fork`) so the TUI attaches to the shared
app-server daemon. `exec` and other non-interactive subcommands, an explicit `--remote`,
an explicit `--no-daemon`, and third-party providers (`cods`, whose overrides the daemon would not apply) are left as
they are.

- Live sessions = loaded threads (`thread/loaded/list`, polled every 15 s plus `thread/started`)
  that show activity; each is subscribed with `thread/resume` (needs a rollout, so ephemeral
  threads are skipped). Codex keeps an idle thread loaded long after its window closed and
  names no holder, so loaded is a cache, not presence: a thread quiet 10 min (or in
  `systemError`, or already quiet when first seen) is released — unsubscribed, down — and
  watched with `thread/read`; it comes back up, with what ran meanwhile, once it is active or
  updated again.
  The resume asks for no turns (`excludeTurns`); the backlog, turns that started after the
  bridge connected or the thread was released, is read newest first, one turn per
  `thread/turns/list` request, and a turn too large to arrive in time comes as its summary.
  A resume that carried a long thread's whole history (50 MB) outlasted its 30 s timeout, so
  the thread never came up and the history was sent and parsed again every minute
  (2026-12-26). Events that arrive meanwhile are held and follow the `up`.
- Output: prompts, completed commentary immediately as separate messages, status-card
  edits reflecting the native thread state, then the final agent
  message. Already-forwarded commentary is excluded from that final aggregate. A completed
  turn snapshot still repairs missing agent items; reasoning and shell output stay local.
- Inject: `turn/start` when idle, `turn/steer {expectedTurnId}` mid-turn; `/interrupt` =
  `turn/interrupt`.
- `codex app-server proxy` relays bytes to the control socket, which speaks **WebSocket**;
  JSON-RPC rides text frames (`ws-stream.mjs`; Node's `WebSocket` needs a URL, not a stream).

#### Independent local sessions: visible, not remotely controllable

`codex-local.mjs` supplements the RPC adapter with bounded incremental reads of persisted
rollouts under the default `~/.codex/sessions`. Recent main-session conversation or tool
activity registers an **observation-only** session and creates a Topic with an explicit
notice. New user/assistant text is mirrored, including completed commentary, without
forwarding reasoning, tool arguments/output or injected instruction context. Initial
discovery does not dump old conversation text into Telegram.

- Shared loaded thread IDs, ephemeral threads without rollouts, and subagents are not
  mirrored by this fallback. RPC ownership wins, including during a temporary connection
  outage; it must not create a duplicate writer or Topic.
- The status card says **Observation only (local TUI controls)**. Recent rollout activity
  is not proof of an open window or a PID-to-thread mapping. An observation expires after
  ten quiet minutes and returns on fresh activity. Rollout buffering can delay discovery.
- Reply, approval and interrupt are not fabricated: independent sessions have no shared
  live-control endpoint. An attempted reply/interrupt explains that it requires the local
  TUI. To enable full control, **stop that TUI first**, then `codc resume <thread-id>`.
  The bridge never resumes an independent session behind the user's back.
- No-rollout/ephemeral sessions, Codex homes no launch has recorded (see Codex homes) and unsupported transcript schema
  changes remain outside this fallback. It is a tested compatibility reader, not a
  promise that transcripts are a stable upstream API.
- Switching an already-observed thread to RPC preserves its Topic and refreshes its
  control status. It does not replay the entire resumed backlog into that existing
  Topic: the polling/subscription handoff is not an exactly-once history transfer.
  Consult native history for messages in that boundary window.

#### If a local message is missing

1. Identify the native thread, not just a `codex.exe` process. Main shared threads have
   an `up codex:<id>` log; independent persisted sessions can be observation-only.
2. Check routing by **origin repository name**, not the checkout directory name. An
   absent `bridge.projects.<origin-name>` mapping uses `fallbackChatId`; without either,
   the log says the session is not mirrored. Messages are silent, not push notifications.
3. Inspect `~/.claude/bridge/daemon.log`: `send attempt` identifies session, project,
   project/fallback route and Topic; `send acknowledged` records Telegram message IDs.
   An attempt alone is not a delivery receipt. Transport failure can leave outcome
   uncertain; do not blindly resend or recreate Topics and risk duplicates.
4. Check `bridge.codexSources`: both `cli` and `vscode` are normally needed. Doctor warns
   when a configured bridge excludes `vscode`; an explicit restriction is still honored.
5. Run `npm run doctor`. This checks configuration/source invariants, not end-to-end
   Telegram delivery. Reconnect replay is bounded by the adapter's connection/activity
   boundary, not a durable exactly-once outbox; native history remains authoritative.

### Claude

Claude has no shared daemon. Two pieces dial the Claude adapter on 127.0.0.1 (port and
token in `runtime.json`):

- **The session-bridge channel** (`claude_plugins/session-bridge/server.mjs`, an MCP stdio
  server on plain Node) stays connected for the life of the session:
  `register {token, sessionId, cwd}` (`sessionId` = `CLAUDE_CODE_SESSION_ID`, so `--resume`
  re-attaches), then `reply`, `permission_request`.
  The process Claude Code spawns is a thin, stable **front** (`server.mjs`): it owns the
  stdio pipe and the MCP protocol state (initialize, capabilities, instructions, tools/list) for
  the session's life and supervises a forked **worker** (`channel.mjs`) holding the bridge logic
  (daemon link, declaration, tagging). A dead stdio pipe can only be reattached by `/mcp` in the
  session, so nothing that changes lives in the front: it restarts the worker, keeping the MCP
  session, when the worker crashes (backoff 0.5 s .. 60 s; a third failure in a row is named, with
  its cause and door, in `channel-<front pid>.log` and as a channel notice), when the hash of the
  worker's import closure changes on disk (polled every 10 s), when the machine's declaration
  changes (re-read every 5 min), or on `bridge restart`. Each front registers its control
  address (a named pipe on Windows, a unix socket elsewhere) in `~/.claude/bridge/fronts/`; a seat
  restarts every worker itself with `node scripts/bridge/channel-fronts.mjs restart [--session <id> | --all]`
  (`npm run bridge:restart`), which prints each new worker's pid, code hash and declaration
  (`status` prints the same without restarting). A channel started before the front existed is
  not registered: `/mcp` reconnect in that session, once, moves it onto a front.
  Inbound Telegram text arrives in the session as a `<channel source="session-bridge">`
  event. Its socket closing is `down` — the only end signal: one channel is one `claude`
  process, and the socket closes exactly when that process exits.
- **`scripts/hooks/bridge-hook.js`** (wired for `UserPromptSubmit`, `Stop`, `StopFailure`,
  `Notification` and `PreToolUse` as steps of the `claude-hook.mjs` entry, and `PostToolUse` /
  `PostToolUseFailure` for every tool — the mirror misses no edge: a foreground shell reaches the
  board at its PreToolUse, and a prompt approved in the terminal leaves Needs approval at its
  PostToolUse) mirrors every prompt and the
  turn's final assistant text with a one-shot `mirror` call, so output does not depend on
  the model calling `reply`; the other events are cheap state edges (`activity`,
  see Session status). A Claude session never asks through `AskUserQuestion` (see Questions).
  `SessionEnd` is not wired: it also fires on an in-process `/clear` or `/resume`, and
  treating it as the end once unregistered a live channel, so a resumed session's turns
  were all dropped (2026-10-08).
  Every hook finishes under 5 s for the whole event (user ruling D24, 2026-11-17): a hook
  makes ONE daemon call of at most 1 s (`CALL_MS`; a run at most 2.5 s, under the 5 s
  settings timeout), exits 0 on any failure, and prints nothing except a question's denial
  or a Stop's delivery. Calls name the payload's `session_id` — the conversation id current
  in the process; the hook's `CLAUDE_CODE_SESSION_ID` always equals it, so it adds nothing —
  AND the session's claude process: the hook's `CLAUDE_PID`, which Claude Code sets for every
  hook to ITS OWN pid (`CLAUDE_PID: String(process.pid)` in the CLI's hook environment, so a
  nested claude's hooks carry the nested one; read from the installed CLI 2026-11-17). The
  channel registered under that same process, so every way a session comes back routes on
  its first call, with no process-table query on any hook:
  - `/clear` and `/resume` in a terminal: same claude process, new id;
  - `claude --resume` / `--continue` from a new terminal: a new process, whose channel
    registers the resumed id (or, with `--fork-session`, a new one) under its own pid;
  - agent view (open, resume, continue; a background session such as `claude --bg-pty-host
    ... -- claude --session-id <new> --fork-session --resume ...`): a new process with a new
    id, its channel registered without inbound (see below).
  A call no channel can take yet (it beat the channel's registration) is answered
  `routed: false`, never held in the daemon's memory: it waits in the hook's lossless spool
  and is re-sent until a channel takes it (see [The spool](#the-spool)). An id belongs to one
  session at a time: a channel registering it, or a call naming its process, takes it from
  any other. A spooled call carries its process too, since a restarted daemon has forgotten
  every learned id.
  Agent view (and a background relaunch) moves a conversation to a NEW session id in a NEW
  claude process, while the old process and its channel stay connected; the new one does not
  carry ccc's `--dangerously-load-development-channels` flag (agent view passes only
  configuration flags such as `--settings`/`--mcp-config`, and no setting enables
  development channels). Claude Code records the move in the OLD transcript only:
  `{"type":"continued-in","continuedInSessionId":"<new>"}`. That record is the sole trigger
  (a fork shares history but writes none, so it keeps its own Topic). The adapter knows each
  session's transcript (the channel derives it at register, the hooks send `transcriptPath`)
  and reads its last 64 KiB when a session registers or first names its transcript, and
  before every inject. On a hit the new session supersedes the old: the daemon moves the
  Topic (`supersede claude:<old> -> claude:<new> topic=N`; a Topic the new one had is closed),
  messages go to the live session (queued until its next Stop when it has no channel, with a
  note naming `ccc --resume <id>`), and a message sent before the new session connects is
  queued and delivered when it does. The old channel is refused if it re-registers. After a
  daemon restart the transcripts say the move again.
  Inbound never depends on the daemon's memory: every message queued for a session (one
  without a channel, a relaunch not connected yet, or a session not running at all) is kept in
  `~/.claude/bridge/inbound/`, one file per session id, so a handover or a crash loses none; a
  channel that takes inbound gets its queue on register, one without gets it at its next Stop.
  A message for a session that is not running says so (`queued: this session is not running
  now; the message is delivered when it is resumed`) instead of failing.
  The hook's `CLAUDE_PID` names the process RUNNING the hook (Claude Code sets it per process);
  only an MCP server of a nested claude inherits an outer one, which the channel uses to tell
  a nested session. Channel prompts are unwrapped to their text, so the echo suppression above
  drops them. `reply` stays for explicit mid-task messages.
- Every turn end is mirrored, with every assistant text block of the turn (the transcript
  after the last user message, plus `last_assistant_message` when the transcript lags), not
  just the last message. The adapter remembers the blocks it sent since the last prompt
  (`reply` texts included) and posts only new ones, so a Stop-hook continuation (e.g.
  sharp-review) adds just what it wrote. A prompt that is wholly harness/plugin envelopes
  (`<agent-message>`, `<task-notification>`, `<system-reminder>`, `Stop hook feedback:`) is
  not shown, but the answer it triggers is — a background task's or subagent's result
  reaches the Topic. Recognition lives in `isEnvelope` (`claude-adapter.mjs`).
- <a id="reports"></a>**Reports.** A turn no person started (a background task's end, a peer session's message, a
  goal check-in) posts its answer as a *report*: it replaces the report before it, so an unattended
  session keeps one message, its latest word (user ruling 2026-12-31: too many messages; measured
  the day before, 557 posts from one machine). The text stays in the session's own history. An
  answer to a person, a prompt or a question ends the row: the report before it stays. A failed
  turn is never a report.
- What a Notification waits for ("Claude needs your permission to use Bash") is posted with
  a nudge, unless a channel permission request already posted it with buttons.
- A prompt, final or notice the daemon did not take is spooled; activity is not; see
  [The spool](#the-spool). Answers are mirrored like prompts: anything typed into the
  session reaches its Topic.
- No `/interrupt` (use Esc locally).

#### The spool

Every hook finishes under 5 s, so a call the daemon did not take (down, restarting, hung past
the hook's one 1 s call) is kept on disk and delivered later, never waited for. What is kept is
settled by two user rulings:

- **Prompts and answers are always delivered, never dropped** (standing ruling). With them
  goes a notice that asks for the human: an approval or an input a session waits for.
- **Stale activity is dropped and need not be delivered** (user ruling 2026-12-26, successor of
  D226). A bare state change is never kept: the next hook supersedes it. Of a task only the
  present state is kept, because the board needs it: the start of one still open, the end of
  one the board still shows as running. A start and an end that both wait cancel out, and a
  prompt or a final settles the rest (a final lists the open background tasks itself); only a
  running monitor, which is in no such list, stays until its own deadline.

How (`scripts/hooks/bridge-spool.mjs`; all under `~/.claude/bridge/`):

- One directory per session, `spool/<session>/`: `log.jsonl`, append only, with what must
  arrive; `tasks/`, one small file per open task; and an empty file whose NAME is the sender's
  position, `sent.<offset>.<claude pid>.<waits>`. While its session has calls waiting, a hook
  appends instead of calling, so the daemon sees each session's calls in order; other
  sessions call directly.
- Nothing is read or written whole. A hook appends one line; the sender reads the line at the
  offset and renames the position. A session that waits costs its first line per pass, however
  long its log is. (One shared file, read and rewritten at every new line, held the sender at
  600 MB, 2026-12-26.)
- Every run of `bridge-hook.js` (any event) that finds the spool pending and no live sender
  starts the one detached sender (`--send-spool`, one at a time by `spool.lease`). Delivery
  never waits for a Stop.
- The sender delivers PER SESSION, oldest first: a session no channel can take yet keeps its
  calls, in order, while every other session's flow on. It retries with backoff up to 5 s
  while no pass delivers, for up to 10 minutes; then the next hook's sender carries on.
- **Delivery is the only way out of the log.** There is no age or count eviction: the position
  moves past an entry only once the daemon routed and acked it (`ok: true`, not `routed:
  false`), or answered it `nested` (a nested session, deliberately not mirrored). A sender that
  dies re-sends at most the entry it was sending (the adapter drops a final it already sent),
  never skips one. A wholly delivered directory is removed once its claude process is gone.
- An entry the daemon refuses for good (invalid params, unknown method), one whose claude
  process has exited before any channel took it, and a torn line go to `spool.held.jsonl`:
  kept, never dropped.
- Silence is reported by `npm run doctor`. FAIL, so SessionStart says it too: held calls
  (`bridge-spool-held`), and a live session whose calls no channel has taken for 15 minutes
  (`bridge-session-silent`, naming the session; reconnect its session-bridge server with
  `/mcp`). WARN: calls the daemon has not taken for 15 minutes (`bridge-spool-pending`), and a
  kept file of calls nobody queued (`bridge-spool-backlog`).
- A kept file (the held file, a backlog set aside, the `spool.jsonl` / `spool.inflight.jsonl` of
  the layout before 2026-12-27) is queued with
  `node ~/.claude/scripts/hooks/bridge-hook.js --queue-backlog <file>`: its prompts, answers and
  notices go behind what already waits for their session, its activity stays behind, and the
  file is renamed `<file>.queued`. `--dry-run` only counts.
- A replay never hands out queued Telegram messages; only the session's live Stop hook
  delivers those. While that session has spooled calls, its Stop spools its final, so those
  messages reach it at its first Stop after its calls drained.

Nothing to do by hand once this machine has a `bridge.botToken`: the user-scope MCP server
`session-bridge` (`node <repo>/claude_plugins/session-bridge/server.mjs`; the absolute path
lives in each config dir's `.claude.json` — base and every seat — never in synced config) is
written by `scripts/shared/channel-server.mjs`, which `npm run setup` and every `cc.js` launch
run (the CLI can recreate `.claude.json` and drop it; doctor's `channel-server` check FAILs
on a gap), and `ccc` (any official-provider `cc.js` launch)
adds `--dangerously-load-development-channels server:session-bridge`, because custom
channels are not on the research-preview allowlist. A plain `claude` still starts the MCP
server, so a Topic appears, but Claude Code drops channel messages without the flag.
Requires Anthropic auth: on a third-party provider (`ccds`) Claude Code drops channel messages even with the flag (verified live), and Remote Control is unavailable. Such a session (or one started without the flag) still mirrors out, and its Telegram messages are queued: the Stop hook hands them to the session when its current turn ends, as a continuation. An idle session receives nothing until a local prompt starts a turn; the Topic says so when a message is queued.

### Antigravity (agy)

agy has no shared daemon and no channel: its hooks are the only signal
(`scripts/hooks/agy-hook.mjs` -> `forwardAgyHook` in `scripts/bridge/agy-adapter.mjs`). Each of
SessionStart, PreInvocation, PreToolUse, PostToolUse and Stop makes one call, method `agy`, on the
Claude adapter's 127.0.0.1 IPC (same `runtime.json` token); the daemon routes it to `AgyAdapter`,
which emits the standard events. A call fails open and silent within ~1.2 s when no daemon runs.

- **Topic**: on the first hook of a conversation (`conversationId`), cwd from `workspacePaths[0]`.
  Its icon color is Antigravity's (`TOPIC_ICON_COLORS` in `vocab.mjs`; Claude and Codex have theirs).
- **Prompt**: PreInvocation with `invocationNum` 1, text from `lastUserInput` without agy's
  `<USER_REQUEST>` envelope. A Stop continuation (`continuationActive`) is not re-posted.
- **Tasks**: `run_command` (shell) and `invoke_subagent` (agent) from PreToolUse to PostToolUse;
  a turn end settles them.
- **Final**: at Stop, the turn's PLANNER_RESPONSE texts from the transcript tail; a repeat sends nothing new.
- **Telegram -> agy**: always queued (on disk, `inbound/agy-*.json`) and handed to the next Stop,
  which continues the session with `{decision: "continue", reason}`. An idle session waits for a local prompt.
- **Down**: agy has no SessionEnd; a session silent for 3 h (12 h while a turn runs) is reported
  down (withdrawing any pending question/approval controls). Its next hook brings it back under the same id and Topic.
- **Questions (`ask_question`)**: `PreToolUse` relays questions and option buttons to Telegram. In a
  Telegram-started turn, the hook waits up to 10 minutes (hook timeout 660 s) for the answer and
  returns `{decision: "deny", reason: "User answered via Telegram:\\n..."}` so the model reads the
  answer directly without blocking on a local TUI prompt. In a local turn it posts read-only
  (`answerable: false`), returns `{}` at once for the terminal dialog, and emits `question-resolved`
  on `PostToolUse`.
- **Approvals**: in a Telegram-started turn when `settings.json` `toolPermission` is not
  `"always-proceed"` (with `bridge.approvalsFromTelegram: true`), `PreToolUse` for `run_command`,
  `write_file` and `edit_file` posts Accept/Decline buttons, waits up to 10 minutes, and returns
  `{decision: "allow"}` or `{decision: "deny", reason}`. Local turns and `"always-proceed"` never block.
- **`/interrupt`**: arms a pending interrupt on the session (and settles any waiting question or
  approval immediately); the next `PreToolUse` returns `{decision: "deny", reason: "Interrupted from Telegram."}`
  and the next `PreInvocation` returns `{terminate: true, reason: "Interrupted from Telegram."}`
  (`terminationBehavior: "terminate"` + `errorMessage`), clearing the flag once delivered.

## Setup (per machine)

1. **Machine name**: `node scripts/setup/setup.js --machine <NAME>` (writes
   `~/.claude/machine.json`). The daemon will not start without it.
2. **Bot**: `@BotFather` -> `/newbot` -> copy the token; name it after the machine.
   `/setprivacy` -> **Disable**, so the bot sees plain messages in groups.
3. **Groups**: per project, create a group, enable **Topics**, add every machine's bot, and
   make each bot an **admin with "Manage Topics"** (create/close/reopen/pin) and
   **"Delete messages"** (delete old closed Topics; without it the sweep logs the error once
   and retries every hour).
4. **Chat ids**: send a message in the group, then open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` *before* the daemon runs (it would
   consume the update) and read `message.chat.id` (`-100...`) and your `message.from.id`.
5. **Shared config** (non-secret, synced) in `~/.claude/claude_env_settings.json`:
   ```json
   "bridge": {
     "fallbackChatId": -1001111111111,
     "projects": { "claude-code-config": { "chatId": -1002222222222 } },
     "idleCloseMinutes": 30,
     "deleteClosedAfterHours": 24,
     "codexSources": ["cli", "vscode"]
   }
   ```
   The tunables default as shown (`BRIDGE_DEFAULTS` in `scripts/bridge/context.mjs`);
   `0` = never. `codexSources` lists the Codex session source kinds bridged (see above).
6. **Secrets** (machine-local, never synced) in `~/.claude/claude_env_settings.local.json`:
   ```json
   "bridge": {
     "botToken": "123456789:AA...",
     "approvalsFromTelegram": false
   }
   ```
   Any key may be set in either layer; local wins.
   **Who may talk to the bridge** is not a settings key: its one source is the machine
   declaration, hosts-config `hosts/<machine>.toml` `[dev] channels = { "session-bridge" = "<id>" }`,
   read through `python -m dev_lab.dev.devhost channels --json`
   (`scripts/shared/channel-declaration.mjs`, the same reader the channel server uses). That
   declared id is the allowlist: it gates **every** inbound message and button by sender (not by
   chat). The daemon reads it once at start. An unreadable or missing declaration fails closed —
   nothing inbound is accepted, and the daemon log names the door to fix. A leftover
   `bridge.allowedUserIds` key is never read; the daemon names it once — remove it.
7. **Run**: `npm run bridge` (foreground) or `npm run bridge:install` (service: a per-user
   HKCU Run key at logon via `conhost --headless` on Windows (no admin), launchd on macOS,
   `systemd --user` on Linux). Also `bridge:status`, `bridge:uninstall`. The service runs
   `~/.claude/scripts/bridge/daemon.mjs` through the link and logs to
   `~/.claude/bridge/daemon.log` (Windows) or the service manager (others).

   The service is optional: every session start runs `scripts/bridge/ensure.mjs` (Claude
   SessionStart hook; `codex.js` before launching Codex). It is a no-op without a bot
   token or when a daemon on the current source is running, starts a detached daemon when
   none is. A running daemon on older source or config is left to hand itself over (its own
   check, within a minute): a burst of session starts during an edit (subagents, reviewers)
   once restarted it every few seconds. Only `ensure.mjs --replace` kills it — the daemon's
   own handover, and the SessionStart pull that must serve the pulled code — and logs
   `ensure: replacing daemon <pid>` (channels and the Codex adapter reconnect). Concurrent session starts are safe: the daemon takes the exclusive
   `~/.claude/bridge/daemon.lock` before polling Telegram, so at most one survives. A lock
   or runtime file written before the last boot is stale even if its pid was reused.

**Updating a checkout live sessions hold**: `node scripts/setup/setup.js --update` fast-forwards the
checkout, then runs its new setup (runtime worktree to the new head, daemon replaced, the runtime
server registered in every config dir). A channel server still running from the checkout is named, never
stopped: it is a stdio child of its session and serves from memory; its next launch runs from the runtime
worktree (`scripts/bridge/live-update.mjs`).

**Nobody has to run it**: the daemon looks every hour and runs that door itself when the checkout or
its runtime is behind the trunk and the move is lossless. A checkout on another branch, with an edited
tracked file or with a commit its upstream lacks stays as it is, and the daemon's log says why, once
per reason (`scripts/bridge/follow.mjs`).

## Using it

In a session's Topic (allowlisted senders only):

- plain text -> injected into the session (or, while a free-text question waits, its answer;
  see Questions).
- `/status` -> the host's status (`idle`, `turn in progress (…)`, `channel connected`).
- `/interrupt` -> interrupts the turn where the host supports it.

Telegram lets only admins post in a closed Topic: as an admin your message reaches the bot
and reopens the Topic; a non-admin member cannot post there. Long text is split at 4096
chars; 429s honor `retry_after`.

## Approvals

Notifications: every mirrored message is sent silently. What waits for the human — an
approval, a question, a permission Notification — arms a nudge: if after
30 s the session has not moved (no later post, not running again), one `waiting for you` reply
mentions each `allowedUserIds` user by id (`@you`), so it gets through a muted group or
Topic. Handled at the machine within the grace, it mentions nobody.

A turn that ended `failed` (Codex `failed`; Claude `StopFailure`: an API error such as a rate
limit) posts a plain `[failed] …` line to its Topic and, with the dashboard configured, is
alerted in the dashboard bot's private chat with a link to that line (`Bridge.onAlert` ->
`DashboardPush.raise`; [`dashboard.md`](dashboard.md) "Alerts"). Without the dashboard the
Topic is the only channel, so the failed line mentions the human there.

Default: `approval needed on <machine>, answer locally or via official remote`, never
answered. Opt-in per machine with `bridge.approvalsFromTelegram: true`: Accept/Decline
buttons appear, and only presses from `allowedUserIds` on the original delivered message
count. Random references are not reused across daemon restarts; session end, channel
replacement and transport loss withdraw old controls. A press reports **submitted**,
not accepted: the native host arbitrates competing clients. Codex: only `item/commandExecution/requestApproval` and
`item/fileChange/requestApproval` are answerable (`{decision}`); the approval is forgotten
on `serverRequest/resolved`. Claude: the channel declares `claude/channel/permission`; a
press becomes `notifications/claude/channel/permission`. Claude sends no "resolved" signal,
so a prompt answered locally keeps its buttons; what Claude Code does with a late verdict is
unverified. Unknown, repeated or disconnected channel request references are rejected;
no second hook-based approval authority is installed.

## Questions

A Codex or Antigravity question to the user is relayed as below. It is not an approval:
it needs no `approvalsFromTelegram` opt-in, but buttons and text answers still count only
from `allowedUserIds` on the exact delivered message (random reference per question, same
chat/Topic/message checks as approvals). Each question is one message with one button per
option; a question that takes free text (`isOther`, or no options) says
`reply with text to answer`, and while one waits, plain text in the Topic answers it
instead of becoming a prompt (`/status` and `/interrupt` still work). A multi-question
request is answered once every question has an answer. A secret (`isSecret`) question is
never answerable from Telegram: the request is posted as `answer locally` without controls.

- **Codex**: `item/tool/requestUserInput` (`{threadId, questions[{id, header, question,
  isOther, isSecret, options}]}`) is answered with `{answers: {<id>: {answers: [..]}}}`. The
  TUI shows the same question at the same time: **first answer wins** (a race). When the
  TUI answers first, `serverRequest/resolved` withdraws the Telegram controls (a late press
  reads `control inactive`). Status reads Needs input (`waitingOnUserInput`).
- **Claude**: never asks through a dialog (user ruling 2026-11-29, "A + B"). The dialog
  blocks a session at its terminal, and with several sessions per workstation driven over
  Telegram and the dashboard nobody waits there: a question belongs in the reply text, which
  the bridge mirrors like any final, and the answer arrives as the next message. A turn that
  ends with a question reads Idle, with the usual waiting notice. Two layers hold it:
  `scripts/hooks/no-ask-hook.js`, the first `PreToolUse` step of `claude-hook.mjs`, denies
  `AskUserQuestion` with the reason: write the question in your reply text and end the turn;
  if the user does not answer, skip that question and keep iterating on the other tasks
  already decided, and the settings template's
  `permissions.deny` row `AskUserQuestion` holds with hooks off (`settings-hooks.mjs --apply`
  carries it into the payload; doctor's `payload-hooks-drift` names a payload without it).

### Delivery outcomes

Successful replies return acknowledged message IDs. Failed multi-part messages report
the acknowledged chunk count; transport errors are **outcome uncertain**, not proof that
Telegram received nothing. Ordinary message retries may duplicate delivery after a lost
acknowledgement. There is no exactly-once promise or independent conversation database.
Retry exhaustion is recorded in the local daemon log; consult the native session history
for missing replies. Inputs are not automatically resubmitted after an uncertain native
response, and approval decisions are never replayed across restart.

Topic creation is not retried after an uncertain transport/JSON acknowledgement. Without
a confirmed Topic the bridge does not post into the group's general chat. A definite API
rejection permits a retry on later activity; an unknown creation outcome requires checking
Telegram before restarting (the API cannot discover an orphan whose ID was lost).
Failed deletion stays in the cache for a later sweep. Do not delete a suspected orphan
until its identity and lack of a live owner have been verified.
An in-flight delete prevents re-attachment to that Topic: a returning session creates
a fresh binding. If old cleanup fails after the binding changed, a retired-topic cache
entry retains only that old transport identity for retry; it is never a live session route.

Post logs contain routing identifiers and text length, not mirrored prompt/reply content.
Transport exception URLs are not logged because they can contain bot tokens.

## Runtime files (machine-local, `~/.claude/bridge/`)

| File | Purpose |
| --- | --- |
| `runtime.json` | daemon pid, IPC port, IPC token and startup source fingerprint (0600 on POSIX; profile ACL on Windows) |
| `offset.json` | last `update_id` (cache) |
| `topics.json` | session -> Topic (cache; drives re-attach and the delete sweep) |
| `daemon.log` | Windows service log: `up`, `post`, `closed/reopened/deleted topic` lines |
| `channel-<pid>.log` | one per Claude channel process: start (session id and its source), ancestry, decision, connect, exit; pruned after 7 days |

These files are **machine-local and contain local paths** (cwds, which include the user
name) and process ids. They are never mirrored to Telegram and never part of the synced
payload; do not paste them into shared places unredacted.

## Acceptance baseline (2026-10-02)

### Discovery repair verification (2026-10-23)

- Full repository suite: 651 passed, one skipped, zero failed. Doctor and public-hygiene
  checks passed. Focused regression tests cover source defaults, explicit no-daemon
  launches, live commentary, acknowledged/uncertain sends, local rollout privacy,
  shared ownership races, observation-only controls and RPC disconnect during refresh.
- On the affected host, the daemon's existing source reload discovered an additional
  recently active main rollout and received a Telegram acknowledgement for its
  observation-only notice in the project Topic. No user TUI was killed or resumed into
  a second server, and no synthetic outbound test message or paid model probe was used.
- This does not certify independent-session remote injection, all Codex homes, exact
  process presence or lossless reconnect/handoff delivery; those boundaries are above.

The following baseline is historical, not a replacement for the current repair checks.

Evidence levels are deliberately separate: **automated** means a named fixture exercised
the behavior, **live** means an observed native-host/Telegram result, **unverified** means
no sufficient live evidence, and **unsupported** means use the native surface. A passing
unit test is not fleet acceptance. Historical live observations below are not a fresh
retest of a newly edited daemon.

Read-only baseline on Windows: `npm test` passed 367 tests, failed 0, skipped 5.
All five skips require a second writable volume (`scripts/setup/setup.test.mjs`);
cross-volume copy/link behavior remains unverified on this host. `npm run doctor`
reported 0 failures and one `payload-extra-key` warning for `model`: existing tuning
is present, but a new template-seeded install does not inherit it. Executables report
Codex 0.159.3 and Claude Code 2.1.287. `npm run bridge:status` confirms the Windows
Run entry and one live daemon process. This does **not** identify the revision loaded
by that process; disk changes do not prove running-code changes.

The real Codex integration test passed initialize and `thread/loaded/list` against
the running app-server. It does not test live injection, steering or approvals.
Recent daemon logs show successful Codex prompt/progress/final posts, but also earlier
DNS and Telegram polling failures: transport availability is not assumed continuous.
No macOS/Linux or multi-machine acceptance was performed in this baseline.

| Capability | Claude evidence | Codex evidence | Remaining live gate |
| --- | --- | --- | --- |
| Discovery/main-session filtering | Automated: channel ancestry and adapter registration | Automated: native ancestry/source filtering; live handshake/list | Concurrent main/child sessions on each platform |
| Prompt/final mirroring | Automated: hook routing, envelopes and dedupe; historical live clear recovery | Automated: deltas/backlog/final; recent live posts | Re-run after deployment, including failed turns |
| Input and echo suppression | Automated: channel injection/disconnect; historical live closed-topic input | Automated: idle start and expected-turn steering | Local/remote contention and uncertain send outcome |
| Clear/resume/fork | Live clear and in-process resume (2026-10-08); automated process-id routing and id learning | Automated user-fork classification/backlog | Resume identity and full fork isolation for both hosts |
| Command/file approvals | Historical live Claude permission button; automated relay | Automated command/file relay | Native acceptance, local-first/remote-first and stale callbacks |
| Other tool approvals | Unverified: Write/Edit/Bash/WebFetch/MCP coverage under explicit modes | Unsupported remotely outside recognized native methods | Trace emitted request, bridge relay and native outcome separately |
| Questions | None by design: AskUserQuestion is denied (ruling 2026-11-29); a question is reply text | Native-only request_user_input | Do not infer support from ordinary text injection |
| Interrupt | Unsupported remotely; use local Esc | Automated native interrupt | Live interruption and session/turn identity |
| Failure notifications | Automated StopFailure/failure alert formatting | Automated failed-turn alert formatting | Live failure plus muted-group mention delivery |
| Restart/reconnect | Automated disconnect handling; cached-topic lifecycle | Automated transport close and subscriptions | Approved daemon restart, pending request replay and input uncertainty |
| Topic recovery/cleanup | Shared automated lifecycle/drift/delete race fixtures | Shared automated lifecycle/drift/delete race fixtures | Timed cleanup, sleep/wake, deletion failure and rebound identities |

### Isolated live verification procedure

1. Obtain confirmation before service restarts, Telegram sends/deletions or changes on
   another host. Use a dedicated test bot/token and disposable forum group; never run
   a second `getUpdates` consumer for the production bot.
2. Use a separate temporary config home and git workspace containing disposable files.
   Keep credentials machine-local. Point only the test process at its test configuration;
   do not replace the shared payload or native production trust state.
3. Run fake-host/fake-Telegram regression tests first. Record executable versions,
   platform, permission mode, process start and the source revision actually launched.
   Until running-code identity is observable, label a production process revision unknown.
4. For each case correlate native session/thread and turn/request IDs with the bridge
   reference and Telegram chat/topic/message IDs. Record event boundaries and outcomes,
   not tokens, full prompts, private paths or sensitive tool payloads. No new tracing
   subsystem is needed: existing logs plus a sanitized acceptance note suffice.
5. Claude coverage: exercise Write, Edit, safe Bash, disposable-file deletion, WebFetch,
   and MCP in main/child cases. Record local dialog -> channel -> adapter
   -> Telegram -> native result. If no host request was emitted, attribute it to native
   behavior/permission mode rather than declaring a bridge failure.
6. For both hosts test local-first/remote-first, duplicate and stale buttons, disconnect,
   clear/resume/fork and concurrent sessions. Then test lost acknowledgements, partial
   chunks, retries exhausted, manual topic drift, sleep/wake and timed cleanup. Never
   replay an uncertain input or approval merely to obtain a passing result.
7. Repeat Windows, macOS, Linux and then two-host/multi-session isolation. Unavailable
   hosts stay unverified. Clean up only the identified disposable fixtures after approval;
   preserve native operation if a remote capability fails.

Configuration ownership is defined by `sync-architecture.md`, not a second bridge
configuration manager. Existing compose/provider/setup fixtures cover idempotence and
local-state preservation; doctor is read-only. `bridge-revision` compares a live daemon's
startup SHA-256 fingerprint against current non-test bridge/shared source. It warns when
the revision is unknown or changed and never restarts the process; the daemon itself does that within a minute (it compares its startup source and config revisions every minute and hands over through `ensure.mjs`, the same check a session start makes). This is a conservative
source fingerprint, not CLI version or Claude channel-process identity; channel updates
still need separate verification. A pre-reporting daemon is revision-unknown until
an approved restart. Live provider switching and cross-platform service behavior
require separate acceptance evidence.

## Historical live observations (2026-10-02)

- A message posted into a closed Topic reaches the session (the Topic reopens).
- Channels together with `--remote-control` in one Claude session.
- Telegram approval buttons answer a Claude permission request.
- `deleteForumTopic` on a closed Topic (create, close, delete; a later send fails).
- Mirroring after `/clear` and an in-process `/resume` (verified with the per-call process retry; routed since 2026-11-17 by the hook's own `CLAUDE_PID`; see the live verification of that change in its commit).

## Attachments

The native Claude/Codex session owns conversation and execution. Bridge owns live
session-to-Topic routing and attachment authorization; TelegramClient owns Bot API
transport and limits (`ATTACHMENT_LIMITS` in telegram.mjs). Host adapters only project
native inputs/outputs. Downloaded files are bounded transport material, not another
conversation store. Claude's MCP tool and Codex's shell command use the same Bridge
upload operation: no independent destination configuration or upload policy.

Both hosts receive photos and documents posted by allowlisted users into their exact
session Topic. Files download into the machine-local bridge uploads cache (20 MiB per
file, seven-day retention, 100 MiB cap). Names are random, not sender-controlled paths.
Codex receives images as native `localImage` inputs; Claude receives a local file
reference for its Read tool. Attachment content is untrusted, not instructions.

`mail_send` (`to`, `body`, `from`, optional `reply_to`) hands a message for another seat to the machine's
resident dev-lab hearer, which posts it on the family mail server; it answers the id. No interpreter starts, so it
takes about 0.12 s (measured 2026-12-30) where `python -m dev_lab.dev.mail send` takes 0.5 to 2 s. With no live hearer
it writes nothing and names that command. The spool directory is read through `python -m dev_lab.dev.mailpost`.

Claude publishes an explicitly selected workspace file with channel tool
`send_attachment` (`path`, `kind: photo|document`, optional `caption`). A fresh Claude
session is needed to load the new MCP tool. Codex uses its current `CODEX_THREAD_ID`:

```sh
node ~/.claude/scripts/bridge/send-attachment.mjs /absolute/workspace/result.png photo
node ~/.claude/scripts/bridge/send-attachment.mjs /absolute/workspace/report.pdf document
```

Both go through one local IPC method, `attachment`: a channel names its own session; the
CLI authenticates with the runtime token and names `agent` + `sessionId`.

Destinations come from the live session, never from tool arguments. Outgoing paths must
resolve inside that session's workspace; `.git`, `.claude`, `.ssh`, `.env`-style and other
common credential paths are blocked. A Claude Code worktree (`.claude/worktrees/<name>/`) is a
working copy, so its files are judged like any workspace file. This is not a content-based
secret scanner. Review selected files before sending. Downloaded
cache files must first be explicitly copied into the workspace before republishing.
Photos are limited to 10 MiB and may be compressed by Telegram; documents are limited
to 50 MiB and preserve original bytes. Captions are plain text, at most 1024 characters.
Uncertain upload outcomes are not retried; check the Topic before another attempt.
No directory scanning or automatic artifact publication is performed.

## Agents Dashboard

Optional: with `bridge.dashboard.url` (shared) and `bridge.dashboard.hostToken` (local)
set, the daemon pushes a read-only snapshot of its sessions and its accounts' quota
(`scripts/bridge/quota.mjs`) every `everySeconds` (default 15) to the dashboard behind the
Telegram Mini App. Off the message path; a failing gateway only logs. See
[`dashboard.md`](dashboard.md).

Quota is state, read on demand in the dashboard. Its alerts (a window hitting its limit, a
seat problem, an announced extra reset), like a host going offline, are sent by the dashboard
bot to the private chat ([`dashboard.md`](dashboard.md) "Alerts"): the bridge posts nothing
about quota to project groups, and nothing to any group's General topic.

## Claude seats (`scripts/shared/seats.mjs`)

A seat is one Claude login: an account in one Team. One machine can hold several, e.g. the
same account in two Teams. Each seat is declared once, in the top-level `seats` of
`claude_env_settings.json`, with an `alias` unique on each machine it lists:

| Layer | Where | Holds |
| --- | --- | --- |
| base dir | `~/.claude` | code, machine files, plugin installs; plain `ccc` and the IDE extension (which ignores `CLAUDE_CONFIG_DIR`) |
| seat dir | `~/.claude-<alias>` (`CLAUDE_CONFIG_DIR`), except for the seat the base dir's login already holds, which runs in `~/.claude` (one login, never a copied credential) | that seat's login, `.claude.json` (account, user-scope MCP), transcripts; links `CLAUDE.md`, `settings.json`, `skills`, `output-styles`, `keybindings.json` like the base dir, and `plugins` to the base dir's |

- `setup` creates every seat dir of this machine with its links (`SEAT_LINKS`), registers the
  `session-bridge` channel in each dir's `.claude.json`, and says which seats still need a login.
  `check-links` heals seat dirs at SessionStart like the base dir.
- `ccc --seat <alias>` (or `-s <alias>`) runs Claude in that seat; plain `ccc` always uses the base dir, even
  from a shell that inherited another seat. For the seat the base dir holds, the two are the same. A mistyped alias resolves to the one
  seat it is a prefix of or within two edits of (and says so); otherwise the launcher lists the seats. Log a seat in once: `ccc --seat <alias>`, then
  `/login` and pick its Team.
- The channel reports the seat (from `CLAUDE_CONFIG_DIR`): the Topic title shows
  `claude:<alias>`, and the dashboard lists the session under its seat. The base dir counts
  as the seat its login matches.

## Codex homes (`scripts/shared/codex-home.mjs`)

A Codex home (`CODEX_HOME`) is one Codex login: a second ChatGPT account on the same host runs
in its own home. No config declares homes and the bridge never guesses directory names: every
`codc`/`cods` launch and every Codex SessionStart hook runs `ensure.mjs`, which records its
`CODEX_HOME` in `~/.claude/bridge/codex-homes.json` (the base `~/.codex` needs no record).

- The daemon runs one `CodexAdapter` per home — the base home plus each recorded home still on
  disk (`CodexHomes` in `codex-adapter.mjs`) — each attached to its own home's shared
  app-server (`codex app-server proxy` with that `CODEX_HOME`) and reading its own rollouts. A
  home recorded while the daemon runs joins within 15 s; no restart.
- A session reports its home's label as its seat: `null` for the base home, else the dir name
  (`~/.codex-work` -> `work`). The Topic title shows `codex:<label>`; the dashboard lists each
  home's account (its quota series kept per home) and a session under its home's account. Two
  homes on one login are one account. Usage rows carry the label as their `seat`.

## Session status

Each mirrored live session has one editable, pinned status card: it is the Topic's first
message, which Telegram pins itself; only a card re-sent later is pinned explicitly. It shows one state
line and the check time, e.g. `Working · since 14:02` / `Checked 14:05`; the Topic title
already names the session. Independent Codex rollouts explicitly show observation-only
instead of a native control state. Native transitions update it; the refresh
button or `/status` rereads the adapter snapshot without starting a model turn.
Pinning failures do not block the card or conversation. Raw tool/search/edit progress
is suppressed for both current adapters; final answers and approvals remain visible.

- Codex: Codex's own thread status is the one source — `idle`, `active` (Working),
  `active` + `waitingOnApproval` (Needs approval), `active` + `waitingOnUserInput` (Needs
  input), `systemError` (Unknown) — read at resume
  and kept current by `thread/status/changed`; the adapter's own turn/approval records are
  only a fallback before Codex reports one, so a missed turn end can no longer pin a thread
  at Working. A thread stays loaded after its TUI exits; Codex reports it `idle`. Submitting
  approval does not imply native resolution. `/interrupt` remains the explicit native
  interrupt command; no unbound stale Stop button is added.
- Claude: a state machine driven only by hook edges. Connected starts Unknown (or keeps the
  state of the channel it replaces); `UserPromptSubmit`, a Telegram inject, `PreToolUse` and
  `PostToolUse` -> Working; `Stop` / `StopFailure` -> Idle; `Notification`
  `permission_prompt` -> Needs approval, `elicitation_dialog` (MCP) -> Needs input, `idle_prompt` -> Idle; the channel socket closing -> Ended. An interrupted turn fires no Stop
  hook: it reads Working until the next edge (`idle_prompt` fires after about a minute
  idle). A channel `permission_request` alone does not change the state. Reply tool is not
  completion.
- Codex shows Working / Idle / Needs approval / Needs input. Ended (either host) is transport-observed. A card is an observation, not a daemon heartbeat;
  its check time makes stale information visible if the bridge itself stops.

Card message IDs are derived transport pointers in topics.json, never another agent
state store. Reconnect/restart edits the same card with a new callback reference;
sender/chat/Topic/message authentication rejects old or foreign controls. The previous
session's pending writes drain before its replacement updates the card. A deleted
card can be recreated after a definite not-found response; uncertain creation is not
retried. Status failures never suppress native replies or backlog replay.

## Rich replies and acceptance

Final answers use native `sendRichMessage` Markdown. A user screenshot confirmed
headings, tables and code render, but dollar-delimited LaTeX appeared as source text.
A subsequent screenshot confirmed explicit mathematical_expression blocks render
powers, an integral and a matrix correctly. Native mathematical block rendering is
verified on that client. Final-answer Markdown now projects `$...$` and `$$...$$`
to explicit native math tags, preserving surrounding Markdown, code and escaped dollars.
An isolated automatic-projection test returned both inline/block mathematical expressions
and all before/after paragraphs, table, code and final marker. This is API structure
evidence; the user's earlier screenshot independently confirms native block visuals.
The subsequent automatic-projection screenshot confirms inline/display formula visuals,
all surrounding paragraphs, table and END marker, with `$x$` unchanged inside code.
No image-rendering service or PDF generator
has been added. Approval controls and failure alerts remain plain text. Definite
unsupported/format rejection falls back to chunked text; uncertain rich delivery is
neither retried nor downgraded. Original native answer text remains authoritative.

Shell/PowerShell command executions and their output are not mirrored as progress.
Approval prompts retain necessary command details for an informed decision.
Codex answers are assembled from all native agent-message items in order, commentary
included (what the agent said along the way is part of the conversation), deduplicated
by item ID. Turn-completion snapshots repair missed/partial stream content. Backlog
replay uses the same assembly.

Synthetic live Telegram document roundtrips preserved exact bytes; photo upload and
download succeeded with Telegram transformation. Current Codex thread outbound file
publication passed. Automated fixtures cover both hosts' attachment routing; actual
phone-originated inbound delivery and fresh Claude native image reading still need
acceptance. A user screenshot received through the bridge confirmed actual Telegram
photo download and native Codex image delivery. Claude native image reading remains
unverified. Native Remote Control attachment UI testing was waived by the user.

## Unverified

- Whether `UserPromptSubmit` fires for channel-injected prompts (either way no echo:
  the unwrap path drops it, and an unechoed inject expires).
- What Claude Code does with a Telegram verdict for a prompt already answered locally.
- The automatic 24 h sweep deleting a Topic (first candidates are due ~2026-10-03 07:00 UTC).
- The `@you` alert reaching a muted chat.
