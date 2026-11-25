import { parentPort } from 'node:worker_threads';
import { config } from './config.js';
import { getDb, openReadOnly } from './db.js';
import { exportTrackedTokenSnapshots } from './public-export.js';

const port = parentPort;
if (!port) throw new Error('snapshot worker requires parent port');

try {
  openReadOnly(config.dbPath, config.marketDbPath);
  const snapshot = getDb().transaction(() => {
    const generatedAt = Date.now();
    return { generatedAt, ...exportTrackedTokenSnapshots(generatedAt) };
  })();
  port.postMessage(snapshot);
} catch (error) {
  port.postMessage({ error: error instanceof Error ? error.message : String(error) });
}
