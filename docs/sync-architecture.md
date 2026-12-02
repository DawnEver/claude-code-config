# Sync Architecture

How this repo's files get from one machine to another, and why the working tree no
longer lives inside a cloud-synced folder.

## 1. The failure this design replaces

Until 2026-08-29 the git working tree itself lived at
`<OneDrive>/Sync/claude/`. OneDrive replicated `.git/` along with everything else.
Git assumes it owns `.git/` exclusively on the local machine; a file-sync daemon
replicating it from another host violates that assumption.

Observed damage on the macOS host:

| Artifact | Meaning |
| --- | --- |
| `.git/index-<machine>`, `index-<machine>-2` | OneDrive conflict copies of the git index |
| `.git/FETCH_HEAD-<machine>`, `FETCH_HEAD-<machine>-1..6` | conflict copies of `FETCH_HEAD` |
| `.git/logs/HEAD` frozen at 2026-08-07 while commits ran to 08-27, plus `logs/HEAD-<machine>` | **the reflog was overwritten — git's undo history was gone** |
| `origin/main-<machine>` on GitHub | a host pushed a divergent branch instead of merging |
| local `main` 11 commits behind `origin/main`, working tree at `+1111/-4106` vs origin | the local tree was a stale partial replica, not new work |

Root cause is not git and not OneDrive individually: it is **two writers against one
non-atomically-replicated directory**. No amount of care in git usage fixes it.

Corollary: a bare repo inside OneDrive (a common suggested workaround) is unnecessary
here — this repo already has a real remote, `github.com/DawnEver/claude-code-config`.
GitHub *is* the compact-packfile remote that idea is reaching for.

## 2. Goals and constraints

1. `.git/` and the working tree are never touched by a file-sync daemon.
2. A handful of hand-written config files still need to reach every machine — those
   are gitignored because they are host-tuned and, historically, secret-bearing.
3. **Not every user of this repo has OneDrive**, or any cloud sync at all. This repo is
   public. The zero-config default must be a plain single-machine install that behaves
   exactly as it does today.
4. No absolute cloud path may appear in any shared or tracked file. Hosts differ in
   username, drive letter and OS. This is the same
   constraint that produced the `~/.claude/system-prompt` convention — see
   `.claude/memory/2026/08/11/system-prompt-paths-symlink.md`.
5. Secrets must not enter the cloud payload or git.

## 3. File classification

Every file in the install belongs to exactly one of four tiers. Getting this split
right is most of the design; it shrinks the cloud payload from "the whole repo" to
three files.

### Tier A — tracked in git, synced via GitHub

Everything under `scripts/`, `skills/`, `output-styles/`, `system-prompt/`,
`claude_plugins/`, `.claude/memory/`, `docs/`, all `*.template.*`
files, `GLOBAL-AGENTS.md`, `keybindings.json`, `AGENTS.md`, `README.md`.

Transport: `git pull` / `git push`. Nothing else.

### Tier B — the sync payload (3 files, plus the optional denylist and trust list)

| File | Why it can't be in git | Why it must be shared |
| --- | --- | --- |
| `claude_settings.json` | env vars, permissions, hook wiring — historically secret-bearing | one settings surface across machines |
| `claude_env_settings.json` | non-secret host config (provider projection rules, seats, bridge) | one projection for the `cc*` and `cods` launchers; the catalogue itself is ai-lab's (`docs/providers.md`) |
| `codex_config.toml` | host-tuned Codex config (model, sandbox, TUI) | same — **but only its hand-edited head**, see below |
| `private-markers` (optional) | the owner's private names; committing the list would be the leak | every host's public-hygiene guards must see the same names |
| `trusted-origins` (optional) | the owner's trust list of repo origins; it names private hosts and orgs | every host must load the same repos' auto-mode rules |

These are small, hand-edited, rarely written concurrently, and contain no `.git`, no
locks, and no atomic-rename storms. This is a workload a file-sync daemon actually
handles correctly. **This is the only thing the cloud folder is responsible for.**

**An agent changes `claude_env_settings.json` through one door**, and only on the user's explicit
request -- the file is live shared state, with the user's other machines saving into it:

```
node scripts/settings/settings.mjs get <dotted.path>                          # secret-looking keys print <redacted>
node scripts/settings/settings.mjs set <dotted.path> <json>
node scripts/settings/settings.mjs add <dotted.path> <json>                   # append to a list if absent
node scripts/settings/settings.mjs remove <dotted.path> <json>                # from a list
node scripts/settings/settings.mjs replace <dotted.path> <old-json> <new-json>
```

It resolves the file as every reader does (`ENV_SETTINGS_PATH`, `scripts/shared/config.mjs`),
writes the link's real target atomically (temp file + rename in its directory), keeps 2-space JSON
and every other key, and refuses -- naming the cause -- a non-JSON value, an absent path for
`remove`/`replace`, or a file that changed between its read and its write.

**The payload has one name on disk: the sync-dir file.** Nothing is hard-linked into the
checkout. Setup used to hard-link every payload file to the repo root (10-23, `25f104f`), and on
2026-11-08 that mirror cost both OneDrive names of `claude_settings.json` and
`claude_env_settings.json`: OneDrive does not support hard links, a write through the repo name
changes the file without its watcher seeing it, and its reconciliation removed the cloud names,
leaving only the repo halves. `~/.claude/settings.json` then pointed at nothing, so every
session ran with no settings and no HUD. `~/.claude` links still point at the cloud file, healed
from it by one rule (`healSyncLink`) on a host without symlink rights; doctor FAILs a managed
link whose target is gone (`link-broken`) and names the target.

The template `claude_settings.template.json` is public and generic; the payload
`claude_settings.json` is the owner's personal file. They are decoupled: doctor requires the
payload to carry the template's keys, never to equal it, and nothing personal or
project-specific goes into the template (`scripts/setup/settings-template.test.mjs`).

#### `codex_config.toml` is not one file, it is three

The obvious classification — "a config file, therefore hand-edited, therefore Tier B" —
is wrong, and a review caught it before this shipped. Codex *writes to this file itself*:
it appends a `[projects.'<absolute path>']` trust block on every new project directory it
visits, plus `[hooks.state.*]` and `[notice]` runtime state. The live file held **30
project blocks spanning two usernames and three drive letters**,
alongside 21 Windows and 4 macOS absolute paths.

Cloud-syncing that whole file would reproduce the exact two-writers problem this design
exists to eliminate — just at lower frequency — and would pollute every host with the
other hosts' dead paths forever. So the file is split by owner:

| Part | Owner | Where it lives |
| --- | --- | --- |
| preamble + `[tui]`, `[plugins.*]`, `[features]`, … | human | **Tier B**, the sync payload |
| `[model_providers.*]` between the setup-managed markers | `claude_env_settings.json` | Tier D, regenerated |
| `[projects.*]`, `[hooks.state.*]`, `[notice]` | Codex itself | **Tier C**, machine-only |
| `shell_environment_policy.set` provenance keys (merged into the head's table if any) | the host declaration's machine name (else `~/.claude/machine.json`) + git `user.name` | per-host only, regenerated (harness §8b) |
| `[features]` table, root `model`, which `[model_providers.*]` | template + `scripts/shared/harness-policy.mjs` + hosts-config `[harness]` | **rendered every setup run** (below) |

`~/.codex/config.toml` is therefore **a real file composed per host**, not a symlink into
the payload: shared head + generated providers block + this host's own state. Splitting
the live 198-line file yielded an 82-line shared head — exactly the section set the
tracked template already declares — and 39 machine-local sections that stop traveling.
`sharedHeadOf()` is idempotent and also runs against the payload on every setup, so state
that leaked in from an older host gets stripped rather than shared.

See `scripts/setup/codex-config-compose.mjs`.

#### Managed parts are rendered, never seeded (user ruling 2026-12-02)

The payload head is seeded from the template once, so on its own it drifts: one host's live file carried
`remote_control = true` and no `hooks` feature long after the template moved. The parts that are policy or
per-host input are therefore **rendered into the live file on every setup run** (and every SessionStart
self-heal), whatever the payload head says:

| Managed part | Rendered from |
| --- | --- |
| `[features]` (whole table) | `codex_config.template.toml`'s `[features]` + `POLICY_CODEX_FEATURES` (`hooks = true`, GOAL-ENDS-BY-USER) + `remote_control`, which policy admits only as `false` |
| root `model` | hosts-config `[harness] codex_model`, else `scripts/shared/codex-model.mjs` |
| `[model_providers.*]` selection | hosts-config `[harness] codex_providers` (absent: every projected provider) |
| `HARNESS_MACHINE` / committer name | the machine file's `[devhost] host`, else `~/.claude/machine.json` |

Per-host inputs are owned by hosts-config (`hosts/<machine>.toml [harness]`), rendered into the machine file by
dev-lab and read through `lab_commons.config.machine()` under cc-config's own interpreter
(`scripts/shared/host-inputs.mjs`); a host without hosts-config (a public install) gets the repo defaults, and setup
names where to declare them. A host declaring `remote_control = true` is an `ERR` and still renders `false`.

**Drift gate.** `node scripts/setup/setup.js --check` (`make check`, part of `make verify`) renders exactly as setup
would, writes nothing, prints the line diff a setup run would apply, and exits 1 when the live
`~/.codex/config.toml` (every line outside the machine-local sections) or the managed groups of `~/.codex/hooks.json`
differ from their render. Doctor FAILs `codex-config-drift` on the same comparison. A machine with no live Codex
config (the forge) has nothing to compare and passes.

### Tier C — machine-local, never synced

| File | Contents |
| --- | --- |
| `~/.claude/claude_env_settings.local.json` | **all API keys**, per-host overrides |
| `~/.claude/sync-dir` | pointer to this machine's sync directory (see §4) |
| active `CODEX_HOME` / `~/.codex/hooks.json` | native machine-hook definitions, merged by setup; trust remains Codex-owned |
| active Codex home's `harness-hooks/` | per-event execution observations, report-only cache audit and last shutdown reminder |
| `~/.claude/settings.local.json`, `.claude/rules/MEMORY.md`, `_meta.json` | per-device generated/local state |

`~/.claude` is a real per-machine directory; only specific children are links into the
repo. Nothing here crosses machines, by construction. Keys therefore never enter the
cloud payload **or** git.

### Tier D — generated, never synced

| File | Generated from | By |
| --- | --- | --- |
| `models.json` | `~/.claude/provider-cache.json` (ai-lab's catalogue) joined with `providers.<name>` projection rules | `regenerateCodexArtifacts()` |
| `codex_config.toml`'s `[model_providers.*]` section (between the two setup-managed markers) | same | same |

Regenerated unconditionally on every `npm run setup`. `models.json` is therefore a
build artifact and drops out of the sync payload entirely — it lives in the repo dir,
gitignored, rebuilt per machine. (The hand-edited part of `codex_config.toml` above
the markers is Tier B; the generated part below them is Tier D. Same file, and the
marker protocol already keeps them separate.)

## 4. Resolving the sync directory

Only **one** component needs to know where the sync directory physically is:
`setup.js`. Everything else reaches Tier B files through the `~/.claude/…` and
`~/.codex/…` links that setup creates. This is the established convention — a shared
config never names a cloud path, it names `~/.claude/...` and lets the per-host link
resolve it.

New module `scripts/shared/sync-dir.mjs`:

```js
export function resolveSyncDir({ repoRoot, env = process.env, home = os.homedir() }) {
  // 1. explicit override — CI, tests, unusual layouts
  if (env.CLAUDE_SYNC_DIR) return expandTilde(env.CLAUDE_SYNC_DIR, home);

  // 2. machine-local pointer file: a single line holding a path.
  //    Not an env var, so it works for GUI-launched apps and non-login shells.
  const pointer = join(home, '.claude', 'sync-dir');
  if (existsSync(pointer)) {
    const p = readFileSync(pointer, 'utf8').trim();
    if (p) return expandTilde(p, home);
  }

  // 3. default: the repo itself. Zero-config, single-machine, no cloud storage.
  //    Identical to the pre-migration behavior.
  return repoRoot;
}
```

Deliberately **no OneDrive auto-detection.** Guessing at `~/Library/CloudStorage/OneDrive-*`
would be wrong for Dropbox/iCloud/Syncthing users, ambiguous when several OneDrive
accounts are mounted, and silently surprising for someone who has OneDrive installed
but does not want their config in it. The pointer file makes the choice explicit and
auditable, and costs one command per machine.

Setup grows a flag to write it:

```
node scripts/setup/setup.js --sync-dir "<path>"
```

which (a) writes `~/.claude/sync-dir`, (b) creates the directory, and (c) **moves** any
Tier B file still sitting in the repo into it (never copies — two copies of
`claude_settings.json` is exactly the drift this migration removes).

## 5. Resulting topology

```
GitHub: DawnEver/claude-code-config
   │  git pull / push
   ▼
<repo>/                ← working tree + .git, NEVER cloud-synced
   ├── scripts/ skills/ system-prompt/ …      (Tier A)
   ├── models.json                            (Tier D, generated, gitignored)
   └── claude_settings.json claude_env_settings.json codex_config.toml
       private-markers trusted-origins        (Tier B mirror: HARD LINKS to the payload, gitignored)

<cloud>/Sync/cc-config/          ← sync payload, no .git   (Tier B, the single source)
   ├── claude_settings.json
   ├── claude_env_settings.json
   ├── codex_config.toml
   ├── private-markers           (optional)
   └── trusted-origins           (optional)

~/.claude/                           ← real per-machine dir
   ├── sync-dir                              (Tier C: points at the payload dir)
   ├── claude_env_settings.local.json        (Tier C: API keys)
   ├── settings.json              -> <cloud>/Sync/cc-config/claude_settings.json
   ├── claude_env_settings.json   -> <cloud>/Sync/cc-config/claude_env_settings.json
   ├── private-markers trusted-origins -> <cloud>/Sync/cc-config/…  (optional)
   ├── CLAUDE.md                  -> <repo>/GLOBAL-AGENTS.md
   ├── skills/ scripts/ output-styles/ system-prompt/  -> <repo>/…
   └── keybindings.json           -> <repo>/keybindings.json

~/.codex/
   ├── config.toml                COMPOSED real file (shared head + generated + local)
   ├── models.json                -> <repo>/models.json
   ├── AGENTS.md                  -> <repo>/GLOBAL-AGENTS.md
   ├── system-prompt/             -> <repo>/system-prompt
   └── skills/<name>/             -> <repo>/skills/<name>  (per-skill)
```

With `resolveSyncDir()` returning the repo root (the no-cloud default), this collapses
to exactly today's layout — every link points into the repo. That is what makes the
change safe for public users.

## 6. Code changes

### `scripts/shared/sync-dir.mjs` (new)
`resolveSyncDir()`, `readSyncDirPointer()`, `writeSyncDirPointer()`, `expandTilde()`.
Pure and fully parameterized (`env`/`home` injectable) so it is testable without
touching the real `$HOME`.

### `scripts/setup/setup.js`
- Link tables gain a `base` field: `'repo'` (default) or `'sync'`.
  ```js
  { src: 'claude_settings.json', dest: 'settings.json', type: 'file', base: 'sync' },
  { src: 'claude_env_settings.json', dest: 'claude_env_settings.json', type: 'file', base: 'sync' },
  // CODEX_LINKS:
  { src: 'codex_config.toml', dest: 'config.toml', type: 'file', base: 'sync' },
  { src: 'models.json', dest: 'models.json', type: 'file' },   // stays repo-based (Tier D)
  ```
- `processLinks()` resolves `link.base === 'sync' ? syncDir : sourceDir`.
- The three "copy from template if absent" blocks target `syncDir` instead of `sourceDir`. They seed the payload
  only; the managed parts of `~/.codex/config.toml` are rendered every run (§3, "Managed parts are rendered").
- `regenerateCodexArtifacts()` is already fully parameterized — it just receives
  `settingsPath`/`codexConfigPath` under `syncDir` and `modelsPath` under `sourceDir`.
- New `--sync-dir <path>` flag (writes pointer, creates dir, migrates Tier B files in).
- Startup banner prints the resolved sync dir, so a mis-set pointer is visible.

### `scripts/setup/check-links.js`
Has its **own** copy of the link loop and three hardcoded `path.join(sourceDir, …)` Tier B
paths. Missing it would have silently broken every SessionStart self-heal and every
`codex` launch: `linkEntry` would return `'source not found'` (which check-links filters
out of warnings) and `regenerateCodexArtifacts` would see `settings: 'missing'` and stay
quiet. Threaded through `linkSourceRoot()` + `getSyncDir()`, and it now also calls
`composeCodexConfigFile()` — `~/.codex/config.toml` is a composed file, so the link loop
cannot detect or repair it.

### `skills/migrate/migrate.js`
Two fixes:
- `migrateRetiredPlugins()` defaulted `settingsPath` to `sourceDir/claude_settings.json`
  and returned `[]` on a missing file, so after the move it would have become a permanent
  silent no-op that still printed "no retired plugin entries" — an actively false report.
  Now defaults to the resolved sync dir and logs a SKIP when absent.
- `findOrphanedLinks()` skipped any symlink whose `realpathSync` threw, i.e. every
  **dangling** link. Tier B links resolving outside the repo are correctly left alone, but
  the mirror case meant a link into a deleted location could never be cleaned. This was
  not hypothetical: `~/.claude/models.md` pointed at a file gone from both repos. Dangling
  links not in `goodDests` are now reported (ones still in `goodDests` are left for
  check-links to re-create).

### `scripts/runtime/cc.js` and `codex.js`
Both provider launchers first run `sync-hook.js --pull` through
`startup-sync.mjs` in a separate Node process. This ordering is intentional: a
fast-forward may replace launcher and setup modules, which must not already be
cached in the host process. Only after sync completes do the launchers
dynamically import their repo-owned modules and read provider configuration.
Claude's child process inherits `CC_CONFIG_STARTUP_SYNCED=1`, so its subsequent
SessionStart hook does not fetch twice; a direct `claude` launch has no marker
and updates normally. Claude's user SessionStart settings are not projected into Codex;
the setup-installed `codc` and `cods` executables perform this on every launch without shell-profile
configuration; these are the guaranteed synchronized Codex entry points.
Offline, dirty, ahead, and diverged states remain non-destructive
fail-open cases, while a successful fast-forward invokes `checkLinks()` to
rebuild links, generated models, and the composed Codex config immediately.

These do **not** need `resolveSyncDir`. `~/.claude/claude_env_settings.json` is already
the per-host indirection setup materializes for exactly this purpose, and §4's own rule
says a consumer should name `~/.claude/...` rather than re-derive a cloud path:
```js
-const envSettingsPath = join(__dirname, '..', '..', 'claude_env_settings.json');
+const envSettingsPath = join(homedir(), '.claude', 'claude_env_settings.json');
```
This keeps `resolveSyncDir`'s blast radius to `setup.js` and `check-links.js`, has no
bootstrap concern, and survives the repo moving again.

`cc-launcher.mjs` / `codex-launcher.mjs` need no change — they already take
`envSettingsPath` as a parameter, and `readMergedEnvSettings({sharedPath, localPath})`
already layers Tier C over Tier B.

### Seeding guard
The template-copy blocks now refuse to run when a sync dir is configured but empty —
that almost always means "the cloud client has not finished downloading", not "seed me".
Seeding would write desensitized templates into the shared folder, which the cloud client
then reconciles against the incoming real files: conflict copies of all three, with the
host running on template config in the meantime. `--init-sync-dir` is the explicit
override for the first machine. setup also warns when a Tier B file reappears in the repo
dir while a pointer is set, since gitignore guarantees git will never mention it.

### `.gitignore`
Every Tier B name is ignored at the repo root: with a sync dir they are the hard-link
mirror, without one (`syncDir === repoRoot`) they are the payload itself. `/*.setup-bak`
covers the private copy a re-link keeps. `setup.test.mjs` pins both (`git check-ignore`)
and that none is tracked.

### Docs
`AGENTS.md` §Architecture and `README.md` get the tier table and the `--sync-dir` step.

## 7. Tests

`scripts/shared/sync-dir.test.mjs` (auto-collected — `npm test` globs
`scripts/shared/*.test.mjs`):

- env var wins over pointer file wins over repo default
- `~` expansion in both env var and pointer file
- empty / whitespace-only pointer file falls through to the repo default
- missing pointer file → repo default (the public zero-config path)
- `writeSyncDirPointer()` is idempotent

`scripts/setup/setup.test.mjs`:
- `base: 'sync'` entries resolve under syncDir, unmarked entries under repoRoot
- with no pointer set, every resolved path is identical to the pre-change layout
  (this is the regression guard for public users)

## 8. Migration runbook

Retired 2026-09-20 — the migration is complete on all three hosts and the legacy
`<OneDrive>/Sync/claude/` directory has been deleted. The runbook is preserved in
`.claude/memory/2026/09/20/sync-migration-runbook-retired.md`; what remains relevant to a
reader of this document is § 3–5, which describe the layout itself.

## 9. Rollback

Nothing is destroyed until step 7. To revert: remove `~/.claude/sync-dir`, re-run
`setup.js --replace` from `<OneDrive>/Sync/claude`, and the old topology returns.
Tier B files are *moved*, so restore them from `<OneDrive>/Sync/cc-config/` if
rolling back before step 7.

## 10. Residual risks

- **Two hosts editing the same Tier B file between syncs** still produces an OneDrive
  conflict copy. Unlike an `.git/index` conflict this is visible, recoverable, and
  affects one small JSON file. Accepted.
- **Hard links.** `claude-hud`'s `config.json` must be a hard link (it rejects symlinked
  configs), and a hard link breaks when a writer *replaces* the inode. An earlier draft
  claimed this migration "strictly reduces" the exposure; that is **backwards**. The file
  was git-tracked, and this design makes `git pull` the primary transport for Tier A — so
  the breaking writer changes from "occasional cloud sync-down" to "every pull that
  touches this file".
  **Fixed:** the tracked file is now `config.template.json` and the real `config.json` is
  gitignored and per-machine (its contents are host tuning: `lineLayout`, `language`,
  `maxWidth`). `ensureClaudeHudConfig()` materializes it from the template on setup and from
  `check-links` at SessionStart, so both halves are self-healing and no git operation
  touches the inode any more.
  Migrating an existing host is silent: the pull leaves a plain file whose content is
  already correct, and `linkEntry` re-links a hardlink entry whose destination is
  content-identical rather than demanding `--replace` — the same reasoning it already
  applied to a symlinked destination.

- **"No absolute cloud path in a shared file" is now enforced, with one accepted
  exception.** `npm run doctor` fails on a machine path in the payload or in tracked code
  (`payload-abs-path` / `hygiene-abs-path`), and runs the same checks at SessionStart via
  `--hook`. This section previously said the invariant was "asserted but not yet enforced";
  it is now a check, and the project-path example it cited is fixed — such an entry is
  written as `~/<project>`, which fabric expands (`fabric-config.mjs`).
  There is no exception: every absolute path in the payload fails.

- **Files-On-Demand placeholders.** A dehydrated cloud file satisfies `existsSync` but its
  first read can block on a network fetch or fail offline, and the launchers read
  `claude_env_settings.json` on the critical path of every `ccc`/`cods` invocation. Pin
  the sync folder to "Always keep on this device". Offline launch behavior is untested.
- **Payload hard links on Windows without symlink rights.** Without Developer Mode, setup
  links the three payload files into `~/.claude/` as hard links, and the cloud client
  *replaces* a file on every download — so each incoming edit silently detaches the host's
  copy (one host read a private copy for 11 days, 2026-10). Defenses, in order:
  enable Developer Mode and re-run `setup.js --replace` so the links become symlinks;
  `healSyncLinks()` (`scripts/setup/check-links.js`) re-links a detached copy to the sync
  copy at SessionStart, in the launchers and every minute in the bridge daemon, but only
  when the sync copy is at least as new — a copy edited here since is reported as a
  conflict, never overwritten; doctor FAILs `link-detached`; and writers
  (`applyConfigChange`) write the sync dir's copy, never the `~/.claude` link.
