// scripts/shared/local-serve.mjs -- start a local provider's server before a session, and read its context.
//
// ai-lab owns how a local server starts (`python -m ai_lab.serve ensure <provider>`, from the user's
// serve.toml); the launchers (cc.js, codex.js) call it through cc-config's own interpreter. The context
// window is the RUNNING server's (`/props` n_ctx), the one fact a host needs to compact in time: never
// declared twice. The launcher holds the server by its own pid and releases it when its session ends; ai-lab
// stops a server it started once no live holder is left.

import { spawnSync } from './child-process.mjs';
import { ownPython } from './own-python.mjs';
import { readProviderCache } from './provider-cache.mjs';
import { pickName } from './pick-name.mjs';

/**
 * Start *provider*'s server unless it answers; then its context window.
 * @returns {Promise<{error: string|null, contextWindow: number|null}>}
 */
export async function serveLocal(provider, {
  run = (args) => spawnSync(ownPython(), args, { stdio: 'inherit' }),
  read = readProviderCache,
  fetchJson = async (url) => (await fetch(url, { signal: AbortSignal.timeout(3000) })).json(),
  holder = process.pid,
  model = null,
} = {}) {
  const started = run(['-m', 'ai_lab.serve', 'ensure', provider, '--holder', String(holder), ...(model ? ['--model', model] : [])]);
  if (started.status !== 0) return { error: `ai_lab.serve ensure ${provider} failed (exit ${started.status ?? 'none'})`, contextWindow: null };
  const got = read();
  const url = !got.error && got.cache?.providers?.[provider]?.url;
  if (!url) return { error: null, contextWindow: null };
  try {
    const props = `${url.replace(/\/$/, '')}/props${model ? `?model=${encodeURIComponent(model)}` : ''}`;
    const n = (await fetchJson(props))?.default_generation_settings?.n_ctx;
    return { error: null, contextWindow: Number.isInteger(n) && n > 0 ? n : null };
  } catch {
    return { error: null, contextWindow: null };
  }
}

/** Let this launcher's hold on *provider*'s server go (best-effort: a session end never fails on it). */
export function releaseLocal(provider, {
  run = (args) => spawnSync(ownPython(), args, { stdio: 'ignore' }),
  holder = process.pid,
} = {}) {
  try { run(['-m', 'ai_lab.serve', 'release', provider, '--holder', String(holder)]); } catch { /* ignore */ }
}

/** *provider*'s models and default from its serve.toml (`ai_lab.serve models --json`), or {error}. */
export function localModels(provider, {
  run = (args) => spawnSync(ownPython(), args, { encoding: 'utf8' }),
} = {}) {
  const out = run(['-m', 'ai_lab.serve', 'models', provider, '--json']);
  if (out.status !== 0) return { error: `ai_lab.serve models ${provider} failed: ${String(out.stderr ?? '').trim()}` };
  return JSON.parse(out.stdout);
}

/**
 * The model `-l <input>` picks among *list* (pick-name.mjs), else the list's default; an unknown or
 * ambiguous name is an error naming every model. A server without router models picks none.
 */
export function chooseLocalModel(input, { models = [], default: fallback = null } = {}) {
  if (input == null) return { model: fallback, match: fallback ? 'default' : null, error: null };
  const picked = pickName(input, models);
  if (picked.name) return { model: picked.name, match: picked.match, error: null };
  const choices = models.join(', ') || 'none (add [<provider>.models.<name>] tables to serve.toml)';
  return { model: null, match: null, error: `no local model ${JSON.stringify(input)}; the models are: ${choices}` };
}

/** Take `-l <name>` / `--local-model <name>` out of *argv*: the name, `''` when given without one (list), else null. */
export function takeLocalModel(argv) {
  const at = argv.findIndex((a) => a === '-l' || a === '--local-model' || a.startsWith('--local-model='));
  if (at === -1) return null;
  const [flag] = argv.splice(at, 1);
  if (flag.includes('=')) return flag.slice(flag.indexOf('=') + 1);
  return argv[at] !== undefined && !argv[at].startsWith('-') ? argv.splice(at, 1)[0] : '';
}

/** What `-l` asks of *provider*: `{listing}` for a bare `-l`, else the chosen `{model}`, or `{error}`. */
export function localChoice(flag, provider, { list = () => localModels(provider) } = {}) {
  const models = list();
  if (models.error) return { error: models.error };
  if (flag === '') {
    return { listing: models.models.map((m) => `${m === models.default ? '*' : ' '} ${m}${m === models.default ? ' (default)' : ''}\n`).join('') };
  }
  return chooseLocalModel(flag, models);
}

/**
 * A launch's invocation with `-l` applied: *invoke(model)* builds it (cc-launcher / codex-launcher). A local
 * provider's launch is rebuilt with the chosen model (or its default); a bare `-l` returns `{listing}`;
 * `-l` on any other provider is an error.
 */
export function localInvocation(flag, invoke, { list } = {}) {
  const invocation = invoke(null);
  if (invocation.error) return { invocation, model: null, match: null };
  if (!invocation.serve) {
    if (flag !== null) return { error: '-l picks a model of a local provider (ccla, codla); this launch uses none' };
    return { invocation, model: null, match: null };
  }
  const choice = localChoice(flag, invocation.serve, list ? { list } : {});
  if (choice.error || choice.listing !== undefined) return choice;
  return { invocation: choice.model ? invoke(choice.model) : invocation, model: choice.model, match: choice.match };
}

const MATCHED = {
  default: (launcher) => `the default; \`${launcher} -l\` lists the others, \`${launcher} -l <name>\` picks one`,
  prefix: () => 'matched by the start of its name',
  contains: () => 'matched by part of its name',
  typo: () => 'the closest name to what was typed',
};

/** The lines a launcher prints before a local session: which model, how it was picked, and the wait. */
export function localNotice({ model, match }, launcher) {
  if (!model) return ['Starting the local server: a cold start takes about 20 s.'];
  const how = MATCHED[match]?.(launcher);
  return [`Local model: ${model}${how ? ` (${how})` : ''}`, 'Loading it on the local server: a cold start or a model switch takes about 20 s.'];
}
