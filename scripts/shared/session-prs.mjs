// scripts/shared/session-prs.mjs -- a session's open PRs and the work item a Topic title names from them.
// dev-lab owns the record (dev_lab.dev.sessionprs: open_rows, the one is_open predicate); this module only
// calls that door under cc-config's own interpreter (own-python.mjs), never a second forge client.

import { spawnSync } from './child-process.mjs';
import { ownPython } from './own-python.mjs';

/**
 * Reads {identities} on stdin, prints {identity: [{repo, number, branch, at}]} as ASCII JSON: each identity's
 * open PRs; an identity dev-lab refuses (split) is left out.
 */
const SCRIPT = [
  'import json, sys',
  'from dev_lab.dev.native_session import split',
  'from dev_lab.dev.sessionprs import open_rows',
  'def native(i):',
  '    try: return split(i)[1]',
  '    except ValueError: return None',
  'out = {}',
  "for i in json.load(sys.stdin)['identities']:",
  '    n = native(i)',
  "    if n: out[i] = [{'repo': r.forge.identity, 'number': r.number, 'branch': r.branch, 'at': r.at} for r in open_rows(n)]",
  'print(json.dumps(out))',
].join('\n');

/** Where a failing door is fixed. */
export const PRS_DOOR = 'dev_lab.dev.sessionprs.open_rows under cc-config\'s own interpreter (build it: node scripts/setup/setup.js)';

/**
 * The open PRs of live session identities (`<agent>:<native id>`), in one call.
 * @returns {Record<string, {repo: string, number: number, branch: string, at: number}[]>} Throws naming the door.
 */
export function sessionPrs(identities, { python = ownPython(), run = spawnSync } = {}) {
  const res = run(python, ['-c', SCRIPT], { input: JSON.stringify({ identities: [...identities] }), encoding: 'utf8', timeout: 30000, windowsHide: true });
  const why = res.error?.message ?? (res.status !== 0 ? String(res.stderr || '').trim().split('\n').pop() || `exit ${res.status}` : null);
  if (why) throw new Error(`session PRs failed: ${why}; door: ${PRS_DOOR}`);
  return JSON.parse(res.stdout);
}

/**
 * The work item a title names: the session's PR (the one from its branch, else its latest), `#N` in the
 * session's own repo and `<repo name>#N` in another; else the branch. `repo` is a repo-key (`host/owner/name`).
 */
export function workItem(prs, { repo, branch }) {
  const open = [...(prs ?? [])].sort((a, b) => b.at - a.at);
  const pr = open.find(p => p.repo === repo && p.branch === branch) ?? open[0];
  if (!pr) return branch;
  return pr.repo === repo ? `#${pr.number}` : `${pr.repo.split('/').pop()}#${pr.number}`;
}
