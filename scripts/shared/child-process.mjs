/**
 * The one door every process cc-config starts goes through: `node:child_process` that opens no window (D232).
 *
 * On Windows a console program started by a parent with no console gets a NEW console window unless the spawn asks
 * for none; each one flashes on the user's desktop. Two shapes, two answers:
 *
 * - Every spawn gets `windowsHide: true`: libuv starts the child with `SW_HIDE` and, when no stdio is inherited,
 *   `CREATE_NO_WINDOW` (a console without a window, inherited by every plain descendant). Under an inherited
 *   console it changes nothing, so interactive launchers keep their terminal. An explicit `windowsHide: false` stays.
 * - A `detached: true` spawn on Windows is `DETACHED_PROCESS`: the child has NO console, Windows ignores
 *   `CREATE_NO_WINDOW` beside it, and every console program the child starts in turn -- the real interpreter
 *   behind a venv's `python.exe`, git's `sh`, `cmd` -- opens a visible window (MEASURED 2026-12-14: one per agent
 *   wall, one per detached python). So the door starts a detached child through a {@link TRAMPOLINE}: a detached
 *   node that starts the target with `windowsHide` and inherited stdio, giving it a hidden console its descendants
 *   inherit, and exits with its code. The returned child is the trampoline; killing it kills the target (libuv's
 *   job). stdio, cwd and env pass through. `conhost.exe --headless` was measured and rejected: it swallows stdio.
 *
 * `child-process.test.mjs` refuses any module that imports `child_process` around this door.
 */
import * as cp from 'node:child_process';

/** The detached trampoline's body: `node -e TRAMPOLINE <json [file, args, {shell, windowsVerbatimArguments}]>`. */
export const TRAMPOLINE = "const cp=require('child_process');const [f,a,o]=JSON.parse(process.argv[1]);"
  + "const c=cp.spawn(f,a,{...o,stdio:'inherit',windowsHide:true});"
  + "c.on('error',()=>process.exit(127));c.on('exit',(x,s)=>process.exit(x??(s?1:0)));";

const hidden = (opts) => ({ windowsHide: true, ...(opts ?? {}) });

/** Split `(file, args?, options?, callback?)` and return it with hidden options. */
export function hiddenArgs(args, { argv = true } = {}) {
  const [file, ...rest] = args;
  const list = argv && Array.isArray(rest[0]) ? [rest.shift()] : [];
  const callback = typeof rest.at(-1) === 'function' ? rest.pop() : undefined;
  const options = rest[0] && typeof rest[0] === 'object' ? rest[0] : undefined;
  return [file, ...(argv ? [list[0] ?? []] : []), hidden(options), ...(callback ? [callback] : [])];
}

/** `[file, args, options]` for a spawn, routed through the trampoline when it is detached on Windows. */
export function windowlessSpawn([file, args, options], { platform = process.platform, node = process.execPath } = {}) {
  if (platform !== 'win32' || !options.detached) return [file, args, options];
  const { shell, windowsVerbatimArguments, ...rest } = options;
  const carried = { ...(shell ? { shell } : {}), ...(windowsVerbatimArguments ? { windowsVerbatimArguments } : {}) };
  return [node, ['-e', TRAMPOLINE, JSON.stringify([file, args, carried])], rest];
}

export const spawn = (...a) => cp.spawn(...windowlessSpawn(hiddenArgs(a)));
export const spawnSync = (...a) => cp.spawnSync(...hiddenArgs(a));
export const execFile = (...a) => cp.execFile(...hiddenArgs(a));
export const execFileSync = (...a) => cp.execFileSync(...hiddenArgs(a));
export const fork = (...a) => cp.fork(...hiddenArgs(a));
export const exec = (...a) => cp.exec(...hiddenArgs(a, { argv: false }));
export const execSync = (...a) => cp.execSync(...hiddenArgs(a, { argv: false }));
