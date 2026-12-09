// start-probes.mjs — the session-bridge channel's slow start probes, on a worker thread
// (server.mjs probeInWorker): each blocks for up to 30 s, and the MCP loop must not wait on them.
import { parentPort, workerData } from 'worker_threads';
import { readChannelDeclaration } from '../../scripts/shared/channel-declaration.mjs';
import { readProcessTable } from '../../scripts/shared/process-tree.mjs';
import { readRelayDir } from './consent-relay.mjs';

// `declarationOnly`: the re-read after a failed door (server.mjs rereadInWorker) needs no process table.
const declaration = readChannelDeclaration();
if (workerData?.declarationOnly) parentPort.postMessage({ declaration });
else {
  const { table, error } = readProcessTable();
  parentPort.postMessage({ declaration, table: [...table], tableError: error, relay: readRelayDir() });
}
