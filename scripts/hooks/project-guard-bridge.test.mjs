import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findProjectRootWithClaudeSettings,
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
  if (denyEngine !== null) fs.writeFileSync(path.join(root, '.claude', 'hooks', 'deny-commands.js'), denyEngine);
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
          hooks: [{ type: 'command', command: 'e="$CLAUDE_PROJECT_DIR/.claude/hooks/deny-commands.js"; r="$CLAUDE_PROJECT_DIR/.claude/hooks/deny-rules.json"; node "$e" "$r"' }],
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
  assert.deepEqual(doorOut, { decision: 'allow' });
  assert.equal(matchesBashAllow('.venv/Scripts/python.exe -m dev_lab.dev.verify --quick && rm -rf /', ['Bash(.venv/Scripts/python.exe -m dev_lab.dev.verify *)']), false);

  // 5. Missing engine fails closed except for exact repair command
  fs.unlinkSync(path.join(root, '.claude', 'hooks', 'deny-commands.js'));
  const closed = runProjectGuards('PreToolUse', {
    conversationId: 'c1',
    workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
  }, { host: 'agy', trust, runGit });
  assert.match(closed.denyReason, /fail closed/);
  const repair = runProjectGuards('PreToolUse', {
    conversationId: 'c1',
    workspacePaths: [root],
    toolCall: { name: 'run_command', args: { CommandLine: 'node .claude/hooks/py.js -m dev_lab.dev.agent_guard --install' } },
  }, { host: 'agy', trust, runGit });
  assert.equal(repair.denyReason, undefined);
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
    settings: { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node .claude/hooks/deny-commands.js .claude/hooks/deny-rules.json' }] }] } },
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

// CONSTRUCTED from the adapter's code: the bridge persists no hook input, so no recorded Codex PostToolUse exists.
// Codex reports a shell call under one PostToolUse whatever it exited with; the status is nested in the response.
const codexShell = (exitCode, output) => ({
  thread_id: 't1', cwd: '/w', tool_name: 'shell', tool_input: { command: ['python', '-m', 'some.door'] },
  tool_response: { output, metadata: { exit_code: exitCode, duration_seconds: 0.4 } },
});

test('a codex shell call that exited non-zero is presented as the one failure shape every harness uses', () => {
  const refused = 'box: refused -- no room within the queue limit\n';
  assert.deepEqual(hostToolFailure(codexShell(1, refused)), { status: 1, text: refused });
  assert.deepEqual([...canonicalEventsFor('codex', ['PostToolUse'])], ['PostToolUse'], 'a status-less result is not a failure');
  const failed = codexToCanonicalPayload('PostToolUseFailure', codexShell(1, refused), { repoRoot: '/w', env: {} });
  assert.equal(failed.hook_event_name, 'PostToolUseFailure');
  assert.equal(failed.error, `Exit code 1\n${refused}`);
  assert.equal(failed.tool_input.command, 'python -m some.door');
  // The status is read wherever a host puts it: on the response, at the top, or in a response handed over as text.
  assert.equal(hostToolFailure({ tool_response: { stderr: 'x', exitCode: 3 } }).status, 3);
  assert.equal(hostToolFailure({ exit_code: 2, tool_response: { stdout: 'y' } }).text, 'y');
  assert.equal(hostToolFailure({ tool_response: JSON.stringify(codexShell(4, 'z').tool_response) }).status, 4);
  // Planted controls: exit 0 and a result that states no status are not failures, whatever they printed.
  assert.equal(hostToolFailure(codexShell(0, refused)), null);
  assert.equal(hostToolFailure({ tool_response: { output: refused } }), null);
  assert.equal(hostToolFailure({ tool_response: refused }), null);
  const ok = codexToCanonicalPayload('PostToolUse', codexShell(0, refused), { repoRoot: '/w', env: {} });
  assert.equal(ok.hook_event_name, 'PostToolUse');
  assert.equal('error' in ok, false);
});

test('a codex failure runs the project hooks wired to PostToolUseFailure, a success those wired to PostToolUse', async t => {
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
    runProjectGuards('PostToolUse', { ...codexShell(code, 'box: refused -- x'), cwd: root }, { host: 'codex', trust: ['github.com/org/*'], runGit });
  }
  const lines = fs.readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines, [
    { event: 'PostToolUseFailure', error: 'Exit code 1\nbox: refused -- x' },
    { event: 'PostToolUse', error: null },
  ]);
});
