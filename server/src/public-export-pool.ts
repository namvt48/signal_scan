import { Worker } from 'node:worker_threads';
import { apiLog } from './http-observability.js';
import type { Logger } from './log.js';
import type { PublicExportResult, PublicExportNotFound } from './public-export-route.js';
import type { PublicExportSnapshotData } from './public-export-snapshot.js';

export interface ExportWorkResult {
  result: PublicExportResult;
  diagnostic?: PublicExportNotFound;
}
interface Work {
  id: number;
  query: Record<string, unknown>;
  snapshot: PublicExportSnapshotData;
  requestId?: string;
  deadline: number;
  queuedAt: number;
  startedAt?: number;
  resolve: (value: ExportWorkResult) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  settled: boolean;
}
interface Slot {
  worker: Worker;
  ready: boolean;
  retiring: boolean;
  snapshot?: PublicExportSnapshotData;
  work?: Work;
  retirement?: Promise<void>;
  startupTimer: NodeJS.Timeout;
}
export interface ExportPoolOptions {
  workers?: number;
  maxQueue?: number;
  workerUrl?: URL;
  logger?: Logger;
  onFatal?: (error: Error) => void;
}

const DIAGNOSTIC_CHAINS: Readonly<Record<string, true>> = { sol: true, base: true, bsc: true, robinhood: true, eth: true };
const DIAGNOSTIC_RESOURCES: Readonly<Record<string, true>> = { token: true, detail: true, fomoToken: true, balance: true, activity: true };

function validDiagnostic(value: unknown): value is PublicExportNotFound | undefined {
  if (value === undefined) return true;
  if (typeof value !== 'object' || value === null) return false;
  const reason = Reflect.get(value, 'reason');
  const resource = Reflect.get(value, 'resource');
  const chain = Reflect.get(value, 'chain');
  const ca = Reflect.get(value, 'ca');
  const missingFields = Reflect.get(value, 'missingFields');
  return typeof resource === 'string' && Object.hasOwn(DIAGNOSTIC_RESOURCES, resource) &&
    typeof chain === 'string' && Object.hasOwn(DIAGNOSTIC_CHAINS, chain) &&
    typeof ca === 'string' && ca.length <= 128 &&
    (reason === 'untracked' || reason === 'incomplete' || reason === 'stale') &&
    (missingFields === undefined || (Array.isArray(missingFields) &&
      missingFields.length <= 32 && missingFields.every((field) => typeof field === 'string' && field.length <= 64)));
}

/** One HTTP dispatcher, bounded read-only query threads, and one independent snapshot builder. */
export class PublicExportPool {
  private readonly slots = new Set<Slot>();
  private readonly queue: Work[] = [];
  private readonly crashes: number[] = [];
  private readonly count: number;
  private readonly maxQueue: number;
  private readonly logger: Logger;
  private readonly workerUrl: URL;
  private nextId = 0;
  private stopped = false;
  private fatal = false;
  private stopPromise: Promise<void> | undefined;

  constructor(private readonly options: ExportPoolOptions = {}) {
    this.count = options.workers ?? 1;
    this.maxQueue = options.maxQueue ?? 64;
    if (!Number.isSafeInteger(this.count) || this.count < 1 || this.count > 16 ||
        !Number.isSafeInteger(this.maxQueue) || this.maxQueue < 0 || this.maxQueue > 1024) {
      throw new RangeError('export workers must be 1..16 and maxQueue must be 0..1024');
    }
    this.logger = options.logger ?? apiLog;
    this.workerUrl = options.workerUrl ?? new URL(import.meta.url.endsWith('.ts') ? './public-export-request-worker.ts' : './public-export-request-worker.js', import.meta.url);
    for (let i = 0; i < this.count; i++) this.spawn();
  }

  isReady(): boolean {
    return !this.stopped && !this.fatal && this.slots.size === this.count &&
      [...this.slots].every((slot) => slot.ready && !slot.retiring);
  }

  run(query: Record<string, unknown>, options: {
    snapshot: PublicExportSnapshotData; signal: AbortSignal; deadline: number; requestId?: string;
  }): Promise<ExportWorkResult> {
    if (this.stopped || this.fatal) return Promise.reject(new Error('export pool stopped'));
    if (options.signal.aborted || options.deadline <= Date.now()) return Promise.reject(new Error('export request expired'));
    const idle = [...this.slots].find((slot) => slot.ready && !slot.retiring && !slot.work);
    if (!idle && this.queue.length >= this.maxQueue) {
      this.logger.warn('public_export_rejected', { requestId: options.requestId, reason: 'queue_full', queueDepth: this.queue.length });
      return Promise.reject(new Error('export queue full'));
    }
    return new Promise((resolve, reject) => {
      const work: Work = { id: ++this.nextId, query, snapshot: options.snapshot, requestId: options.requestId,
        deadline: options.deadline, queuedAt: performance.now(), resolve, reject, cleanup: () => {}, settled: false };
      const cancel = () => this.cancel(work, options.signal.aborted ? 'disconnect' : 'deadline');
      const timer = setTimeout(cancel, Math.max(1, options.deadline - Date.now()));
      options.signal.addEventListener('abort', cancel, { once: true });
      work.cleanup = () => { clearTimeout(timer); options.signal.removeEventListener('abort', cancel); };
      if (options.signal.aborted) { cancel(); return; }
      if (idle) this.dispatch(idle, work); else this.queue.push(work);
    });
  }

  private spawn(): void {
    if (this.stopped) return;
    const worker = new Worker(this.workerUrl, { resourceLimits: { maxOldGenerationSizeMb: 384 } });
    const slot: Slot = { worker, ready: false, retiring: false,
      startupTimer: setTimeout(() => { void this.retire(slot, false); }, 10_000) };
    this.slots.add(slot);
    worker.on('message', (message: unknown) => this.receive(slot, message));
    worker.once('error', (error) => {
      this.logger.error('public_export_worker_error', {
        errorName: error.name,
        errorMessage: error.message.slice(0, 160),
      });
      void this.retire(slot, false);
    });
    worker.once('exit', (code) => {
      if (!slot.retiring) {
        this.logger.error('public_export_worker_unexpected_exit', { exitCode: code });
        void this.retire(slot, false);
      }
    });
  }

  private receive(slot: Slot, message: unknown): void {
    if (slot.retiring || this.stopped) return;
    if (typeof message !== 'object' || message === null) { void this.retire(slot, false); return; }
    const type = Reflect.get(message, 'type');
    if (type === 'ready' && !slot.ready) {
      clearTimeout(slot.startupTimer);
      slot.ready = true;
      this.drain();
      return;
    }
    const work = slot.work;
    if (!work || Reflect.get(message, 'id') !== work.id) { void this.retire(slot, false); return; }
    if (type === 'error') {
      slot.work = undefined;
      this.finish(work, new Error('export worker failed'));
    } else if (type === 'result') {
      const result = Reflect.get(message, 'result');
      const status = typeof result === 'object' && result !== null ? Reflect.get(result, 'status') : undefined;
      const diagnostic: unknown = Reflect.get(message, 'diagnostic');
      if (typeof result !== 'object' || result === null || typeof status !== 'number' ||
          !Number.isInteger(status) || status < 100 || status > 599 || !Object.hasOwn(result, 'body') ||
          !validDiagnostic(diagnostic)) {
        void this.retire(slot, false);
        return;
      }
      slot.work = undefined;
      this.finish(work, undefined, { result: result as PublicExportResult, diagnostic });
    } else { void this.retire(slot, false); return; }
    this.drain();
  }

  private dispatch(slot: Slot, work: Work): void {
    if (work.settled) return;
    if (work.deadline <= Date.now()) { this.finish(work, new Error('export request expired')); return; }
    slot.work = work;
    work.startedAt = performance.now();
    try {
      if (slot.snapshot !== work.snapshot) {
        slot.worker.postMessage({ type: 'snapshot', data: work.snapshot });
        slot.snapshot = work.snapshot;
      }
      slot.worker.postMessage({ type: 'work', id: work.id, query: work.query, deadline: work.deadline, requestId: work.requestId });
    } catch { void this.retire(slot, false); }
  }

  private drain(): void {
    for (const slot of this.slots) {
      if (!slot.ready || slot.retiring || slot.work) continue;
      let work: Work | undefined;
      while ((work = this.queue.shift())) {
        if (work.settled) continue;
        if (work.deadline <= Date.now()) { this.finish(work, new Error('export request expired')); continue; }
        this.dispatch(slot, work);
        break;
      }
    }
  }

  private cancel(work: Work, reason: 'disconnect' | 'deadline'): void {
    if (work.settled) return;
    const index = this.queue.indexOf(work);
    if (index >= 0) this.queue.splice(index, 1);
    this.finish(work, new Error(`export request ${reason}`));
    const slot = [...this.slots].find((item) => item.work === work);
    if (slot) void this.retire(slot, true);
  }

  private finish(work: Work, error?: Error, value?: ExportWorkResult): void {
    if (work.settled) return;
    work.settled = true;
    work.cleanup();
    const endedAt = performance.now();
    this.logger.info('public_export_work', { requestId: work.requestId,
      outcome: error ? error.message : 'success', queueWaitMs: Math.round((work.startedAt ?? endedAt) - work.queuedAt),
      executionMs: work.startedAt === undefined ? 0 : Math.round(endedAt - work.startedAt),
      snapshotAgeMs: work.snapshot ? Math.max(0, Date.now() - work.snapshot.generatedAt) : null,
      queueDepth: this.queue.length, activeWorkers: [...this.slots].filter((slot) => slot.work && !slot.retiring).length,
      workerCount: this.count });
    if (error) { work.reject(error); return; }
    if (value) { work.resolve(value); return; }
    work.reject(new Error('export worker returned no result'));
  }

  private retire(slot: Slot, expected: boolean): Promise<void> {
    if (slot.retirement) return slot.retirement;
    slot.retiring = true;
    slot.ready = false;
    clearTimeout(slot.startupTimer);
    if (slot.work) this.finish(slot.work, new Error('export worker unavailable'));
    slot.retirement = (async () => {
      try {
        await slot.worker.terminate();
      } catch (error) {
        this.logger.warn('public_export_worker_terminate_failed', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      } finally {
        this.slots.delete(slot);
        if (!this.stopped && !expected) {
          const now = Date.now();
          this.crashes.push(now);
          while (this.crashes.length && this.crashes[0] < now - 30_000) this.crashes.shift();
          this.logger.error('public_export_worker_exit', { crashesInWindow: this.crashes.length });
          if (this.crashes.length >= 5 && !this.fatal) {
            this.fatal = true;
            this.options.onFatal?.(new Error('export workers repeatedly failed'));
            void this.stop();
          }
        }
        if (!this.stopped) { this.spawn(); this.drain(); }
      }
    })();
    return slot.retirement;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    for (const work of this.queue.splice(0)) this.finish(work, new Error('export pool stopped'));
    this.stopPromise = Promise.all([...this.slots].map((slot) => this.retire(slot, true))).then(() => undefined);
    return this.stopPromise;
  }

}
