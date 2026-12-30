// start-probes.mjs — the session-bridge channel's slow start probes (the dev-lab channel declaration
// and the OS process table, each up to 30 s), run on a worker thread so neither the front's MCP loop
// nor the worker's daemon link waits on them. Imported, it exports the callers; as a thread, it probes.
import { Worker, isMainThread, parentPort, workerData } from 'worker_threads';
import { readChannelDeclaration } from '../../scripts/shared/channel-declaration.mjs';
import { readProcessTable } from '../../scripts/shared/process-tree.mjs';
import { readRelayDir } from './consent-relay.mjs';
import { readSpoolDir } from './mailpost.mjs';

const onThread = (data, pick) => new Promise((resolve, reject) => {
  const w = new Worker(new URL(import.meta.url), { workerData: data });
  w.once('message', (m) => resolve(pick(m)));
  w.once('error', reject);
  w.once('exit', (code) => reject(new Error(`start probes exited ${code} without an answer`)));
});

/** The declaration, the process table, the consent relay dir and the mail spool: what a starting channel is. */
export const probeInWorker = () => onThread({}, ({ declaration, table, tableError, relay, mail }) =>
  ({ declaration, table: new Map(table), tableError, relay, mail }));

/** The declaration alone: the re-read after a failed door, and the front's declaration watch. */
export const rereadInWorker = () => onThread({ declarationOnly: true }, ({ declaration }) => declaration);

if (!isMainThread && parentPort) {
  const declaration = readChannelDeclaration();
  if (workerData?.declarationOnly) parentPort.postMessage({ declaration });
  else {
    const { table, error } = readProcessTable();
    parentPort.postMessage({ declaration, table: [...table], tableError: error, relay: readRelayDir(), mail: readSpoolDir() });
  }
}
