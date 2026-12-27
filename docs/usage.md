# Usage store

Every token, turn, quota window and hour of machine load, kept for months in one SQL database
(Cloudflare D1, beside the dashboard Worker), for the dashboard's Usage tab and for analysis
by a human or an AI. **Metadata only**: ids, times, counts, model, project, branch and tool
names — never a prompt, an answer, a path or a file's content.

```
L0 sources   Claude transcripts  ~/.claude*/projects/**/*.jsonl  (each seat dir too)
             Codex rollouts       ~/.codex/{sessions,archived_sessions}/**/*.jsonl
             quota readings       AccountReader (scripts/bridge/quota.mjs)
             load samples         ResourceReader (scripts/bridge/resources.mjs), every dashboard push
             HPC readings         HpcReader (scripts/bridge/hpc.mjs), a declared read door every few hours
L1 host      scripts/usage/transcripts.mjs  a transcript -> turn rows (pure)
             scripts/usage/scan.mjs         what is new since the cursor (~/.claude/bridge/usage-cursor.json)
             scripts/usage/push.mjs         batches -> POST /api/hosts/<machine>/usage, every 5 min
L2 store     scripts/dashboard/usage-store.mjs + migrations/*.sql   (D1 `agents-usage`, binding USAGE)
L3 readers   Mini App Usage tab (GET /api/usage)   ·   npm run usage (POST /api/hosts/<machine>/query)
```

## Sources of truth

| Fact | Source | Kept as |
| --- | --- | --- |
| tokens, model, calls, tools, times, cwd, branch | the host's own transcript | `turns`, one row per turn per model |
| what a session's work is worth at API list price | Claude's `cost-state` transcript entry | `session_costs` (Codex reports none) |
| quota % per window | the live readings the dashboard already takes | `quota_windows`, the highest use per window |
| CPU / memory / GPU | the bridge's 15 s samples | `resources`, sums per hour |
| HPC jobs, core-hours, quota, billed budget | a host's declared read door (docs/dashboard.md "HPC") | `hpc_usage`, one row per cluster login per reading hour |
| provider | resolved per turn by the scan ("Provider" below) | `turns.provider` |
| project | the cwd's origin repo name (else its dir), an agent worktree counted as its repo | `turns.project` |
| task | the git branch (a lane: docs/harness-architecture.md) | `turns.branch` |
| time | a turn runs from its prompt to its last model call or tool result | `started_at`, `ended_at`; view `turn_times` adds the gap since the session's previous turn |

The transcripts are not copied anywhere: the hosts delete them on their own schedule
(`cleanupPeriodDays`), and the store is the long memory. Nothing is instrumented: a turn's
row exists because the host already wrote it down.

Antigravity's transcripts are `~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript.jsonl`
(`agyTranscript`; `transcript_full.jsonl` is skipped): a turn per USER_INPUT (`human`) or SYSTEM_MESSAGE
(`system`), a call per PLANNER_RESPONSE (`input_tokens` uncached, `cache_read_tokens`, `output_tokens`).
The session is the conversation id, the client `agy`, the account `agy:<email>` (cli.log's login). agy
records no cwd or branch: the project comes from the workspace the bridge noted (`agy-cwd.json`), the branch stays empty.

## Provider

Each turn names the provider it spent, resolved once, by the host's scan, through one function
(`scripts/shared/turn-provider.mjs` `providerOf`): the harness's native provider where the transcript
states it (a Codex rollout's `model_provider`; `openai` is the subscription); else the model looked up in
ai-lab's catalogue (each provider's `models`, read through `~/.claude/provider-cache.json`, the `[1m]`
context suffix dropped), which is how a `ccds` turn reads `deepseek`; else the agent's own vendor
(`vocab.mjs` `AGENT_VENDORS`: claude -> anthropic, codex -> openai, agy -> google); else `unknown`, stored
by that name, never dropped. A refused provider cache resolves by agent only and the push logs the
refusal with its remedy. The Usage bars split by `platformOf(agent, provider)`: the agent when the
provider is its own vendor (the subscription), else the provider.

Turns stored before migration `0007_turn_provider.sql` read `unknown` until the one-off backfill runs
the same function over them. The deploy step, in order (on a machine whose provider cache is current):

```
node scripts/dashboard/deploy.mjs deploy              # applies 0007 (turns.provider, usage_hours rebuilt by provider), then the Worker
node scripts/dashboard/deploy.mjs provider-backfill   # once: UPDATE turns SET provider per stored (agent, model) still 'unknown'
```

The backfill reads only the distinct `(agent, model)` pairs still `unknown` and writes one UPDATE per
resolvable pair; the `usage_hours` triggers move each row's share. A pair that resolves to `unknown`
again is left alone, so running it twice writes nothing new. Rows written: every pre-0007 turn once.

Tokens mean the same on every host: `input` uncached, `cache_read`, `cache_write`, `output`
(reasoning included) and `reasoning` (of output). Codex's own input counts its cached part.

## Delivery

- The bridge daemon runs it, only on a host with a dashboard configured (`bridge.dashboard`,
  docs/dashboard.md): the same host token signs every request. First round a minute after
  start; then every 5 min.
- The cursor keeps, per transcript, its size, mtime and how many rows were sent. Of a changed
  file, the rows from the last sent one onwards go out again (only the last turn can still grow); the store upserts by `(agent, session, turn, model)`. The cursor moves
  only after the store accepted the whole batch, so a failure loses nothing.
- First run: the whole backlog on disk, in rounds of about 2000 rows. About 3 min for 1.4 GB
  of transcripts; the parse yields between chunks, so the daemon keeps serving Telegram.
- Memory: a transcript is read in 1 MB chunks, and the parser of one still being written is kept
  with its position until the file is quiet for an hour, so a round reads what was appended, not
  the file. After a daemon restart each growing file is read once from its start. (Reading every
  changed transcript whole, 0.9 GB per round, held the daemon at 1 to 1.5 GB, 2026-12-26.)
- Size: about 300 rows a day per busy machine, about 50 MB a year. D1's free tier is 5 GB.
- Budget (free tier: 100k rows written, 5M read a day). D1 counts every row a query scans, so
  no reader of the Usage tab scans `turns`: triggers roll each turn into `usage_hours` (one row
  per UTC hour, agent, provider, project, model and machine; `migrations/0002_usage_hours.sql`, keyed by provider since `0007`), and a
  report reads only that and `session_costs` by `last_at` (the session's last turn end, sent
  with its price; before migration 0005 a report scanned all of `turns`, ~40k rows). Writes are
  billed per row and per index entry, so nothing is written that did not change: a re-sent turn,
  price, pull request or commit, or a quota reading no higher than the stored one, is no write. A host sends a quota window only once its use grew, and a round with nothing new is no request;
  `turns` carries no index beyond its key, and `forge_commits` is its own index. Forge
  backfill is capped per host per day (docs/dashboard.md "Code"). Measure with
  `npx wrangler d1 insights agents-usage --timePeriod 1d --sort-by writes --sort-type sum`
  (its 24 h are rolling, not the quota's UTC day). The Worker also holds each range's report 5 min (`REPORT_TTL_MS`, api.mjs).
  Before the rollup, an open Usage tab read ~110k rows per report and spent the 5M in a day
  (2026-10-26). Ad-hoc `npm run usage` queries over `turns` still scan what they touch.

## Reading it

- **Mini App → Usage**: 24 h (by hour) / 7 d / 30 d / 90 d / 1 y. Totals (tokens, agent time, turns, cache hit,
  API value), tokens per day split by agent, and projects, models and machines ranked by
  tokens. Days are the viewer's own. Agent time sums turn durations, so parallel sessions add up.
- **SQL**, from any host that pushes:

  ```
  npm run usage -- schema                      # every table and view, column by column
  npm run usage -- "SELECT project, SUM(output) FROM turns GROUP BY 1 ORDER BY 2 DESC"
  npm run usage -- --json "SELECT * FROM daily WHERE day >= '2026-10-01'"
  ```

  The schema describes itself: `migrations/*.sql` is the one description, and SQLite keeps it,
  comments included, in `sqlite_master.sql`. Views: `daily`, `sessions`, `turn_times`,
  `resources_hourly`.
- **Read-only**: D1 has no read-only role, so the Worker admits one `SELECT` / `WITH … SELECT`
  per request and nothing that writes (`readOnlySql` in `scripts/shared/usage-schema.mjs`),
  at most 5000 rows. D1's Time Travel keeps 30 days of point-in-time restore behind that.

## Setup

Once per Cloudflare account, from a host with `wrangler` signed in:

```
npm run dashboard -- usage-db   # creates D1 agents-usage, binds it in wrangler.jsonc, applies migrations
npm run dashboard -- deploy     # or push to main: CI migrates and deploys
```

A schema change is a new `scripts/dashboard/migrations/NNNN_*.sql`; CI applies it before
each deploy. Rows the parser emits but an older Worker does not know are dropped at the
trust boundary (`parseUsageBatch`), never stored unchecked.
