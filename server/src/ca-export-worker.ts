import { parentPort, workerData } from 'node:worker_threads';
import { config } from './config.js';
import { getDb, openReadOnly } from './db.js';
import { writeCaExport } from './ca-export-data.js';

if (!parentPort) throw new Error('CA export worker requires parent port');
const { temporary } = workerData as { temporary: string };
try {
  openReadOnly(config.dbPath, config.marketDbPath);
  const capturedAt = Date.now();
  const result = getDb().transaction(() => writeCaExport(temporary, capturedAt))();
  parentPort.postMessage({ caCount: result.caCount, capturedAt });
} catch (error) {
  parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
}
