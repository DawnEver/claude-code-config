import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  splitCodexConfig,
  composeCodexConfig,
  sharedHeadOf,
  assertLossless,
  partition,
  withShellEnvSet,
  LOCAL_SECTION_PREFIXES,
  CODEX_TOML_START_MARKER,
  CODEX_TOML_END_MARKER,
  withoutRetiredCodexRootKey,
  rootCodexModel,
} from './codex-config-compose.mjs';
import { readFileSync } from 'node:fs';
import { CODEX_DEFAULT_MODEL } from '../shared/codex-model.mjs';
import { CODEX_MAX_THREADS } from '../shared/codex-agents.mjs';

const TEMPLATE = readFileSync(new URL('../../codex_config.template.toml', import.meta.url), 'utf8');

test('the Codex default model is declared once: the template states none, composition states the declaration', () => {
  assert.equal(CODEX_DEFAULT_MODEL, 'gpt-6.2-sol'); // user ruling 2026-11-29
  assert.equal(rootCodexModel(TEMPLATE), null, 'codex_config.template.toml must not state a root model');
  assert.equal(rootCodexModel(composeCodexConfig({ head: TEMPLATE })), CODEX_DEFAULT_MODEL);
});

test('planted: a head still stating another model is detected and overridden, nested model keys untouched', () => {
  const head = 'model = "gpt-6.1-sol"\n[profiles.fast]\nmodel = "mini"\n';
  assert.equal(rootCodexModel(head), 'gpt-6.1-sol');
  const out = composeCodexConfig({ head });
  assert.equal(rootCodexModel(out), CODEX_DEFAULT_MODEL);
  assert.doesNotMatch(out, /6.1/);
  assert.ok(out.includes('[profiles.fast]\nmodel = "mini"'));
  assert.equal(composeCodexConfig({ head: out }), out);
});

test('local composition omits the retired root WSL flag without changing nested keys or string data', () => {
  const key = 'windows_wsl_setup_acknowledged';
  const head = `# root cleanup\n${key} = false # ignored by native Codex\nmessage = '''\n${key} = false\n'''\n[tui]\n${key} = true\n`;
  const localSections = `[notice]\n${key} = false\n[hooks.state.test]\nenabled = true\n`;
  const out = composeCodexConfig({ head, localSections });
  assert.ok(!out.includes(`${key} = false # ignored`));
  assert.ok(out.includes(`message = '''\n${key} = false\n'''`));
  assert.ok(out.includes(`[tui]\n${key} = true`));
  assert.ok(out.includes(localSections.trim()));
  assert.equal(composeCodexConfig({ head: out }), out);
});

test('retired root filtering recognizes quoted keys but preserves nested inline data and comments', () => {
  const key = 'windows_wsl_setup_acknowledged';
  for (const quoted of [key, `"${key}"`, `'${key}'`])
    assert.equal(withoutRetiredCodexRootKey(`${quoted} = false\nmodel = "x"\n`), 'model = "x"\n');
  const data = `# ''' is only a comment\nvalue = { ${key} = false }\ntext = "${key} = true"\n`;
  assert.equal(withoutRetiredCodexRootKey(data + `${key} = false\n`), data);
});

const SAMPLE = `sandbox_mode = "danger-full-access"
model = "gpt-5.6-sol"

[tui]
theme = "github"

[plugins."rem@cc-market"]
enabled = true

${CODEX_TOML_START_MARKER}
[model_providers.deepseek]
name = "deepseek"
${CODEX_TOML_END_MARKER}

[projects.'c:\\users\\user\\somewhere']
trust_level = "trusted"

[projects."/Users/user/elsewhere"]
trust_level = "trusted"

[hooks.state]
seen = true

[hooks.state."rem@cc-market:hooks/hooks.json:stop:0:0"]
enabled = true

[notice]
hide_rate_limit_model_nudge = true
`;

test('splitCodexConfig: separates preamble, shared sections, generated block and local sections', () => {
  const parts = splitCodexConfig(SAMPLE);

  assert.match(parts.preamble, /sandbox_mode = "danger-full-access"/);
  assert.match(parts.preamble, /model = "gpt-5\.6-sol"/);
  // The preamble stops at the first table header.
  assert.doesNotMatch(parts.preamble, /\[tui\]/);

  const sharedHeaders = parts.shared.map(s => s.header);
  assert.deepEqual(sharedHeaders, ['tui', 'plugins."rem@cc-market"']);

  assert.match(parts.generated, /\[model_providers\.deepseek\]/);
  // The markers themselves are not part of the captured body.
  assert.doesNotMatch(parts.generated, /setup-managed/);

  const localHeaders = parts.local.map(s => s.header);
  assert.deepEqual(localHeaders, [
    "projects.'c:\\users\\user\\somewhere'",
    'projects."/Users/user/elsewhere"',
    'hooks.state',
    'hooks.state."rem@cc-market:hooks/hooks.json:stop:0:0"',
    'notice',
  ]);
});

test('LOCAL_SECTION_PREFIXES covers every machine-written section Codex appends', () => {
  // Guard against silently sharing a new state section: these are the ones observed
  // in a live config (30 projects, 8 hooks.state, 1 notice).
  assert.deepEqual([...LOCAL_SECTION_PREFIXES].sort(), ['hooks.state', 'notice', 'projects']);
});

test('[hooks] and user hook tables stay SHARED; only [hooks.state.*] is machine-local', () => {
  // Claiming the whole `hooks` namespace silently deleted user-authored Codex hook
  // config from the shared head.
  const src = '[hooks]\nenabled = true\n\n[hooks.on_start]\ncmd = "x"\n\n[hooks.state]\nseen = 1\n';
  const head = sharedHeadOf(src);
  assert.match(head, /\[hooks\]/);
  assert.match(head, /\[hooks\.on_start\]/);
  assert.doesNotMatch(head, /\[hooks\.state\]/);
});

test('a [model_providers.*] table OUTSIDE the markers is not baked into the shared head', () => {
  // Otherwise it lands in the cloud payload and then collides with the regenerated
  // block — duplicate TOML tables, fleet-wide.
  const src = 'model = "x"\n\n[model_providers.stray]\nname = "stray"\n\n[tui]\na = 1\n';
  const head = sharedHeadOf(src);
  assert.doesNotMatch(head, /model_providers/);
  assert.match(head, /\[tui\]/);
});

test('a table header with a trailing comment is recognized', () => {
  const src = "model = \"x\"\n\n[projects.'/tmp/a']  # trusted earlier\ntrust_level = \"trusted\"\n";
  const head = sharedHeadOf(src);
  // Previously unrecognized: the machine-local path leaked into the payload AND the
  // rest of the file collapsed into the preamble.
  assert.doesNotMatch(head, /projects/);
  assert.doesNotMatch(head, /trust_level/);
});

test('a header-looking line INSIDE a multi-line string is not treated as a header', () => {
  // The worst case: this used to split the file mid-string, drop the closing delimiter,
  // and write unterminated TOML back over the cloud payload.
  const src = 'notes = """\n[projects.evil]\n"""\n\n[tui]\ntheme = "x"\n';
  const head = sharedHeadOf(src);
  assert.match(head, /\[projects\.evil\]/, 'string body must be preserved verbatim');
  assert.equal((head.match(/"""/g) || []).length, 2, 'delimiters must stay balanced');
  assert.match(head, /\[tui\]/);
});

test("the same holds for ''' multi-line strings", () => {
  const src = "notes = '''\n[notice]\n'''\n\n[tui]\na = 1\n";
  const head = sharedHeadOf(src);
  assert.match(head, /\[notice\]/);
  assert.equal((head.match(/'''/g) || []).length, 2);
});

test('array-of-tables [[x]] is left as content, never mis-split', () => {
  const src = 'model = "x"\n\n[[mcp_servers]]\nname = "one"\n\n[[mcp_servers]]\nname = "two"\n';
  const head = sharedHeadOf(src);
  assert.equal((head.match(/\[\[mcp_servers\]\]/g) || []).length, 2);
  assert.match(head, /name = "one"/);
  assert.match(head, /name = "two"/);
});

test('assertLossless accepts well-formed input', () => {
  assert.equal(assertLossless(SAMPLE), true);
});

test('partition assigns every line exactly once', () => {
  const { lines, kind } = partition(SAMPLE);
  assert.equal(lines.length, kind.length);
  assert.equal(kind.filter(k => !k).length, 0);
});

test('sharedHeadOf: strips local sections and the generated block, keeps hand-edited content', () => {
  const head = sharedHeadOf(SAMPLE);

  assert.match(head, /sandbox_mode/);
  assert.match(head, /\[tui\]/);
  assert.match(head, /\[plugins\."rem@cc-market"\]/);

  // Everything machine-written is gone — this is what gets written to the cloud payload.
  assert.doesNotMatch(head, /\[projects\./);
  assert.doesNotMatch(head, /\[hooks\./);
  assert.doesNotMatch(head, /\[notice\]/);
  assert.doesNotMatch(head, /model_providers/);
  assert.doesNotMatch(head, /setup-managed/);
});

test('sharedHeadOf: is idempotent', () => {
  const once = sharedHeadOf(SAMPLE);
  assert.equal(sharedHeadOf(once), once);
});

test('composeCodexConfig: head + generated block + local sections, in that order', () => {
  const out = composeCodexConfig({
    head: 'model = "x"\n\n[tui]\ntheme = "github"\n',
    providersBlock: '[model_providers.deepseek]\nname = "deepseek"\n',
    localSections: "[projects.'/tmp/a']\ntrust_level = \"trusted\"\n",
  });

  const iHead = out.indexOf('[tui]');
  const iGen = out.indexOf('[model_providers.deepseek]');
  const iLocal = out.indexOf("[projects.'/tmp/a']");
  assert.ok(iHead >= 0 && iGen > iHead && iLocal > iGen, `bad order: ${out}`);

  assert.ok(out.includes(CODEX_TOML_START_MARKER));
  assert.ok(out.includes(CODEX_TOML_END_MARKER));
});

test('composeCodexConfig: round-trips through split without drifting', () => {
  const out = composeCodexConfig({
    head: sharedHeadOf(SAMPLE),
    providersBlock: '[model_providers.deepseek]\nname = "deepseek"\n',
    localSections: splitCodexConfig(SAMPLE).local.map(s => s.text).join('\n'),
  });

  // Composing the split of a composed file must be a fixed point.
  const again = composeCodexConfig({
    head: sharedHeadOf(out),
    providersBlock: '[model_providers.deepseek]\nname = "deepseek"\n',
    localSections: splitCodexConfig(out).local.map(s => s.text).join('\n'),
  });
  assert.equal(again, out);
});

test('composeCodexConfig: omits the marker block entirely when there are no providers', () => {
  const out = composeCodexConfig({ head: 'model = "x"\n', providersBlock: '', localSections: '' });
  assert.doesNotMatch(out, /setup-managed/);
  assert.equal(out.trim(), `model = "${CODEX_DEFAULT_MODEL}"

[agents]
max_concurrent_threads_per_session = ${CODEX_MAX_THREADS}`);
});

test('composeCodexConfig: a host with no local sections yields no trailing noise', () => {
  const out = composeCodexConfig({
    head: 'model = "x"\n',
    providersBlock: '[model_providers.a]\n',
    localSections: '',
  });
  assert.ok(out.endsWith('\n'));
  assert.doesNotMatch(out, /\n\n\n/);
});

test('splitCodexConfig: tolerates a file with no generated block', () => {
  const parts = splitCodexConfig('model = "x"\n\n[tui]\ntheme = "a"\n');
  assert.equal(parts.generated, '');
  assert.deepEqual(parts.local, []);
  assert.deepEqual(parts.shared.map(s => s.header), ['tui']);
});

test('splitCodexConfig: an unterminated generated block does not swallow the rest of the file', () => {
  const broken = `model = "x"\n${CODEX_TOML_START_MARKER}\n[model_providers.a]\n\n[projects.'/tmp/a']\ntrust_level = "trusted"\n`;
  const parts = splitCodexConfig(broken);
  // Local sections must still be recoverable even if the end marker was lost, otherwise
  // a truncated file would silently drop this host's project trust list.
  assert.deepEqual(parts.local.map(s => s.header), ["projects.'/tmp/a'"]);
});

// ── per-host shell_environment_policy.set (provenance, harness-architecture §8b) ──

const VARS = { HARNESS_MACHINE: 'WS9', GIT_COMMITTER_NAME: 'Me "Q" (WS9/codex)' };

test('withShellEnvSet: appends a set table when the head has none', () => {
  const out = withShellEnvSet('model = "x"\n', VARS);
  assert.match(out, /^\[shell_environment_policy\.set\]$/m);
  assert.match(out, /^HARNESS_MACHINE = "WS9"$/m);
  assert.match(out, /^GIT_COMMITTER_NAME = "Me \\"Q\\" \(WS9\/codex\)"$/m);
  assert.equal(withShellEnvSet('model = "x"\n', {}), 'model = "x"\n');
});

test('withShellEnvSet: keeps the head table and its keys, adds set once', () => {
  const head = 'model = "x"\n\n[shell_environment_policy]\ninherit = "core"\n\n[tui]\ntheme = "a"\n';
  const out = withShellEnvSet(head, VARS);
  assert.equal(out.match(/^\[shell_environment_policy\]$/gm).length, 1);
  assert.match(out, /inherit = "core"/);
  assert.match(out, /theme = "a"/);
  assert.equal(out.match(/HARNESS_MACHINE/g).length, 1);
});

test('withShellEnvSet: merges into an existing [shell_environment_policy.set] table', () => {
  const head = '[shell_environment_policy.set]\nFOO = "1"\nHARNESS_MACHINE = "stale"\n';
  const out = withShellEnvSet(head, VARS);
  assert.equal(out.match(/^\[shell_environment_policy\.set\]$/gm).length, 1);
  assert.match(out, /FOO = "1"/);
  assert.doesNotMatch(out, /stale/);
  assert.match(out, /HARNESS_MACHINE = "WS9"/);
});

test('withShellEnvSet: merges into an inline set = { ... }', () => {
  const head = '[shell_environment_policy]\ninherit = "all"\nset = { FOO = "1", HARNESS_AGENT = "old" }\n';
  const out = withShellEnvSet(head, { HARNESS_AGENT: 'codex' });
  assert.doesNotMatch(out, /\[shell_environment_policy\.set\]/);
  assert.match(out, /^set = \{ FOO = "1", HARNESS_AGENT = "codex" \}$/m);
  assert.match(out, /inherit = "all"/);
});

test('the Codex agent width is declared once: composition states it in [agents], replacing the head\'s and its alias', async () => {
  const { codexAgentThreads } = await import('./codex-config-compose.mjs');
  const { CODEX_LANE_WIDTH, CODEX_MAX_THREADS } = await import('../shared/codex-agents.mjs');
  assert.equal(CODEX_MAX_THREADS, CODEX_LANE_WIDTH + 1, 'the root thread counts against the cap');
  assert.equal(codexAgentThreads(TEMPLATE), null, 'codex_config.template.toml must not state the agent cap');
  assert.equal(codexAgentThreads(composeCodexConfig({ head: TEMPLATE })), CODEX_MAX_THREADS);
  const head = '[agents]\nmax_threads = 4\nmax_depth = 2\n[agents.reviewer]\nmax_concurrent_threads_per_session = 9\n';
  assert.equal(codexAgentThreads(head), 4, 'max_threads is Codex\'s alias of max_concurrent_threads_per_session');
  const out = composeCodexConfig({ head });
  assert.equal(codexAgentThreads(out), CODEX_MAX_THREADS);
  assert.doesNotMatch(out, /max_threads = 4/);
  assert.match(out, /max_depth = 2/);
  assert.ok(out.includes('[agents.reviewer]\nmax_concurrent_threads_per_session = 9'), 'a role table is not the cap');
  assert.equal(composeCodexConfig({ head: out }), out);
});
