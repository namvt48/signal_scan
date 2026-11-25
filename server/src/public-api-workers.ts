import cluster, { type Worker } from 'node:cluster';
import { availableParallelism } from 'node:os';

const MAX_WORKERS = 16;
const RESTART_DELAY_MS = 250;
const RESTART_WINDOW_MS = 30_000;
const MAX_CRASHES = 5;
const SHUTDOWN_TIMEOUT_MS = 10_000;

export type PublicApiWorkerStarter = () => void;

/** Start the public API once locally, or supervise shared-port cluster workers. */
export function runPublicApiWorkers(startWorker: PublicApiWorkerStarter): void {
  const requested = Number(process.env.PUBLIC_API_WORKERS ?? '1');
  if (!Number.isInteger(requested) || requested < 1 || requested > MAX_WORKERS) {
    throw new RangeError(`PUBLIC_API_WORKERS must be an integer from 1 to ${MAX_WORKERS}`);
  }
  const count = Math.min(requested, availableParallelism());
  if (count === 1) {
    startWorker();
    return;
  }
  if (cluster.isWorker) {
    startWorker();
    return;
  }
  if (!cluster.isPrimary) throw new Error('Public API cluster role is unsupported');

  const workers = new Set<Worker>();
  const crashes: number[] = [];
  let shuttingDown = false;
  let restartTimer: NodeJS.Timeout | undefined;
  let shutdownTimer: NodeJS.Timeout | undefined;
  let exitCode = 0;

  const fork = () => {
    if (!shuttingDown) workers.add(cluster.fork());
  };
  const stop = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    process.exitCode = exitCode;
    shuttingDown = true;
    clearTimeout(restartTimer);
    for (const worker of workers) worker.process.kill(signal);
    shutdownTimer = setTimeout(() => {
      for (const worker of workers) if (!worker.isDead()) worker.process.kill('SIGKILL');
    }, SHUTDOWN_TIMEOUT_MS);
    shutdownTimer.unref();
  };

  cluster.on('exit', (worker) => {
    workers.delete(worker);
    if (shuttingDown) {
      if (workers.size === 0) {
        clearTimeout(shutdownTimer);
        process.exit(exitCode);
      }
      return;
    }
    const now = Date.now();
    crashes.push(now);
    while (crashes.length && crashes[0] < now - RESTART_WINDOW_MS) crashes.shift();
    if (crashes.length >= MAX_CRASHES) {
      exitCode = 1;
      stop('SIGTERM');
      return;
    }
    if (restartTimer === undefined) {
      restartTimer = setTimeout(() => {
        restartTimer = undefined;
        for (let i = workers.size; i < count; i++) fork();
      }, RESTART_DELAY_MS);
    }
  });
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  for (let i = 0; i < count; i++) fork();
}
