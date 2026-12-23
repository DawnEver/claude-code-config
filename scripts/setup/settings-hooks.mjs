#!/usr/bin/env node
// settings-hooks.mjs — the template OWNS the payload's `hooks` and the floor of its `permissions.deny`:
// carry them into the live settings.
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
// (payload-hooks-drift) and this door applies them. Its `permissions.deny` rows are machine policy
// too (AskUserQuestion, user ruling 2026-11-29): a payload missing one drifts as `permissions.deny`,
// and apply adds it, keeping the payload's own rows. Every other key of the payload is kept.
//
// The write is IN PLACE (no temp-and-rename): on a host without symlink rights
// ~/.claude holds the payload as a hard link (setup.js healSyncLink), and a rename would detach it. One
// apply serves every workstation, since they all link the same synced file, and it may land
// before a workstation has pulled: the SessionStart command pulls first when the entry it names
// is absent (claude-hook.mjs hookCommand).
//
// Because one apply rewrites the payload EVERY host reads, it refuses from a checkout behind its
// upstream: a stale template would roll every host's hooks back (v1 #13 comment 58297, a checkout
// 90 commits behind removed a valid guard). The comparison is against the last-fetched
// remote-tracking ref, never a network fetch, and the refusal says so.

import { execFileSync } from '../shared/child-process.mjs';
import fs from 'fs';
import path from 'path';
import { isMain } from '../shared/is-main.mjs';
import { getSyncDir, sourceDir } from './setup.js';

/** Canonical JSON: key order never counts as drift. */
const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

/** The template's deny rows the live settings lack. */
const missingDeny = (live, template) => (template?.permissions?.deny ?? []).filter((r) => !(live?.permissions?.deny ?? []).includes(r));

/** The hook events whose wiring differs between the live settings and the template, and `permissions.deny` when a template row is missing; sorted. */
export function hooksDrift(live, template) {
  const a = live?.hooks ?? {}, b = template?.hooks ?? {};
  const events = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((e) => canon(a[e]) !== canon(b[e]));
  return [...events, ...(missingDeny(live, template).length ? ['permissions.deny'] : [])].sort();
}

const gitOut = (repo, args) => {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  } catch { return null; }
};

/**
 * How far the checkout at `repo` trails its upstream (the branch's @{u}, else origin/main), measured
 * against the last-fetched remote-tracking ref. -> {behind, upstream}; behind 0 when there is no repo
 * or no upstream to trail (a fresh host).
 */
export function checkoutBehind(repo) {
  const upstream = gitOut(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
    ?? (gitOut(repo, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']) ? 'origin/main' : null);
  if (!upstream) return { behind: 0, upstream: null };
  return { behind: Number(gitOut(repo, ['rev-list', '--count', `HEAD..${upstream}`])) || 0, upstream };
}

/** Throw the refusal when `repo` trails its upstream; the template there may roll every host back. */
export function refuseIfBehind(repo) {
  const { behind, upstream } = checkoutBehind(repo);
  if (!behind) return;
  throw new Error(`refused: this checkout (${repo}) is ${behind} commit(s) behind ${upstream} as of its last fetch, `
    + `so its template may be stale and the apply would rewrite every host's shared hooks from it. `
    + `Fast-forward first: git -C "${repo}" pull --ff-only, then re-run --apply.`);
}

/**
 * Replace the `hooks` of the settings at `settingsPath` with the template's and add its missing deny rows, in place.
 * Refuses first when `repo`, the checkout the template comes from, trails its upstream.
 * -> {changed: boolean, events: [drifted event]}
 */
export function applyTemplateHooks({ settingsPath = path.join(getSyncDir(), 'claude_settings.json'),
  templatePath = path.join(sourceDir, 'claude_settings.template.json'), repo = sourceDir } = {}) {
  refuseIfBehind(repo);
  const text = fs.readFileSync(settingsPath, 'utf8');
  const live = JSON.parse(text);
  const template = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
  const events = hooksDrift(live, template);
  if (!events.length) return { changed: false, events };
  const deny = [...(live.permissions?.deny ?? []), ...missingDeny(live, template)];
  const permissions = deny.length ? { ...live.permissions, deny } : live.permissions;
  const next = JSON.stringify({ ...live, ...(permissions ? { permissions } : {}), hooks: template.hooks }, null, 4) + (text.endsWith('\n') ? '\n' : '');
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
