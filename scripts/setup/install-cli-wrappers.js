// Cross-platform CLI wrapper installation —  writes .cmd (Windows) and shell scripts (POSIX)
// alongside the claude binary so ccc/ccds/codc/cods/todo are on PATH.
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from '../shared/child-process.mjs';
import { ownPython } from '../shared/own-python.mjs';

/** The provider launchers, per host binary they need: [wrapper name, provider argument]. */
const LAUNCHERS = { claude: [['ccc', 'claude'], ['ccds', 'deepseek'], ['ccla', 'llamacpp']], codex: [['codc', 'codex'], ['cods', 'deepseek'], ['codla', 'llamacpp']], agy: [['agyc', 'agy']] };
/** Every wrapper this repo writes. `migrate` removes any other marked wrapper as an orphan. */
export const WRAPPER_NAMES = [...Object.values(LAUNCHERS).flat().map(([name]) => name), 'todo'];

const isWindows = process.platform === 'win32';
const MARKER = '# claude-code-alias';
// The .cmd wrappers carry the same marker as a batch comment. Recognizing only the `#`
// form meant setup treated every .cmd it had written itself as a third-party file and
// refused to update it — a `.cmd` wrapper kept pointing at a repo path deleted months
// earlier, so the CMD/PowerShell wrapper was dead while the Git Bash one worked.
const CMD_MARKER = 'rem claude-code-alias';
// Exported so migrate's orphan sweep asks the same question — it had its own copy of the
// `#`-only check, which is why `cogmi` was removed but `cogmi.cmd` was left behind.
export const isManagedWrapper = (content) => content.includes(MARKER) || content.includes(CMD_MARKER);

// Returns 'written' | 'ok' | 'skipped'
// `mode` is (re)applied to every wrapper we own, so a lost execute bit self-heals.
function writeIfChanged(filePath, content, label, mode) {
  const result = writeWrapper(filePath, content, label);
  if (mode && !isWindows && result !== 'skipped') fs.chmodSync(filePath, mode);
  return result;
}

function writeWrapper(filePath, content, label) {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
  if (existing === null) {
    fs.writeFileSync(filePath, content);
    console.log(`WRITE ${label} - ${filePath}`);
    return 'written';
  } else if (existing === content) {
    console.log(`OK    ${label} - already up to date`);
    return 'ok';
  } else if (!isManagedWrapper(existing)) {
    console.log(`SKIP  ${label} - file exists and was not created by this setup (remove manually to replace)`);
    return 'skipped';
  } else {
    fs.writeFileSync(filePath, content);
    console.log(`WRITE ${label} - updated`);
    return 'written';
  }
}

// A wrapper launches a Node script, so a host without Node refuses by name instead of the
// shell's bare "node: not found".
const noNode = (name) => `${name} needs Node: install Node.js and put node on PATH`;

export function cmdWrapper(name, script, args) {
  return `@echo off\n${CMD_MARKER}\n"%SystemRoot%\\System32\\where.exe" node >nul 2>nul || (echo ${noNode(name)} 1>&2 & exit /b 127)\nnode "${script}" ${args}\n`;
}

export function shWrapper(name, script, args) {
  return `#!/usr/bin/env sh\n${MARKER}\ncommand -v node >/dev/null 2>&1 || { echo "${noNode(name)}" >&2; exit 127; }\nexec node "${script}" ${args}\n`;
}

// Locate the bin directory of an agent binary, or null if it is not installed. ai-lab owns WHERE each agent
// lives (ai_lab.agents.locate: PATH first, then the agent's own install dirs), so a console opened before an
// install still finds it; run under cc-config's own interpreter (own-python.mjs).
const LOCATE = 'import sys; from ai_lab.agents import locate; print(locate(sys.argv[1]))';
export function locateBinDir(cmd, run = (c) => execFileSync(ownPython(), ['-c', LOCATE, c], { stdio: 'pipe' }).toString()) {
  try {
    const first = run(cmd).trim().split(/\r?\n/)[0].trim();
    return first ? path.dirname(first) : null;
  } catch {
    return null;
  }
}

const isWritableDir = (dir) => { try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch { return false; } };

// Every wrapper lives in ONE dir: the first host bin dir (claude, then codex) that is on
// PATH by construction and writable by this user. A host installed into a root-owned dir
// (e.g. /usr/local/bin) is skipped — setup must never need sudo, because a root run also
// leaves ~/.claude.json root-owned and forces a re-login on every start.
export function resolveWrapperBinDirs(locate = locateBinDir, writable = isWritableDir) {
  const claudeBin = locate('claude');
  const codexBin = locate('codex');
  const agyBin = locate('agy');
  const binDir = [claudeBin, codexBin, agyBin].find((d) => d && writable(d)) ?? null;
  return { hasClaude: !!claudeBin, hasCodex: !!codexBin, hasAgy: !!agyBin, binDir };
}
export function wrapperPaths(binDir, name, windows = isWindows) {
  return windows ? [path.join(binDir, `${name}.cmd`), path.join(binDir, name)] : [path.join(binDir, name)];
}

/** Remove only the exact source lines written by older setup versions. */
export function removeLegacyProfileSources(home = os.homedir(), platform = process.platform) {
  const profiles = platform === 'win32'
    ? [path.join(home, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
      path.join(home, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1')]
    : [path.join(home, '.zshrc'), path.join(home, '.bashrc')];
  const sourceLines = new Set([
    '. ~/.claude/scripts/runtime/aliases.ps1', '. ~/.claude/scripts/shell/aliases.ps1',
    '. ~/.claude/scripts/runtime/aliases.sh', '. ~/.claude/scripts/shell/aliases.sh',
  ]);
  for (const profile of profiles) {
    if (!fs.existsSync(profile)) continue;
    const original = fs.readFileSync(profile, 'utf8');
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    const next = original.split(/\r?\n/).filter((line) => !sourceLines.has(line.trim())).join(eol);
    if (next !== original) fs.writeFileSync(profile, next);
  }
}

export function installCliWrappers(claudeDir) {
  removeLegacyProfileSources();
  // On Windows: write .cmd (CMD/PowerShell) + no-extension script (Git Bash).
  // On macOS/Linux: write no-extension shell script only.
  const { hasClaude, hasCodex, hasAgy, binDir } = resolveWrapperBinDirs();
  if (!binDir) {
    console.log('SKIP  wrappers - no user-writable claude/codex bin dir (never re-run setup with sudo)');
    return;
  }

  // Use forward slashes so the path works in both node on Windows and sh on Git Bash
  const ccJsPath = path.join(claudeDir, 'scripts', 'runtime', 'cc.js').replace(/\\/g, '/');
  // The codex launcher lives at `~/.claude/scripts/runtime/codex.js` rather than
  // `~/.codex/...` because setup always links `<repo>/scripts` to `~/.claude/scripts`
  // (CLAUDE_LINKS, line 27) regardless of which CLI binaries are installed — so
  // even a codex-only machine gets a working `~/.claude/scripts/runtime/codex.js`.
  // Routing the Codex wrappers through a codex-local path would require either a
  // parallel `scripts/` link under CODEX_LINKS (duplicate symlink target) or
  // shipping a separate copy of codex.js — both are heavier than the current
  // shared-root design. The single-`scripts`-root is intentional.
  const codexJsPath = path.join(claudeDir, 'scripts', 'runtime', 'codex.js').replace(/\\/g, '/');
  // Route through ~/.claude/scripts for the same reason as cc.js/codex.js above: that is a
  // symlink setup maintains, so the wrapper survives the repo moving. Baking sourceDir in
  // meant every relocation silently broke `todo` until setup was re-run --
  // and unlike the provider launchers, nothing else would have hinted at why.
  const resolveScript = (rel) => path.join(claudeDir, 'scripts', rel).replace(/\\/g, '/');

  // ccc/ccds launch the `claude` binary (see cc.js), so install them only when
  // claude is present — they are inert under a Codex-only install.
  if (hasClaude) {
    for (const [name, provider] of LAUNCHERS.claude) {
      if (isWindows) {
        const cmdContent = cmdWrapper(name, ccJsPath, `${provider} %*`);
        writeIfChanged(path.join(binDir, `${name}.cmd`), cmdContent, `${name}.cmd`);
      }

      const shContent = shWrapper(name, ccJsPath, `${provider} "$@"`);
      const shPath = path.join(binDir, name);
      writeIfChanged(shPath, shContent, name, 0o755);
    }

    console.log('      ccc     - Claude (official subscription)');
    console.log('      ccds    - DeepSeek API (Anthropic-compatible, direct)');
    console.log('      ccla    - local llama.cpp (ai-lab llamacpp; server started on demand, local-only)');
  } else {
    console.log('      ccc/ccds - skipped (claude binary not found; Codex-only install)');
  }

  // cods launches the `codex` binary (see codex.js), so install it only when codex is
  // present — it is inert under a Claude-only install.
  //
  if (hasCodex) {
    for (const [name, provider] of LAUNCHERS.codex) {
      if (isWindows) {
        const cmdContent = cmdWrapper(name, codexJsPath, `${provider} %*`);
        writeIfChanged(path.join(binDir, `${name}.cmd`), cmdContent, `${name}.cmd`);
      }

      const shContent = shWrapper(name, codexJsPath, `${provider} "$@"`);
      const shPath = path.join(binDir, name);
      writeIfChanged(shPath, shContent, name, 0o755);
    }

    console.log('      codc    - Codex official provider + startup sync');
    console.log('      cods    - Codex + DeepSeek (single-source-of-truth: providers.deepseek)');
    console.log('      codla   - Codex on local llama.cpp (ai-lab llamacpp; server started on demand, local-only)');
  } else {
    console.log('      codc/cods - skipped (codex binary not found)');
  }

  // agyc launches the `agy` binary (see agy.js), so install it only when agy is present.
  if (hasAgy) {
    const agyJsPath = resolveScript('runtime/agy.js');
    for (const [name] of LAUNCHERS.agy) {
      if (isWindows) writeIfChanged(path.join(binDir, `${name}.cmd`), cmdWrapper(name, agyJsPath, '%*'), `${name}.cmd`);
      writeIfChanged(path.join(binDir, name), shWrapper(name, agyJsPath, '"$@"'), name, 0o755);
    }
    console.log('      agyc    - Antigravity CLI + startup sync');
  } else {
    console.log('      agyc - skipped (agy binary not found)');
  }

  // Todo CLI wrapper — task management
  const todoLauncher = resolveScript('runtime/todo-launcher.mjs');
  if (isWindows) {
    const cmdContent = cmdWrapper('todo', todoLauncher, '%*');
    writeIfChanged(path.join(binDir, 'todo.cmd'), cmdContent, 'todo.cmd');
  }
  const todoShContent = shWrapper('todo', todoLauncher, '"$@"');
  const todoShPath = path.join(binDir, 'todo');
  writeIfChanged(todoShPath, todoShContent, 'todo', 0o755);

  console.log('      todo    - Task management CLI');
  console.log(`      installed to: ${binDir}`);
}
