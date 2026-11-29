// scripts/shared/claude-policy.mjs -- Claude's permission policy (`permissions.allow` / `deny` rows) as the
// one source other hosts answer from. Claude reads the rows natively; agy's PreToolUse hook reads the
// SAME live file (~/.claude/settings.json, composed by setup from claude_settings.template.json) and
// answers `allow` / `deny` the way Claude would, so agy prompts only where Claude would.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SHELL_COMPOUND_RE = /[;&|`\n\r<>]|\$\(/;
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

const globRe = pat => new RegExp('^' + pat.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');

/** The glob inside each `Bash(<glob>)` / `PowerShell(<glob>)` row, slashes normalized. */
function shellGlobs(rows) {
  const out = [];
  for (const raw of rows) {
    const m = /^(?:Bash|PowerShell)\(([\s\S]+)\)$/.exec(String(raw ?? '').trim());
    if (!m) continue;
    const pat = m[1].trim().replace(/\\/g, '/');
    out.push(...(pat.endsWith(' *') ? [pat, pat.slice(0, -2)] : [pat]));
  }
  return out;
}

/** Whether a single simple shell command matches a `Bash(<glob>)` row; a compound command never does. */
export function matchesBashAllow(command, allowPatterns = []) {
  const cmd = String(command ?? '').trim();
  if (!cmd || SHELL_COMPOUND_RE.test(cmd)) return false;
  const normalized = cmd.replace(/\\/g, '/');
  return shellGlobs(allowPatterns).some(c => globRe(c).test(normalized));
}

/** Whether a deny row hits the command anywhere in it: a deny is never escaped by compounding. */
function matchesShellDeny(command, denyPatterns) {
  const normalized = String(command ?? '').trim().replace(/\\/g, '/');
  if (!normalized) return false;
  const parts = [normalized, ...normalized.split(/\s*(?:&&|\|\||[;|\n\r])\s*/).filter(Boolean)];
  return shellGlobs(denyPatterns).some(c => parts.some(p => globRe(c).test(p)));
}

/** Claude's live user-scope policy rows; absent or malformed is no rows (the host's own prompt stands). */
export function readClaudePolicy({ home = os.homedir() } = {}) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')); } catch { return { allow: [], deny: [] }; }
  const rows = key => (Array.isArray(doc?.permissions?.[key]) ? doc.permissions[key].map(String) : []);
  return { allow: rows('allow'), deny: rows('deny') };
}

/**
 * Claude's verdict on one canonical tool call (`{tool_name, tool_input}`): 'deny' when a deny row hits,
 * 'allow' when an allow row admits it (a bare tool name admits every call of that tool), else null.
 */
export function policyDecision(payload, { allow = [], deny = [] } = {}) {
  // Claude files a MultiEdit under its Edit rows.
  const tool = payload?.tool_name === 'MultiEdit' ? 'Edit' : String(payload?.tool_name ?? '');
  if (!tool) return null;
  const command = payload?.tool_input?.command;
  const shell = SHELL_TOOLS.has(tool);
  if (deny.includes(tool) || (shell && matchesShellDeny(command, deny))) return 'deny';
  if (allow.includes(tool) || (shell && matchesBashAllow(command, allow))) return 'allow';
  return null;
}

/** The checkout holding `start`: the nearest ancestor carrying `.git` (a dir, or a worktree's file). */
export function checkoutRoot(start) {
  if (!start || typeof start !== 'string') return null;
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The project instructions Claude loads that agy does not: every `.claude/rules/*.md` (agy loads only
 * `GEMINI.md` / `AGENTS.md`, and a rules-dir file without a `trigger:` frontmatter never applies), plus
 * `CLAUDE.md` where no `AGENTS.md` stands beside it. '' when the checkout has none.
 */
export function claudeRulesText(start) {
  const root = checkoutRoot(start);
  if (!root) return '';
  const parts = [];
  const read = file => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; } };
  if (!fs.existsSync(path.join(root, 'AGENTS.md'))) {
    const claude = read(path.join(root, 'CLAUDE.md'));
    if (claude) parts.push(`## CLAUDE.md\n\n${claude}`);
  }
  const rulesDir = path.join(root, '.claude', 'rules');
  let names = [];
  try { names = fs.readdirSync(rulesDir).filter(n => n.endsWith('.md')).sort(); } catch { /* none */ }
  for (const name of names) {
    const text = read(path.join(rulesDir, name));
    if (text) parts.push(`## .claude/rules/${name}\n\n${text}`);
  }
  return parts.length
    ? `[cc-config] This checkout's project rules (Claude loads them natively; they bind you the same way):\n\n${parts.join('\n\n')}`
    : '';
}
