import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from '../shared/child-process.mjs';
import { tempDir } from '../shared/temp-dir.mjs';
import { snapshotPayload, statusText } from './agy-statusline.mjs';

const SCRIPT = fileURLToPath(new URL('./agy-statusline.mjs', import.meta.url));

test('snapshotPayload strips subagents and records subagent_count without mutating input', () => {
  const input = { model: { display_name: 'Gemini' }, email: 'u@example.com', subagents: [{ id: 'a' }, { id: 'b' }] };
  const snap = snapshotPayload(input);
  assert.deepEqual(snap, { model: { display_name: 'Gemini' }, email: 'u@example.com', subagent_count: 2 });
  assert.equal(input.subagents.length, 2, 'input stays intact');
  assert.deepEqual(snapshotPayload({ model: 'x' }), { model: 'x' });
  assert.equal(snapshotPayload(null), null);
});

test('statusText formats model, context percentage and top window per pool', () => {
  assert.equal(statusText({ model: { display_name: 'Gemini Neon' }, context_window: { used_percentage: 15.6 } },
    { gemini: { '5h': { used: 4 }, '7d': { used: 40 } } }), 'Gemini Neon · ctx 16% · gemini 7d 40%');
  assert.equal(statusText(null), 'agy');
});

test('CLI handles >64KB multibyte UTF-8 payloads, writes a slim snapshot without leftover tmp, and never exits non-zero', () => {
  const home = tempDir('agy-statusline-');
  try {
    const payload = {
      model: { display_name: 'Gemini Neon (XHigh)' },
      context_window: { used_percentage: 22.2 },
      email: 'u@example.com',
      quota: {
        'gemini-weekly': { remaining_fraction: 0.6, reset_in_seconds: 3600 },
        '3p-5h': { remaining_fraction: 1, reset_in_seconds: 3600 },
      },
      // Over 100 KB of multibyte UTF-8 inside subagents to cross Node's 64 KB stdin chunk boundary.
      subagents: Array.from({ length: 200 }, (_, i) => ({ id: `sub-${i}`, role: '中文测试角色'.repeat(30) })),
    };
    const raw = JSON.stringify(payload);
    assert.ok(Buffer.byteLength(raw, 'utf8') > 100_000);
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.NODE_TEST_CONTEXT;
    delete env.CC_CONFIG_AGY_SMOKE;
    const ok = spawnSync(process.execPath, [SCRIPT], { input: raw, encoding: 'utf8', env });
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout, 'Gemini Neon (XHigh) · ctx 22% · gemini 7d 40% · claude-gpt 5h 0%\n');
    const bridgeDir = path.join(home, '.claude', 'bridge');
    const files = fs.readdirSync(bridgeDir);
    assert.deepEqual(files, ['agy-statusline-last.json'], 'atomic write leaves no .tmp behind');
    const written = JSON.parse(fs.readFileSync(path.join(bridgeDir, 'agy-statusline-last.json'), 'utf8'));
    assert.equal('subagents' in written, false);
    assert.equal(written.subagent_count, 200);
    assert.equal(written.email, 'u@example.com');

    for (const bad of ['', '{not json', 'null']) {
      const r = spawnSync(process.execPath, [SCRIPT], { input: bad, encoding: 'utf8', env: { ...env, CC_CONFIG_AGY_SMOKE: '1' } });
      assert.equal(r.status, 0);
      assert.equal(r.stdout, 'agy\n');
    }

    // With a configured dashboard, pools record into ~/.claude/bridge/quota without loading harnesses.
    const claudeDir = path.join(home, '.claude');
    fs.writeFileSync(path.join(claudeDir, 'claude_env_settings.json'), JSON.stringify({ bridge: { dashboard: { url: 'https://dashboard.example.com' } } }));
    fs.writeFileSync(path.join(claudeDir, 'claude_env_settings.local.json'), JSON.stringify({ bridge: { dashboard: { hostToken: 'tok' } } }));
    const rec = spawnSync(process.execPath, [SCRIPT], { input: raw, encoding: 'utf8', env });
    assert.equal(rec.status, 0);
    const quotaFiles = fs.readdirSync(path.join(bridgeDir, 'quota')).sort();
    assert.equal(quotaFiles.filter((f) => f.endsWith('.json')).length, 2, 'two agy pools recorded');
    assert.equal(quotaFiles.filter((f) => f.endsWith('.jsonl')).length, 2, 'two series files written');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
