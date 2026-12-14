// scripts/shared/native-session.mjs -- a session's display identity `<machine> · <agent> · <suffix>`.
// dev-lab owns it (dev_lab.dev.native_session: its table native_session.json and display_name); this
// module only calls that door under cc-config's own interpreter (own-python.mjs), never a second formula.

import { spawnSync } from './child-process.mjs';
import { ownPython } from './own-python.mjs';

/**
 * Reads {machine, identities} on stdin, prints {identity: display} as ASCII JSON (any console codepage):
 * each suffix differs from every other live one; an identity dev-lab refuses (split) is left out.
 */
const SCRIPT = [
  'import json, sys',
  'from dev_lab.dev.native_session import display_name, split',
  'def ok(i):',
  '    try: return bool(split(i))',
  '    except ValueError: return False',
  'a = json.load(sys.stdin)',
  "live = [i for i in a['identities'] if ok(i)]",
  "print(json.dumps({i: display_name(i, a['machine'], live) for i in live}))",
].join('\n');

/** Where a failing door is fixed. */
export const DISPLAY_DOOR = 'dev_lab.dev.native_session.display_name under cc-config\'s own interpreter (build it: node scripts/setup/setup.js)';

/**
 * The display names of live session identities (`<agent>:<native id>`, the bridge's session key) on one machine.
 * @returns {Record<string, string>} identity -> display. Throws naming the door.
 */
export function displayNames(identities, machine, { python = ownPython(), run = spawnSync } = {}) {
  const res = run(python, ['-c', SCRIPT], { input: JSON.stringify({ machine, identities: [...identities] }), encoding: 'utf8', timeout: 30000, windowsHide: true });
  const why = res.error?.message ?? (res.status !== 0 ? String(res.stderr || '').trim().split('\n').pop() || `exit ${res.status}` : null);
  if (why) throw new Error(`session display failed: ${why}; door: ${DISPLAY_DOOR}`);
  return JSON.parse(res.stdout);
}
