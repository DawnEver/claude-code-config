import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  writeFileAtomic,
  localSectionsForThisHost,
  composeCodexConfigFile,
  withCodexNotify,
  checkCodexConfigFile,
} from './codex-config-file.mjs';
import { tempDir } from '../shared/temp-dir.mjs';

test('native notify is projected into the local preamble, never overrides user configuration', () => {
  const out = withCodexNotify('model = "x"\n[tui]\ntheme = "x"\n', '/scripts/codex-hook.mjs');
  assert.match(out, /^notify = \[/);
  assert.match(out, /"--notify"/);
  const user = 'notify = ["my-notifier"]\n[tui]\ntheme = "x"\n';
  assert.equal(withCodexNotify(user), user);
});

const tmp = (p) => tempDir(`codex-cfg-${p}-`);

test('per-home instruction path is projected locally without modifying the shared head', () => {
  const payload = 'model_instructions_file = "~/.codex/system-prompt/codex-base.md"\n';
  const f = fixture({ payload });
  composeCodexConfigFile({ ...f, readCache, hostInputs: NONE, shellEnv: {} });
  const actual = fs.readFileSync(path.join(f.codexDir, 'config.toml'), 'utf8');
  assert.ok(actual.includes(JSON.stringify(path.join(f.codexDir, 'system-prompt', 'codex-base.md'))));
  assert.equal(fs.readFileSync(path.join(f.syncDir, 'codex_config.toml'), 'utf8'), payload);
});

test('obsolete root WSL flag is removed only from local projection, not the shared payload', () => {
  const payload = 'windows_wsl_setup_acknowledged = false\nmodel = "x"\n[tui]\nwindows_wsl_setup_acknowledged = true\n';
  const existingCodexConfig = '[hooks.state.test]\nenabled = true\n[notice]\nwindows_wsl_setup_acknowledged = false\n';
  const f = fixture({ payload, existingCodexConfig });
  composeCodexConfigFile({ ...f, readCache, hostInputs: NONE, shellEnv: {} });
  const actual = fs.readFileSync(path.join(f.codexDir, 'config.toml'), 'utf8');
  assert.equal(fs.readFileSync(path.join(f.syncDir, 'codex_config.toml'), 'utf8'), payload);
  assert.ok(!actual.includes('windows_wsl_setup_acknowledged = false\nmodel'));
  assert.ok(actual.includes('[tui]\nwindows_wsl_setup_acknowledged = true'));
  assert.ok(actual.includes('[hooks.state.test]\nenabled = true'));
  assert.ok(actual.includes('[notice]\nwindows_wsl_setup_acknowledged = false'));
});

const ENV_SETTINGS = JSON.stringify({
  providers: {
    deepseek: { codexApiKeyEnv: 'DEEPSEEK_API_KEY' },
  },
});
// ai-lab's catalogue row, as the provider cache carries it.
const NONE = { machine: null, model: null, providers: null, remoteControl: null, why: null };
const readCache = () => ({ cache: { providers: { deepseek: { endpoints: { openai: 'https://api.deepseek.com/v1' }, models: {} } } } });

function fixture({ payload, existingCodexConfig, codexIsSymlink = false } = {}) {
  const syncDir = tmp('sync');
  const codexDir = tmp('codex');
  fs.writeFileSync(path.join(syncDir, 'codex_config.toml'), payload ?? 'model = "x"\n');
  const envSettingsPath = path.join(syncDir, 'claude_env_settings.json');
  fs.writeFileSync(envSettingsPath, ENV_SETTINGS);

  if (existingCodexConfig !== undefined) {
    const target = path.join(codexDir, 'config.toml');
    if (codexIsSymlink) {
      const shared = path.join(syncDir, 'old-shared.toml');
      fs.writeFileSync(shared, existingCodexConfig);
      fs.symlinkSync(shared, target);
    } else {
      fs.writeFileSync(target, existingCodexConfig);
    }
  }
  return { syncDir, codexDir, envSettingsPath };
}

test('writeFileAtomic leaves no temp file behind and replaces the target', () => {
  const dir = tmp('atomic');
  const target = path.join(dir, 'f.toml');
  fs.writeFileSync(target, 'old');
  writeFileAtomic(target, 'new');
  assert.equal(fs.readFileSync(target, 'utf8'), 'new');
  assert.deepEqual(fs.readdirSync(dir), ['f.toml']);
});

test('localSectionsForThisHost keeps project entries that exist here, drops the rest', () => {
  const real = tmp('real');
  const src = `[projects.'${real}']\ntrust_level = "trusted"\n\n`
    + `[projects.'/definitely/not/here/xyz']\ntrust_level = "trusted"\n\n`
    + `[notice]\nseen = true\n`;

  const r = localSectionsForThisHost(src);
  assert.equal(r.kept, 2, 'the existing project + [notice]');
  assert.equal(r.dropped, 1);
  assert.match(r.text, /notice/);
  assert.doesNotMatch(r.text, /definitely/);
});

test('composeCodexConfigFile strips machine state from the payload and backs it up first', () => {
  const payload = `model = "x"\n\n[tui]\na = 1\n\n[projects.'/tmp/whatever']\ntrust_level = "trusted"\n`;
  const { syncDir, codexDir, envSettingsPath } = fixture({ payload });

  const r = composeCodexConfigFile({ syncDir, envSettingsPath, codexDir, readCache, hostInputs: NONE });
  assert.equal(r.status, 'written');
  assert.equal(r.strippedFromPayload, 1);

  const payloadNow = fs.readFileSync(path.join(syncDir, 'codex_config.toml'), 'utf8');
  assert.doesNotMatch(payloadNow, /projects/);
  assert.match(payloadNow, /\[tui\]/);

  // Discarding content from a cloud-synced file must leave a recoverable copy.
  const bak = path.join(syncDir, 'codex_config.toml.pre-split-bak');
  assert.ok(fs.existsSync(bak));
  assert.match(fs.readFileSync(bak, 'utf8'), /projects/);
});

test('a symlinked pre-split config keeps THIS host\'s trust entries, not the whole fleet\'s', () => {
  // The first-upgrade case: ~/.codex/config.toml is still a symlink into the shared tree,
  // whose [projects.*] list spans every machine. Previously all of it was discarded.
  const here = tmp('here');
  const fleet = `[projects.'${here}']\ntrust_level = "trusted"\n\n`
    + `[projects.'c:\\users\\someone\\proj']\ntrust_level = "trusted"\n`;
  const { syncDir, codexDir, envSettingsPath } = fixture({
    existingCodexConfig: fleet,
    codexIsSymlink: true,
  });

  const r = composeCodexConfigFile({ syncDir, envSettingsPath, codexDir, readCache, hostInputs: NONE });
  assert.equal(r.droppedDeadPaths, 1);

  const target = path.join(codexDir, 'config.toml');
  assert.ok(!fs.lstatSync(target).isSymbolicLink(), 'must become a real file');
  const out = fs.readFileSync(target, 'utf8');
  assert.ok(out.includes(here), 'this host\'s trusted path survives');
  assert.doesNotMatch(out, /someone/);
});

test('composeCodexConfigFile is idempotent and reports no change on a second run', () => {
  const { syncDir, codexDir, envSettingsPath } = fixture({ payload: 'model = "x"\n\n[tui]\na = 1\n' });

  const first = composeCodexConfigFile({ syncDir, envSettingsPath, codexDir, readCache, hostInputs: NONE });
  assert.equal(first.changed, true);
  const afterFirst = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');

  const second = composeCodexConfigFile({ syncDir, envSettingsPath, codexDir, readCache, hostInputs: NONE });
  assert.equal(second.changed, false, 'a no-op run must not rewrite a file Codex may be reading');
  assert.equal(fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8'), afterFirst);
});

test('the generated provider block lands between the markers', () => {
  const { syncDir, codexDir, envSettingsPath } = fixture();
  const r = composeCodexConfigFile({ syncDir, envSettingsPath, codexDir, readCache, hostInputs: NONE });
  assert.equal(r.providers, 1);
  const out = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
  assert.match(out, /setup-managed[\s\S]*\[model_providers\.deepseek\][\s\S]*setup-managed/);
});

test('an unparsable payload is REFUSED, not rewritten', () => {
  // A multi-line string containing a header-looking line: splitting it would emit
  // unterminated TOML over the cloud payload.
  const payload = 'notes = """\n[projects.evil]\n';   // deliberately unbalanced
  const { syncDir, codexDir, envSettingsPath } = fixture({ payload });

  const r = composeCodexConfigFile({ syncDir, envSettingsPath, codexDir, readCache, hostInputs: NONE });
  assert.equal(r.status, 'unsafe');
  assert.equal(fs.readFileSync(path.join(syncDir, 'codex_config.toml'), 'utf8'), payload,
    'the payload must be left byte-identical');
});

test('a missing payload yields no-head rather than throwing', () => {
  const syncDir = tmp('empty');
  const codexDir = tmp('codex');
  const r = composeCodexConfigFile({
    syncDir,
    envSettingsPath: path.join(syncDir, 'claude_env_settings.json'),
    codexDir,
    readCache, hostInputs: NONE,
  });
  assert.equal(r.status, 'no-head');
});

test('composeCodexConfigFile writes shellEnv into the host file, never into the payload', () => {
  const { syncDir, codexDir, envSettingsPath } = fixture({ payload: 'model = "x"\n' });
  composeCodexConfigFile({ syncDir, envSettingsPath, codexDir, readCache, hostInputs: NONE,
    shellEnv: { HARNESS_MACHINE: 'WS9', HARNESS_AGENT: 'codex' } });
  const host = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
  assert.match(host, /\[shell_environment_policy\.set\]\nHARNESS_MACHINE = "WS9"\nHARNESS_AGENT = "codex"/);
  assert.equal(fs.readFileSync(path.join(syncDir, 'codex_config.toml'), 'utf8'), 'model = "x"\n');
});

// ── managed render (user ruling 2026-12-02): rendered every run, per-host inputs from hosts-config ──

const TEMPLATE = '[tui]\ntheme = "github"\n\n[features]\nremote_control = false\ngoals = true\nmemories = false\n';
function managedFixture(payload = 'approval_policy = "on-request"\n\n[features]\nremote_control = true\nhand_added = true\ngoals = true\n') {
  const f = fixture({ payload });
  const templatePath = path.join(f.syncDir, 'codex_config.template.toml');
  fs.writeFileSync(templatePath, TEMPLATE);
  return { ...f, templatePath, readCache };
}
const WS = { machine: 'WS9', model: 'gpt-host-model', providers: [], remoteControl: false, why: null };

test('render replaces the payload [features] with template + policy, whatever the payload says', () => {
  const f = managedFixture();
  composeCodexConfigFile({ ...f, hostInputs: WS });
  const live = fs.readFileSync(path.join(f.codexDir, 'config.toml'), 'utf8');
  assert.match(live, /\[features\]\nremote_control = false\ngoals = true\nmemories = false\nhooks = true\n/);
  assert.doesNotMatch(live, /hand_added|remote_control = true/);
});

test('render is idempotent: a second run changes nothing and the check agrees', () => {
  const f = managedFixture();
  const first = composeCodexConfigFile({ ...f, hostInputs: WS });
  const text = fs.readFileSync(path.join(f.codexDir, 'config.toml'), 'utf8');
  const second = composeCodexConfigFile({ ...f, hostInputs: WS });
  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.equal(fs.readFileSync(path.join(f.codexDir, 'config.toml'), 'utf8'), text);
  assert.equal(checkCodexConfigFile({ ...f, hostInputs: WS }).status, 'agrees');
});

test('per-host model, machine and provider selection come from the host inputs', () => {
  const f = managedFixture();
  composeCodexConfigFile({ ...f, hostInputs: { ...WS, providers: ['deepseek'] } });
  const live = fs.readFileSync(path.join(f.codexDir, 'config.toml'), 'utf8');
  assert.match(live, /^model = "gpt-host-model"$/m);
  assert.match(live, /HARNESS_MACHINE = "WS9"/);
  assert.match(live, /\[model_providers\.deepseek\]/);
  composeCodexConfigFile({ ...f, hostInputs: { ...WS, providers: [] } });
  assert.doesNotMatch(fs.readFileSync(path.join(f.codexDir, 'config.toml'), 'utf8'), /\[model_providers\./);
});

test('a host declaring remote_control = true is refused and still rendered false', () => {
  const f = managedFixture();
  const r = composeCodexConfigFile({ ...f, hostInputs: { ...WS, remoteControl: true } });
  assert.match(r.refusals.join('\n'), /REMOTE-CONTROL-OFF/);
  assert.match(fs.readFileSync(path.join(f.codexDir, 'config.toml'), 'utf8'), /remote_control = false/);
});

test('drift check fails on a hand edit of a managed line and names it; machine-local sections are not drift', () => {
  const f = managedFixture();
  composeCodexConfigFile({ ...f, hostInputs: WS });
  const target = path.join(f.codexDir, 'config.toml');
  const rendered = fs.readFileSync(target, 'utf8');
  fs.writeFileSync(target, rendered.replace('remote_control = false', 'remote_control = true'));
  const drift = checkCodexConfigFile({ ...f, hostInputs: WS });
  assert.equal(drift.status, 'drift');
  assert.deepEqual(drift.diff, ['- remote_control = true', '+ remote_control = false']);
  assert.equal(fs.readFileSync(target, 'utf8').includes('remote_control = true'), true, 'the check writes nothing');
  fs.writeFileSync(target, `${rendered.trimEnd()}\n\n[projects.${JSON.stringify(f.syncDir)}]\ntrust_level = "trusted"\n`);
  assert.equal(checkCodexConfigFile({ ...f, hostInputs: WS }).status, 'agrees');
});
