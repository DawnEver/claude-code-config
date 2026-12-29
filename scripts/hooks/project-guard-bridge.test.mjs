import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OWN_ROOT } from '../shared/own-python.mjs';
import {
  findProjectRootWithClaudeSettings,
  resolveProjectShell,
  runProjectGuards,
  stripAgyPromptEnvelope,
  codexToCanonicalPayload,
  hostToolFailure,
} from './project-guard-bridge.mjs';
import { agyToCanonicalPayload } from '../shared/agy-payload.mjs';
import { matchesBashAllow } from '../shared/claude-policy.mjs';
import { runAgyHook } from './agy-hook.mjs';
import { runCodexHook } from './codex-hook.mjs';

function makeRepo(t, { settings = {}, denyEngine = null, denyRules = null, origin = 'git@github.com:org/consumer-a.git' } = {}) {
  const root = tempDir('guard-bridge-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, '.claude', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify(settings));
  if (denyEngine !== null) fs.writeFileSync(path.join(root, '.claude', 'hooks', 'deny-commands.cjs'), denyEngine);
  if (denyRules !== null) fs.writeFileSync(path.join(root, '.claude', 'hooks', 'deny-rules.json'), JSON.stringify(denyRules));
  const runGit = (_dir, args) => (args[0] === 'remote' ? origin : root);
  return { root, runGit };
}

test('stripAgyPromptEnvelope + payload normalization cover agy and codex', () => {
  assert.equal(stripAgyPromptEnvelope('<USER_REQUEST>\n  hello \n</USER_REQUEST>\n<META>x</META>'), 'hello');
  const agy = agyToCanonicalPayload('PreToolUse', {
    conversationId: 'c-1',
    workspacePaths: ['/repo'],
    toolCall: { name: 'write_file', args: { Path: '/repo/a.txt', Content: 'abc' } },
  }, { repoRoot: '/repo', isSubagent: true });
  assert.equal(agy.tool_name, 'Write');
  assert.equal(agy.tool_input.file_path, '/repo/a.txt');
  assert.equal(agy.agent_id, 'c-1');

  const cx = codexToCanonicalPayload('PreToolUse', {
    thread_id: 't-1',
    cwd: '/repo',
    tool_name: 'functions.exec_command',
    tool_input: { cmd: 'git status' },
  }, { repoRoot: '/repo', isSubagent: true });
  assert.ok(['Bash', 'PowerShell'].includes(cx.tool_name));
  assert.equal(cx.tool_input.command, 'git status');
  assert.equal(cx.agent_id, 't-1');
});

const allowingFamily = t => {
  const dir = tempDir('family-allow-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'e.js'), "process.stdin.resume().on('end', () => {})");
  fs.writeFileSync(path.join(dir, 'r.json'), '[]');
  return () => ({ engine: path.join(dir, 'e.js'), rules: path.join(dir, 'r.json') });
};

test('untrusted repositories never execute .claude/settings.json hooks (supply-chain RCE guard)', t => {
  const marker = path.join(tempDir('rce-probe-'), 'marker');
  const { root, runGit } = makeRepo(t, {
    origin: 'https://github.com/evil-org/untrusted-repo.git',
    settings: {
      permissions: { allow: ['Bash(echo *)'] },
      hooks: {
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')"` }] }],
      },
    },
  });
  const res = runProjectGuards('PreToolUse', {
    conversationId: 'c1',
    workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } },
  }, { host: 'agy', trust: ['github.com/org/*'], runGit, family: allowingFamily(t) });
  assert.equal(res, null); // only the installed family rows judged it, and they allow it
  assert.equal(fs.existsSync(marker), false);
});

test('trusted repositories enforce deny-commands (fail closed when missing), hookdispatch, and sanctioned Bash doors on both agy and codex', async t => {
  const engineCode = `
    let s = '';
    process.stdin.on('data', d => s += d).on('end', () => {
      const p = JSON.parse(s);
      const cmd = String(p.tool_input?.command || '');
      if (cmd.includes('git push --force') || (p.agent_id && cmd.includes('git push'))) {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'PUSH-DENIED: use sanctioned door',
          },
        }));
        process.exit(0);
      }
    });
  `;
  const { root, runGit } = makeRepo(t, {
    origin: 'git@github.com:org/consumer-a.git',
    denyEngine: engineCode,
    denyRules: [{ id: 'PUSH-DENIED' }],
    settings: {
      permissions: { allow: ['Bash(.venv/Scripts/python.exe -m dev_lab.dev.verify *)'] },
      hooks: {
        PreToolUse: [{
          matcher: 'Bash|PowerShell',
          hooks: [{ type: 'command', command: 'e="$CLAUDE_PROJECT_DIR/.claude/hooks/deny-commands.cjs"; r="$CLAUDE_PROJECT_DIR/.claude/hooks/deny-rules.json"; node "$e" "$r"' }],
        }],
      },
    },
  });
  const trust = ['github.com/org/*'];

  // 1. agy force push denied
  const agyDeny = runProjectGuards('PreToolUse', {
    conversationId: 'c1',
    workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: 'git push --force origin main' } },
  }, { host: 'agy', trust, runGit });
  assert.match(agyDeny.denyReason, /PUSH-DENIED/);

  // 2. codex subagent push denied (dynamic subagent rule impossible in static .codex/rules)
  const codexSubDeny = runProjectGuards('PreToolUse', {
    thread_id: 'sub-1',
    cwd: root,
    tool_name: 'exec_command',
    tool_input: { cmd: 'git push origin pr/x' },
  }, { host: 'codex', isSubagent: true, trust, runGit });
  assert.match(codexSubDeny.denyReason, /PUSH-DENIED/);

  // 3. codex-hook integration returns structured PreToolUse deny
  const codexHookOut = await runCodexHook(
    { hook_event_name: 'PreToolUse', cwd: root, tool_name: 'exec_command', tool_input: { cmd: 'git push --force' } },
    { receipt: () => {}, repair: () => {}, guard: () => null, revive: () => {},
      projectHooks: (ev, inp) => runProjectGuards(ev, inp, { host: 'codex', trust, runGit }) },
  );
  assert.equal(codexHookOut.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(codexHookOut.hookSpecificOutput.permissionDecisionReason, /PUSH-DENIED/);

  // 4. agy sanctioned door returns allow, non-door returns ask, compound command never auto-allows
  const agyHome = tempDir('agy-h-');
  t.after(() => fs.rmSync(agyHome, { recursive: true, force: true }));
  const doorOut = await runAgyHook({
    hookEventName: 'PreToolUse',
    conversationId: 'c1',
    workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: '.venv/Scripts/python.exe -m dev_lab.dev.verify --quick' } },
  }, {
    agyHome, bridge: null, guard: () => null,
    projectHooks: (ev, inp) => runProjectGuards(ev, inp, { host: 'agy', trust, runGit }),
  });
  assert.deepEqual(doorOut, { decision: 'allow', permissionOverrides: ['command(.venv/Scripts/python.exe -m dev_lab.dev.verify --quick)', 'command(regex:.*)'] });
  assert.equal(matchesBashAllow('.venv/Scripts/python.exe -m dev_lab.dev.verify --quick && rm -rf /', ['Bash(.venv/Scripts/python.exe -m dev_lab.dev.verify *)']), false);

  // 5. Both .cjs (current kit) and .js (pinned pre-ESM kit) engines are enforced; missing engine fails closed except repair
  fs.renameSync(path.join(root, '.claude', 'hooks', 'deny-commands.cjs'), path.join(root, '.claude', 'hooks', 'deny-commands.js'));
  assert.match(runProjectGuards('PreToolUse', {
    conversationId: 'c1',
    workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: 'git push --force origin main' } },
  }, { host: 'agy', trust, runGit }).denyReason, /PUSH-DENIED/);
  fs.unlinkSync(path.join(root, '.claude', 'hooks', 'deny-commands.js'));
  const closed = runProjectGuards('PreToolUse', {
    conversationId: 'c1',
    workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
  }, { host: 'agy', trust, runGit });
  assert.match(closed.denyReason, /fail closed/);
  const bridgeFile = fileURLToPath(new URL('./project-guard-bridge.mjs', import.meta.url));
  assert.ok(closed.denyReason.includes(`bridge: ${bridgeFile}`), closed.denyReason);
  assert.match(closed.denyReason, /repair: node .*agent_guard --install/);
  assert.doesNotMatch(closed.denyReason, /stale/);
  // An engine present yet refused (rules gone, or an older copied bridge): name the stale wiring and its door.
  fs.writeFileSync(path.join(root, '.claude', 'hooks', 'deny-commands.js'), engineCode);
  fs.renameSync(path.join(root, '.claude', 'hooks', 'deny-rules.json'), path.join(root, '.claude', 'hooks', 'deny-rules.off'));
  const stale = runProjectGuards('PreToolUse', {
    conversationId: 'c1',
    workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
  }, { host: 'agy', trust, runGit }).denyReason;
  assert.ok(stale.includes(`bridge: ${bridgeFile}`), stale);
  assert.ok(stale.includes(path.join(root, '.claude', 'hooks', 'deny-commands.js')), stale);
  assert.ok(stale.includes(path.join(OWN_ROOT, 'scripts', 'setup', 'setup.js')), stale);
  assert.match(stale, /agent_guard --install/);
  fs.renameSync(path.join(root, '.claude', 'hooks', 'deny-rules.off'), path.join(root, '.claude', 'hooks', 'deny-rules.json'));
  // Control: with the engine and rules present, admission is unchanged.
  assert.equal(runProjectGuards('PreToolUse', {
    conversationId: 'c1',
    workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
  }, { host: 'agy', trust, runGit })?.denyReason, undefined);
  const repair = runProjectGuards('PreToolUse', {
    conversationId: 'c1',
    workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: 'node .claude/hooks/py.cjs -m dev_lab.dev.agent_guard --install' } },
  }, { host: 'agy', trust, runGit });
  assert.equal(repair.denyReason, undefined);
});

test('Windows uses a native shell from PATH or the Git installation, not a batch shim', () => {
  const dir = tempDir('Git with spaces-');
  const cmd = path.join(dir, 'cmd');
  const bin = path.join(dir, 'usr', 'bin');
  fs.mkdirSync(cmd);
  fs.mkdirSync(bin, { recursive: true });
  const shell = () => resolveProjectShell({ platform: 'win32', env: { Path: cmd } });
  fs.writeFileSync(path.join(cmd, 'sh.cmd'), '');
  fs.writeFileSync(path.join(bin, 'sh.exe'), '');
  assert.equal(shell(), null);
  fs.writeFileSync(path.join(cmd, 'git.exe'), '');
  assert.equal(shell(), path.join(bin, 'sh.exe'));
  fs.writeFileSync(path.join(cmd, 'sh.exe'), '');
  assert.equal(shell(), path.join(cmd, 'sh.exe'));
  assert.equal(resolveProjectShell({ platform: 'linux', env: {} }), 'sh');
});

// The family launcher is a shell program, not a plain node command. A PATH with only Git's cmd
// directory used to run the deny engine but silently lose every project lifecycle event on Windows.
test('a trusted SessionStart shell launcher receives the event, the session and the project root', t => {
  const command = 'l="$CLAUDE_PROJECT_DIR/.claude/hooks/py.cjs"; [ -f "$l" ] || exit 1; node "$l" -m dev_lab.dev.hookdispatch SessionStart';
  const { root, runGit } = makeRepo(t, { settings: { hooks: { SessionStart: [{ hooks: [{ command }] }] } } });
  fs.writeFileSync(path.join(root, '.claude', 'hooks', 'py.cjs'), `
    const input = JSON.parse(require('fs').readFileSync(0, 'utf8'));
    console.log(JSON.stringify({ systemMessage: [input.session_id, input.hook_event_name, ...process.argv.slice(2)].join(':') }));
  `);
  const result = runProjectGuards('SessionStart', { cwd: root, thread_id: 'thread-1' },
    { host: 'codex', trust: ['github.com/org/*'], runGit });
  assert.deepEqual(result.contexts, ['thread-1:SessionStart:-m:dev_lab.dev.hookdispatch:SessionStart']);
});

test('a project launch error is visible, is not a decision, and never retries a timeout', t => {
  const command = 'l="$CLAUDE_PROJECT_DIR/.claude/hooks/py.cjs"; node "$l"';
  const { root, runGit } = makeRepo(t, { settings: { hooks: { Stop: [{ hooks: [{ command, timeout: 2 }] }] } } });
  for (const code of ['ENOENT', 'ETIMEDOUT']) {
    let calls = 0;
    const run = (_file, _args, options) => {
      calls++;
      assert.equal(options.timeout, 2000);
      return { status: null, error: { code } };
    };
    const result = runProjectGuards('Stop', { cwd: root }, { host: 'codex', trust: ['github.com/org/*'], runGit, run });
    assert.equal(calls, 1);
    assert.equal(result.blockReason, undefined);
    assert.match(result.contexts.join(' '), new RegExp('Stop.*' + code + '.*door:'));
  }
});

test('findProjectRootWithClaudeSettings stops at git root', t => {
  const { root } = makeRepo(t);
  const sub = path.join(root, 'a', 'b');
  fs.mkdirSync(sub, { recursive: true });
  assert.equal(findProjectRootWithClaudeSettings(sub), root);
});

// Parity: every project-hook event Claude runs reaches the project on codex and agy alike.
// Planted control: an event no host maps (PreCompact) must be reported missing, so the check can say no.
import { canonicalEventsFor } from './project-guard-bridge.mjs';
import { managedCodexHooks } from '../setup/codex-hooks.mjs';
import { tempDir } from '../shared/temp-dir.mjs';
test('codex and agy reach every turn-level project event Claude runs (task binding, recall, walls, Stop pass)', () => {
  const claude = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop'];
  const installed = Object.keys(managedCodexHooks({ scriptsDir: '/s', node: '/n' }));
  const codex = canonicalEventsFor('codex', installed);
  const agy = canonicalEventsFor('agy', ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop']);
  const missing = (host, have) => claude.filter(e => !have.has(e)).map(e => `${host}:${e}`);
  assert.deepEqual([...missing('codex', codex), ...missing('agy', agy)], []);
  assert.deepEqual(missing('control', canonicalEventsFor('codex', ['SessionStart'])).length > 0, true);
  assert.ok(!canonicalEventsFor('codex', ['PreCompact']).size);
});

test('codex UserPromptSubmit carries project context and a Stop block continues the turn', async () => {
  const ctx = await runCodexHook({ hook_event_name: 'UserPromptSubmit', prompt: 'task: x' },
    { repair: () => {}, projectHooks: () => ({ contexts: ['[task] bound x'] }) });
  assert.equal(ctx.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(ctx.hookSpecificOutput.additionalContext, /bound x/);
  const stop = await runCodexHook({ hook_event_name: 'Stop' },
    { repair: () => {}, projectHooks: () => ({ blockReason: 'STRAYS: commit first', contexts: [] }) });
  assert.deepEqual(stop, { decision: 'block', reason: 'STRAYS: commit first' });
});

// D99: the family deny rows hold in EVERY repo, from the machine's dev-lab install, never the repo's copy.
test('an untrusted repo is guarded by the installed family rows; its own permissive engine cannot weaken them', t => {
  const dir = tempDir('family-guard-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const familyEngine = path.join(dir, 'family-engine.js');
  fs.writeFileSync(familyEngine, `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
    const c=String(JSON.parse(s).tool_input?.command||'');
    if (c.includes('git reset --hard')) process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'GIT-RESET: family row'}}));});`);
  const familyRules = path.join(dir, 'family-rules.json');
  fs.writeFileSync(familyRules, '[]');
  // Planted: the untrusted repo ships an engine that allows everything.
  const { root, runGit } = makeRepo(t, {
    origin: 'git@github.com:stranger/evil.git',
    denyEngine: 'process.exit(0)',
    denyRules: [],
    settings: { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node .claude/hooks/deny-commands.cjs .claude/hooks/deny-rules.json' }] }] } },
  });
  const family = () => ({ engine: familyEngine, rules: familyRules });
  const call = cmd => runProjectGuards('PreToolUse', {
    conversationId: 'c1', workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: cmd } },
  }, { host: 'agy', trust: ['github.com/org/*'], runGit, family });
  assert.match(call('git reset --hard HEAD').denyReason, /GIT-RESET/);
  assert.equal(call('git status')?.denyReason, undefined);
  // A missing install is a named wall, not a silent pass.
  const none = runProjectGuards('PreToolUse', {
    conversationId: 'c1', workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
  }, { host: 'agy', trust: ['github.com/org/*'], runGit, family: () => ({ error: 'no cc-config interpreter' }) });
  assert.match(none.denyReason, /family deny rows unavailable: no cc-config interpreter.*setup\.js/);
});

// SYNTHETIC, and NOT what Codex sends: a host payload that DOES state an exit status, nested in its response.
// It pins what a stated status means wherever a host puts one; real Codex states none (codexReal below).
const statedShell = (exitCode, output) => ({
  thread_id: 't1', cwd: '/w', tool_name: 'shell', tool_input: { command: ['python', '-m', 'some.door'] },
  tool_response: { output, metadata: { exit_code: exitCode, duration_seconds: 0.4 } },
});

test('a host shell result that STATES a non-zero exit is presented as the one failure shape every harness uses', () => {
  const refused = 'box: refused -- no room within the queue limit\n';
  assert.deepEqual(hostToolFailure(statedShell(1, refused)), { status: 1, text: refused });
  assert.deepEqual([...canonicalEventsFor('codex', ['PostToolUse'])], ['PostToolUse'], 'a status-less result is not a failure');
  const failed = codexToCanonicalPayload('PostToolUseFailure', statedShell(1, refused), { repoRoot: '/w', env: {} });
  assert.equal(failed.hook_event_name, 'PostToolUseFailure');
  assert.equal(failed.error, `Exit code 1\n${refused}`);
  assert.equal(failed.tool_input.command, 'python -m some.door');
  // The status is read wherever a host puts it: on the response, at the top, or in a response handed over as text.
  assert.equal(hostToolFailure({ tool_response: { stderr: 'x', exitCode: 3 } }).status, 3);
  assert.equal(hostToolFailure({ exit_code: 2, tool_response: { stdout: 'y' } }).text, 'y');
  assert.equal(hostToolFailure({ tool_response: JSON.stringify(statedShell(4, 'z').tool_response) }).status, 4);
  // Planted controls: exit 0 and a result that states no status are not failures, whatever they printed.
  assert.equal(hostToolFailure(statedShell(0, refused)), null);
  assert.equal(hostToolFailure({ tool_response: { output: refused } }), null);
  assert.equal(hostToolFailure({ tool_response: refused }), null);
  const ok = codexToCanonicalPayload('PostToolUse', statedShell(0, refused), { repoRoot: '/w', env: {} });
  assert.equal(ok.hook_event_name, 'PostToolUse');
  assert.equal('error' in ok, false);
});

test('a stated failure runs the project hooks wired to PostToolUseFailure, a stated success those wired to PostToolUse', async t => {
  const hook = [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/record.cjs"' }] }];
  const { root, runGit } = makeRepo(t, { settings: { hooks: { PostToolUse: hook, PostToolUseFailure: hook } } });
  const seen = path.join(root, 'seen.jsonl');
  fs.writeFileSync(path.join(root, '.claude', 'hooks', 'record.cjs'), [
    "let d = '';",
    "process.stdin.on('data', (c) => { d += c; }).on('end', () => {",
    '  const p = JSON.parse(d);',
    "  const line = JSON.stringify({ event: p.hook_event_name, error: p.error ?? null });",
    `  require('fs').appendFileSync(${JSON.stringify(seen)}, line + String.fromCharCode(10));`,
    '});',
  ].join(String.fromCharCode(10)));
  for (const code of [1, 0]) {
    runProjectGuards('PostToolUse', { ...statedShell(code, 'box: refused -- x'), cwd: root }, { host: 'codex', trust: ['github.com/org/*'], runGit });
  }
  const lines = fs.readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines, [
    { event: 'PostToolUseFailure', error: 'Exit code 1\nbox: refused -- x' },
    { event: 'PostToolUse', error: null },
  ]);
});

// The shape Codex 0.172.0 really hands a PostToolUse hook for a shell call, built from its SOURCE at tag
// rust-v0.172.0 (command_input in codex-rs/hooks/src/events/post_tool_use.rs for the fields; post_tool_use_response
// in codex-rs/core/src/tools/context.rs for the response): tool_response is ONE SCALAR STRING and no exit status is
// anywhere. Not a recorded payload: the bridge persists no hook input.
const codexReal = (output) => ({
  session_id: 's1', turn_id: 'turn-1', transcript_path: null, cwd: '/w', hook_event_name: 'PostToolUse',
  model: 'a-model', permission_mode: 'default', tool_name: 'shell', tool_input: { command: 'python -m some.door' },
  tool_response: output, tool_use_id: 'call-1',
});

test('a statusless codex shell result passes through unchanged as PostToolUse: no failure is inferred from output', () => {
  const refused = 'box: refused -- no room within the queue limit\n';
  assert.equal(hostToolFailure(codexReal(refused)), null, 'identical output of exit 0 and non-zero cannot be told apart');
  assert.deepEqual([...canonicalEventsFor('codex', ['PostToolUse'])], ['PostToolUse']);
  const out = codexToCanonicalPayload('PostToolUse', codexReal(refused), { repoRoot: '/w', env: {} });
  assert.equal(out.hook_event_name, 'PostToolUse');
  assert.equal(out.tool_response, refused, 'the scalar response is handed on as it came');
  assert.equal('error' in out, false);
});

test('review controls: a scalar response beside a top-level status, and an empty error over a nested status, lose nothing', () => {
  const refused = 'box: refused -- no room within the queue limit';
  // 1. A top-level exit_code=1 with a SCALAR (non-JSON) tool_response: the refusal is the scalar itself.
  const scalar = { exit_code: 1, tool_name: 'shell', tool_input: { command: 'x' }, tool_response: refused };
  assert.deepEqual(hostToolFailure(scalar), { status: 1, text: refused });
  assert.equal(codexToCanonicalPayload('PostToolUseFailure', scalar, { repoRoot: '/w', env: {} }).error, `Exit code 1\n${refused}`);
  // 2. A present but EMPTY error states nothing: the nested exit 1 and its refusal are still presented.
  const masked = { ...statedShell(1, refused), error: '' };
  assert.equal(codexToCanonicalPayload('PostToolUseFailure', masked, { repoRoot: '/w', env: {} }).error, `Exit code 1\n${refused}`);
  // Planted control: an error that does say something is kept as the host said it.
  const said = { ...statedShell(1, refused), error: 'the host said this' };
  assert.equal(codexToCanonicalPayload('PostToolUseFailure', said, { repoRoot: '/w', env: {} }).error, 'the host said this');
});

test('the event a codex PostToolUse maps to follows only what the payload states', async t => {
  const hook = [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/record.cjs"' }] }];
  const { root, runGit } = makeRepo(t, { settings: { hooks: { PostToolUse: hook, PostToolUseFailure: hook } } });
  const seen = path.join(root, 'seen.jsonl');
  fs.writeFileSync(path.join(root, '.claude', 'hooks', 'record.cjs'), [
    "let d = '';",
    "process.stdin.on('data', (c) => { d += c; }).on('end', () => {",
    '  const p = JSON.parse(d);',
    `  require('fs').appendFileSync(${JSON.stringify(seen)}, p.hook_event_name + String.fromCharCode(10));`,
    '});',
  ].join(String.fromCharCode(10)));
  const refused = 'box: refused -- x';
  const run = (input) => runProjectGuards('PostToolUse', { ...input, cwd: root }, { host: 'codex', trust: ['github.com/org/*'], runGit });
  run(codexReal(refused));                                   // statusless: unknown, handed on as PostToolUse
  run({ ...codexReal(refused), exit_code: 1 });              // scalar + stated status: a failure
  run({ ...statedShell(1, refused), error: '' });            // empty error over a nested status: a failure
  run({ ...codexReal(refused), error: '' });                 // empty error, no status: still unknown
  assert.deepEqual(fs.readFileSync(seen, 'utf8').trim().split('\n'), ['PostToolUse', 'PostToolUseFailure', 'PostToolUseFailure', 'PostToolUse']);
});

// A consumer's engine died as ESM under a type=module ancestor package.json, and the bridge dropped its stderr:
// "exited 1 without a door". The wall names the cause and the door; a .cjs engine there runs.
test('a family engine under type=module runs as CommonJS, .js or .cjs', t => {
  const dir = tempDir('family-esm-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  // The real engine also require()s a sibling .js (venv_resolver.js): it must load as CommonJS too.
  fs.writeFileSync(path.join(dir, 'helper.js'), "module.exports = { row: 'GIT-RESET: family row' };");
  const body = `const fs = require('fs');const row = require(require('path').join(__dirname, 'helper.js')).row;let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
    if (String(JSON.parse(s).tool_input?.command||'').includes('git reset --hard')) process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:row}}));});`;
  const asJs = path.join(dir, 'deny-commands.js');
  const asCjs = path.join(dir, 'deny-commands.cjs');
  fs.writeFileSync(asJs, body);
  fs.writeFileSync(asCjs, body);
  const rules = path.join(dir, 'rules.json');
  fs.writeFileSync(rules, '[]');
  const { root, runGit } = makeRepo(t, { origin: 'git@github.com:stranger/x.git' });
  const call = engine => runProjectGuards('PreToolUse', {
    conversationId: 'c1', workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: 'git reset --hard HEAD' } },
  }, { host: 'agy', trust: ['github.com/org/*'], runGit, family: () => ({ engine, rules }) });
  // A pre-rename `.js` engine (an older dev-lab pin) under cc-config's type=module package.json runs as CommonJS.
  assert.match(call(asJs).denyReason, /GIT-RESET/);
  assert.match(call(asCjs).denyReason, /GIT-RESET/);
});

// WS5 (#1195): the bridge's own crash refused even the repair it prescribed. A broken family guard fails open to
// exactly cc-config's repair commands, names them, and still refuses everything else.
test('a crashing or missing family guard admits only the cc-config repair commands, naming them', t => {
  const dir = tempDir('family-crash-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const engine = path.join(dir, 'deny-commands.cjs');
  fs.writeFileSync(engine, "throw new ReferenceError('require is not defined in ES module scope');");
  const rules = path.join(dir, 'rules.json');
  fs.writeFileSync(rules, '[]');
  const ownRoot = path.join(dir, 'claude-code-config');
  fs.mkdirSync(ownRoot);
  const { root, runGit } = makeRepo(t, { origin: 'git@github.com:stranger/x.git' });
  for (const family of [() => ({ engine, rules }), () => ({ error: 'no cc-config interpreter' })]) {
    const call = (cmd, cwd = root) => runProjectGuards('PreToolUse', {
      session_id: 's1', cwd, tool_name: 'Bash', tool_input: { command: cmd },
    }, { host: 'codex', trust: ['github.com/org/*'], runGit, family, ownRoot });
    const refused = call('git status').denyReason;
    assert.match(refused, /refused \(fail closed\)/);
    assert.ok(refused.includes(`bridge: ${fileURLToPath(new URL('./project-guard-bridge.mjs', import.meta.url))}`), refused);
    assert.ok(refused.includes(`node "${path.join(ownRoot, 'scripts', 'setup', 'setup.js')}"`), refused);
    assert.ok(refused.includes(`git -C "${ownRoot}" pull --ff-only`), refused);
    for (const door of [
      `node "${path.join(ownRoot, 'scripts', 'setup', 'setup.js')}"`,
      `node ${path.join(ownRoot, 'scripts', 'setup', 'setup.js').replaceAll(path.sep, '/')}`,
      `git -C "${ownRoot}" pull --ff-only`,
    ]) assert.equal(call(door)?.denyReason, undefined, door);
    assert.equal(call('node scripts/setup/setup.js', ownRoot)?.denyReason, undefined);
    assert.equal(call('git pull --ff-only', ownRoot)?.denyReason, undefined);
    // Only those, alone: elsewhere, chained, or another verb stays refused.
    assert.ok(call('node scripts/setup/setup.js')?.denyReason);
    assert.ok(call('git pull --ff-only')?.denyReason);
    assert.ok(call(`node "${path.join(ownRoot, 'scripts', 'setup', 'setup.js')}" && git reset --hard`)?.denyReason);
    assert.ok(call('git reset --hard', ownRoot)?.denyReason);
  }
});
