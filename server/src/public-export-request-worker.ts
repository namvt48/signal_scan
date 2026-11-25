import { parentPort } from 'node:worker_threads';
import { config } from './config.js';
import { openReadOnly } from './db.js';
import { diagnosePublicExportNotFound, publicExportResource, type PublicExportNotFound } from './public-export-route.js';
import { createPublicExportSnapshot, type PublicExportSnapshot, type PublicExportSnapshotData } from './public-export-snapshot.js';
import { runWithRequestId } from './http-observability.js';

const port = parentPort;
if (!port) throw new Error('public export request worker requires parent port');

let snapshot: PublicExportSnapshot | undefined;
openReadOnly(config.dbPath, config.marketDbPath);
port.postMessage({ type: 'ready' });

port.on('message', (message: unknown) => {
  if (typeof message !== 'object' || message === null) return;
  if (Reflect.get(message, 'type') === 'snapshot') {
    const data: unknown = Reflect.get(message, 'data');
    if (typeof data === 'object' && data !== null && Number.isSafeInteger(Reflect.get(data, 'generatedAt')) &&
        Array.isArray(Reflect.get(data, 'tokens')) && Array.isArray(Reflect.get(data, 'fomoTokens'))) {
      snapshot = createPublicExportSnapshot(data as PublicExportSnapshotData);
    }
    return;
  }
  if (Reflect.get(message, 'type') !== 'work') return;
  const id = Reflect.get(message, 'id');
  const query: unknown = Reflect.get(message, 'query');
  const deadline = Reflect.get(message, 'deadline');
  const requestId = Reflect.get(message, 'requestId');
  if (!Number.isSafeInteger(id) || typeof query !== 'object' || query === null ||
      !Number.isSafeInteger(deadline) || typeof requestId !== 'string') {
    port.postMessage({ type: 'error', id });
    return;
  }
  const captured = snapshot;
  if (Date.now() >= deadline || !captured) {
    port.postMessage({ type: 'error', id });
    return;
  }
  runWithRequestId(requestId, () => {
    void (async () => {
      try {
        const result = await publicExportResource(query as Record<string, unknown>, {
          readOnly: true,
          snapshot: async () => captured,
        });
        let diagnostic: PublicExportNotFound | undefined;
        if (result.status === 404) {
          const resource = Reflect.get(query, 'resource');
          const chain = Reflect.get(query, 'chain');
          const ca = Reflect.get(query, 'ca');
          if (typeof resource === 'string' && ['token', 'detail', 'fomoToken', 'balance', 'activity'].includes(resource) &&
              typeof chain === 'string' && ['sol', 'base', 'bsc', 'robinhood', 'eth'].includes(chain) &&
              typeof ca === 'string' && ca.length > 0 && ca.length <= 128) {
            diagnostic = diagnosePublicExportNotFound(chain as 'sol' | 'base' | 'bsc' | 'robinhood' | 'eth', ca, resource);
          }
        }
        if (Date.now() >= deadline) throw new Error('request expired');
        port.postMessage({ type: 'result', id, result, diagnostic });
      } catch {
        port.postMessage({ type: 'error', id });
      }
    })();
  });
});
