import { parentPort, workerData } from 'node:worker_threads';
import { config } from './config.js';
import { openReadOnly } from './db.js';
import { assembleSignals } from './signals.js';

if (!parentPort) throw new Error('Dashboard worker requires parent port');
const { allFactors } = workerData as { allFactors: boolean };
openReadOnly(config.dbPath, config.marketDbPath);
parentPort.postMessage(assembleSignals(Date.now(), allFactors));
