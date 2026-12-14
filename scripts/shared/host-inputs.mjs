// scripts/shared/host-inputs.mjs -- this machine's per-host harness inputs. Their one source is hosts-config:
// `family.toml [harness]` (fleet-wide) layered under `hosts/<machine>.toml [harness]`, rendered into the
// machine file by dev-lab and read here through lab_commons' own reader (never a second TOML reader, never a
// copy in a live file). The machine name is the machine file's `[devhost] host` (the host file's own name).
//
//   codex_model       Codex's root `model`
//   codex_providers   which projected [model_providers.*] this host renders (absent: every projected one)
//   remote_control    Codex `[features] remote_control`; policy admits only false (harness-policy.mjs)
//
// Fails open to the repo defaults with a `why`: a public install has no hosts-config, and setup must still run.

import { spawnSync } from './child-process.mjs';
import { ownPython } from './own-python.mjs';

/** Where a missing or wrong declaration is fixed. */
export const HOST_INPUTS_FIX = 'declare it in hosts-config family.toml / hosts/<machine>.toml [harness], then re-render the machine file (python -m dev_lab.dev.devhost render --write)';

/** lab_commons' reader onto the machine file, printing {host, harness} as JSON. */
export const HOST_INPUTS_DOOR = ['-c',
  'import json; from lab_commons import config; m = config.machine(); '
  + 'print(json.dumps({"host": (m.get("devhost") or {}).get("host"), "harness": m.get("harness") or {}}))'];

/** Validate the door's document into inputs; throws naming the defect. */
export function parseHostInputs(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('door printed no object');
  const h = doc.harness ?? {};
  const out = { machine: null, model: null, providers: null, remoteControl: null };
  if (doc.host != null) {
    if (typeof doc.host !== 'string' || !/^[A-Za-z0-9-]+$/.test(doc.host)) throw new Error(`[devhost] host ${JSON.stringify(doc.host)} is not a machine name`);
    out.machine = doc.host;
  }
  if (h.codex_model != null) {
    if (typeof h.codex_model !== 'string' || !h.codex_model) throw new Error('[harness] codex_model must be a non-empty string');
    out.model = h.codex_model;
  }
  if (h.codex_providers != null) {
    if (!Array.isArray(h.codex_providers) || !h.codex_providers.every(p => typeof p === 'string' && p))
      throw new Error('[harness] codex_providers must be a list of provider names');
    out.providers = [...h.codex_providers];
  }
  if (h.remote_control != null) {
    if (typeof h.remote_control !== 'boolean') throw new Error('[harness] remote_control must be a boolean');
    out.remoteControl = h.remote_control;
  }
  return out;
}

/**
 * This machine's harness inputs, read once through lab_commons under cc-config's own interpreter.
 * @returns {{machine: string|null, model: string|null, providers: string[]|null, remoteControl: boolean|null, why: string|null}}
 */
export function readHostInputs({ python = ownPython(), run = spawnSync } = {}) {
  const none = (why) => ({ machine: null, model: null, providers: null, remoteControl: null, why: `${why}; ${HOST_INPUTS_FIX}` });
  const res = run(python, HOST_INPUTS_DOOR, { encoding: 'utf8', timeout: 30000, windowsHide: true });
  if (res.error) return none(`host-inputs door failed: ${res.error.message}`);
  if (res.status !== 0) return none(`host-inputs door failed: ${String(res.stderr || '').trim().split('\n').pop() || `exit ${res.status}`}`);
  try {
    return { ...parseHostInputs(JSON.parse(res.stdout)), why: null };
  } catch (err) {
    return none(`host-inputs door: ${err.message}`);
  }
}
