#!/usr/bin/env node
// settings-hooks.mjs — the template OWNS the payload's `hooks`: carry it into the live settings.
//
//   node ~/.claude/scripts/setup/settings-hooks.mjs           report which events drifted
//   node ~/.claude/scripts/setup/settings-hooks.mjs --apply   write the template's hooks into
//                                                             the sync dir's claude_settings.json
//
// claude_settings.json is the user's payload in the sync dir, seeded ONCE from the template by
// setup; setup.js now runs applyHooksStep on every run (a stale payload kept calling a removed
// hook script until 2026-11-30); before that nothing rewrote it, so a hook rewiring merged into the template reached no
// workstation (the 2026-11-16 finding). The hooks are machine wiring, not a personal preference:
// the template is their one source, doctor reports a payload whose hooks differ
// (payload-hooks-drift) and this door applies them. Every other key of the payload is kept.
//
// The write is IN PLACE (no temp-and-rename): the payload is hard-linked into each checkout's
// root (setup.js repoMirrorLinks), and a rename would detach every one of those links. One
// apply serves every workstation, since they all link the same synced file, and it may land
// before a workstation has pulled: the SessionStart command pulls first when the entry it names
// is absent (claude-hook.mjs hookCommand).

import fs from 'fs';
import path from 'path';
import { isMain } from '../shared/is-main.mjs';
import { getSyncDir, sourceDir } from './setup.js';

/** Canonical JSON: key order never counts as drift. */
const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

/** The hook events whose wiring differs between the live settings and the template, sorted. */
export function hooksDrift(live, template) {
  const a = live?.hooks ?? {}, b = template?.hooks ?? {};
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((e) => canon(a[e]) !== canon(b[e])).sort();
}

/**
 * Replace the `hooks` of the settings at `settingsPath` with the template's, in place.
 * -> {changed: boolean, events: [drifted event]}
 */
export function applyTemplateHooks({ settingsPath = path.join(getSyncDir(), 'claude_settings.json'),
  templatePath = path.join(sourceDir, 'claude_settings.template.json') } = {}) {
  const text = fs.readFileSync(settingsPath, 'utf8');
  const live = JSON.parse(text);
  const template = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
  const events = hooksDrift(live, template);
  if (!events.length) return { changed: false, events };
  const next = JSON.stringify({ ...live, hooks: template.hooks }, null, 4) + (text.endsWith('\n') ? '\n' : '');
  fs.writeFileSync(settingsPath, next);
  return { changed: true, events };
}

/**
 * setup's step: apply the template hooks and say so in setup's line format.
 * -> {ok: boolean, line: string}
 */
export function applyHooksStep(paths = {}) {
  const settingsPath = paths.settingsPath ?? path.join(getSyncDir(), 'claude_settings.json');
  try {
    const { changed, events } = applyTemplateHooks({ ...paths, settingsPath });
    return { ok: true, line: changed ? `UPDATED ${settingsPath}: hooks of ${events.join(', ')} now match the template`
      : `OK    ${settingsPath}: hooks already match the template` };
  } catch (e) {
    return { ok: false, line: `ERR   ${settingsPath}: template hooks not applied: ${e.message}` };
  }
}

if (isMain(import.meta.url)) {
  const settingsPath = path.join(getSyncDir(), 'claude_settings.json');
  try {
    if (process.argv.includes('--apply')) {
      const { ok, line } = applyHooksStep({ settingsPath });
      console.log(line);
      process.exitCode = ok ? 0 : 1;
    } else {
      const events = hooksDrift(JSON.parse(fs.readFileSync(settingsPath, 'utf8')),
        JSON.parse(fs.readFileSync(path.join(sourceDir, 'claude_settings.template.json'), 'utf8')));
      console.log(events.length ? `DRIFT ${settingsPath}: ${events.join(', ')} — apply with --apply` : `OK    ${settingsPath}: hooks match the template`);
      process.exitCode = events.length ? 1 : 0;
    }
  } catch (e) {
    console.error(`[settings-hooks] ${settingsPath}: ${e.message}`);
    process.exitCode = 1;
  }
}
