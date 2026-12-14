// scripts/shared/forge-wake.mjs -- wake an idle session with its forge events (dev-lab D319 #3).
//
// dev-lab owns the queue: `python -m dev_lab.dev.forgefeed await --session <native id> [--timeout <d>]`
// blocks until the session's inbox holds an event, prints it as a prompt and exits (its cursor means
// an event is taken once). This module only keeps that door armed and hands each output to the
// harness's own out-of-turn surface (`deliver`): the Claude channel, a Codex turn. Output that is
// not news (the timeout's re-arm line) re-arms at once; a refusal (non-zero exit, spawn failure)
// is surfaced ONCE per distinct text and retried with backoff.

import { spawn } from './child-process.mjs';
import { ownPython } from './own-python.mjs';

/** The marker the await door prints before events; anything else from a clean exit is its timeout. */
export const NEWS_MARKER = "news on this session's task";
/** One await's bound: under dev-lab's own default, so a restart is cheap and routine. */
export const AWAIT_TIMEOUT = '20min';
/** Backoff after a refusal, growing to the last entry. */
export const BACKOFF_MS = [5_000, 30_000, 120_000, 600_000];

/** The await door's argv for `session` (run under cc-config's own interpreter). */
export function awaitArgs(session, timeout = AWAIT_TIMEOUT) {
  return ['-m', 'dev_lab.dev.forgefeed', 'await', '--session', session, '--timeout', timeout];
}

/** Run the await door once: `{code, stdout, stderr}`; a spawn failure is `{code: null, stderr}`. */
export function runAwait(session, { signal, python = ownPython(), timeout = AWAIT_TIMEOUT } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '';
    let child;
    try {
      child = spawn(python, awaitArgs(session, timeout), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal });
    } catch (e) { resolve({ code: null, stdout: '', stderr: e.message }); return; }
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { if (e.name !== 'AbortError') err += e.message; });
    child.on('close', (code) => resolve({ code, stdout: out, stderr: err }));
  });
}

/**
 * Keep `session`'s await armed until stop(). `deliver(text)` gets each batch of events;
 * `refused(text)` each distinct refusal once. `run(session, {signal})` and `sleep(ms, signal)` are seams.
 */
export class ForgeWake {
  constructor({ session, deliver, refused = () => {}, run = runAwait, sleep = abortableSleep, backoffMs = BACKOFF_MS }) {
    Object.assign(this, { session, deliver, refused, run, sleep, backoffMs });
    this.ac = new AbortController();
    this.lastRefusal = null;
    this.done = null;
  }

  start() { this.done ??= this.#loop(); return this; }

  stop() { this.ac.abort(); return this.done ?? Promise.resolve(); }

  get stopped() { return this.ac.signal.aborted; }

  async #loop() {
    let failures = 0;
    while (!this.stopped) {
      const r = await this.run(this.session, { signal: this.ac.signal });
      if (this.stopped) return;
      if (r.code === 0) {
        failures = 0;
        this.lastRefusal = null;
        const text = String(r.stdout ?? '').trim();
        if (!text.includes(NEWS_MARKER)) continue;
        // Taken from the queue already: a failed hand-off is named, never silently dropped.
        try { await this.deliver(text); } catch (e) { this.refused(`forge events not delivered: ${e.message}\n${text}`); }
        continue;
      }
      const why = (String(r.stderr ?? '').trim() || String(r.stdout ?? '').trim()
        || `forgefeed await exited ${r.code}`);
      if (why !== this.lastRefusal) { this.lastRefusal = why; this.refused(why); }
      await this.sleep(this.backoffMs[Math.min(failures++, this.backoffMs.length - 1)], this.ac.signal);
    }
  }
}

function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}
