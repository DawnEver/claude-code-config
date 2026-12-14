#!/usr/bin/env node
// notify.js — Claude Code hook script
// Sends native OS notifications for Claude Code events.

import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { execFileSync, spawn } from '../shared/child-process.mjs';
import { isMain } from '../shared/is-main.mjs';
import { readMergedEnvSettings, ENV_SETTINGS_PATH } from '../shared/config.mjs';

// ── Native OS notification ──
// Windows/Linux support clicking the notification to open VS Code at the
// workspace root. macOS uses terminal-notifier without click-to-open.
// Its step budget is 3 s (every hook < 5 s, D24): a synchronous notifier call waits 2.5 s at most.
// The PowerShell/dbus tunnel runs detached so it survives Claude Code
// tearing down the hook process tree.

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// XML escaping is not PowerShell escaping. Keep all user/project text out of
// expandable PowerShell strings, including $() and backticks in directory names.
export function powershellXmlData(xml) {
  return `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(xml, 'utf8').toString('base64')}'))`;
}

function getVscodeUri(workspaceRoot) {
  if (!workspaceRoot) return '';
  let p = String(workspaceRoot).replace(/\\/g, '/');
  // Convert MSYS2 paths (/c/Users/...) to Windows paths (C:/Users/...)
  if (process.platform === 'win32') {
    p = p.replace(/^\/([a-zA-Z])\//, (_, d) => `${d.toUpperCase()}:/`);
  }
  return encodeURI(`vscode://file/${p}`);
}

export function sendNativeNotification(title, message, workspaceRoot, enableSound) {
  const platform = os.platform();
  if (platform === 'darwin') {
    // macOS 26+ breaks both AppleScript 'display notification' and
    // NSUserNotificationCenter. Use terminal-notifier (Homebrew) which ships
    // a properly bundled .app with UNUserNotificationCenter.
    // PATH first (MacPorts, Nix, any install), then both Homebrew prefixes — a hook run from an
    // app launched by the GUI may have neither on its PATH.
    const dirs = [...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean), '/opt/homebrew/bin', '/usr/local/bin'];
    const notifyBin = dirs.map(d => path.join(d, 'terminal-notifier')).find(fs.existsSync);
    if (!notifyBin) {
      console.error('[notify-hook] terminal-notifier not found. Install with: brew install terminal-notifier');
      return;
    }
    const nArgs = ['-title', title, '-message', message];
    if (enableSound) nArgs.push('-sound', 'default');
    try {
      execFileSync(notifyBin, nArgs, { timeout: 2500, stdio: 'ignore' });
    } catch (err) {
      console.error('[notify-hook] notification failed:', err.message);
    }
  } else if (platform === 'win32') {
    const vscodeUri = getVscodeUri(workspaceRoot);
    const tmpScript = path.join(os.tmpdir(), `claude-notif-${crypto.randomUUID()}.ps1`);
    const toastLaunch = vscodeUri
      ? `activationType="protocol" launch="${xmlEscape(vscodeUri)}"`
      : 'activationType="background"';
    const audioSilent = enableSound ? 'false' : 'true';
    const xmlTemplate = `
<toast ${toastLaunch} duration="long">
  <visual><binding template="ToastGeneric">
    <text>${xmlEscape(title)}</text>
    <text>${xmlEscape(message)}</text>
  </binding></visual>
  <audio src="ms-winsoundevent:Notification.Default" silent="${audioSilent}" />
</toast>
`;
    const psScript = `
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
try {
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml(${powershellXmlData(xmlTemplate)})
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("Microsoft.Windows.Shell.RunDialog").Show($toast)
  Start-Sleep -Milliseconds 2000
} finally {
  Remove-Item -LiteralPath '${tmpScript.replace(/'/g, "''")}' -Force -ErrorAction SilentlyContinue
}
`;
    try {
      fs.writeFileSync(tmpScript, psScript, 'utf8');
      // Schedule fallback cleanup from Node side: if PowerShell crashes before its
      // finally block, the temp .ps1 would persist. Best-effort deletion after 30s.
      const cleanupTimer = setTimeout(() => { try { fs.unlinkSync(tmpScript); } catch {} }, 30_000);
      cleanupTimer.unref();
      // Launch via `cmd /c start "" /B` so the toast process breaks away from
      // Claude Code's hook job object and SURVIVES the hook teardown — a plain
      // detached spawn gets killed before the ~1-2s WinRT load + toast register
      // completes, so no notification ever shows. `/B` runs powershell without a
      // new console window, and windowsHide hides cmd's own console, so there is
      // no terminal flash despite the start wrapper.
      const child = spawn('cmd.exe', [
        '/c', 'start', '""', '/B',
        'powershell.exe',
        '-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
        '-File', tmpScript
      ], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref();
    } catch {
      try { fs.unlinkSync(tmpScript); } catch {}
    }
  } else {
    // Linux: notify-send (sync, reliable) + dbus-monitor (best-effort click-to-open)
    const vscodeUri = getVscodeUri(workspaceRoot);
    if (vscodeUri) {
      try {
        const actionId = `claude-${Date.now()}`;
        const result = execFileSync('notify-send', [
          title, message,
          '--action', `${actionId}=Open in VS Code`,
          '--app-name', 'Claude Code',
          '--expire-time', '10000',
          '--print-id',
        ], { timeout: 2500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        const notifyId = result ? result.trim() : '';
        if (notifyId) {
          const dbusScript = `
if command -v dbus-monitor >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1; then
  timeout 30 dbus-monitor --session \\
    "interface='org.freedesktop.Notifications',member=ActionInvoked" 2>/dev/null | \\
  while IFS= read -r line; do
    if echo "$line" | grep -q "${actionId}"; then
      xdg-open "$VSCODE_URI" 2>/dev/null
      break
    fi
  done
fi`;
          const child = spawn('bash', ['-c', dbusScript], {
            detached: true,
            stdio: 'ignore',
            env: { ...process.env, VSCODE_URI: vscodeUri }
          });
          child.unref();
        }
      } catch {
        execFileSync('notify-send', [title, message]);
      }
    } else {
      execFileSync('notify-send', [title, message]);
    }
    if (enableSound) {
      // Best-effort: paplay (PulseAudio/PipeWire) → aplay (ALSA)
      const linuxSounds = [
        '/usr/share/sounds/freedesktop/stereo/complete.oga',
        '/usr/share/sounds/freedesktop/stereo/message.oga',
        '/usr/share/sounds/ubuntu/stereo/dialog-information.ogg',
      ];
      const soundFile = linuxSounds.find(f => { try { return fs.existsSync(f); } catch { return false; } });
      if (soundFile) {
        try {
          const child = spawn('paplay', [soundFile], { detached: true, stdio: 'ignore' });
          child.unref();
        } catch {
          try {
            const child = spawn('aplay', [soundFile], { detached: true, stdio: 'ignore' });
            child.unref();
          } catch {}
        }
      }
    }
  }
}

// ── Main ──

export async function main(args = process.argv.slice(2)) {
const options = readMergedEnvSettings({ sharedPath: ENV_SETTINGS_PATH })?.harness?.notifications ?? {};
if (options.enabled !== true) return;
let isUserPrompt = false;
let enableOpen = false;
let enableSound = true;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--event' && args[++i] === 'user-prompt') { isUserPrompt = true; }
  if (args[i] === '--open') { enableOpen = true; }
  if (args[i] === '--no-sound') { enableSound = false; }
}

// Don't notify on user prompt events
if (isUserPrompt) process.exit(0);

// Read stdin JSON from Claude Code hook
let hookEvent = 'waiting';
let hookCwd = '';
if (!process.stdin.isTTY) {
  try {
    // The stdin stream, never fd 0: run by claude-hook.mjs in a worker thread, fd 0 is the
    // entry's own stdin (already read) and the payload arrives on the worker's stream.
    let stdinData = '';
    for await (const chunk of process.stdin) stdinData += chunk;
    const input = JSON.parse(stdinData);
    const hookEventName = (input.hook_event_name || '').toLowerCase();
    // Refer to https://code.claude.com/docs/en/hooks
    if (hookEventName === 'stop' || hookEventName === 'taskcompleted' || hookEventName === 'task_completed') {
      hookEvent = 'completed';
    } else if (hookEventName === 'posttoolusefailure' || hookEventName === 'post_tool_use_failure') {
      hookEvent = 'error';
    }
    hookCwd = input.cwd || '';
    if (hookCwd) hookCwd = hookCwd.replace(/\//g, path.sep);
  } catch {}
}

const projectDir = hookCwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
const projectName = path.basename(projectDir);

// Find workspace root (for click-to-open VS Code)
// 1. If in a git repo, git root is always the best workspace root
// 2. Otherwise walk up for .vscode
// 3. Never use homeDir as workspace root
const homeDir = process.platform === 'win32'
  ? (process.env.USERPROFILE || process.env.HOME || '').replace(/^\/([a-zA-Z])\//, (_, d) => `${d.toUpperCase()}:\\`)
  : (process.env.HOME || '');
let workspaceRoot = '';

// First, try git root (works from any subdirectory in a repo)
try {
  const gitRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    cwd: projectDir, windowsHide: true
  }).trim();
  if (gitRoot) workspaceRoot = gitRoot;
} catch {
  // Not in a git repo — walk up for .vscode
  let searchDir = projectDir;
  while (searchDir !== path.dirname(searchDir)) {
    if (searchDir === homeDir) break;
    if (fs.existsSync(path.join(searchDir, '.vscode'))) {
      workspaceRoot = searchDir;
      break;
    }
    searchDir = path.dirname(searchDir);
  }
}

// If nothing worked, use projectDir directly but NEVER homeDir
if (!workspaceRoot || workspaceRoot === homeDir) {
  workspaceRoot = projectDir === homeDir ? '' : projectDir;
}

// Suppress click-to-open unless --open flag is passed
if (!enableOpen) workspaceRoot = '';

// Send native notification
let title, message;
if (hookEvent === 'completed') {
  title = 'Claude Code — Done';
  message = `Task completed in: ${projectName}`;
} else if (hookEvent === 'error') {
  title = 'Claude Code — Error';
  message = `Tool failed in: ${projectName}`;
} else {
  title = 'Claude Code';
  message = `Waiting for your response in: ${projectName}`;
}
sendNativeNotification(title, message, workspaceRoot, enableSound);
}

if (isMain(import.meta.url)) main();
