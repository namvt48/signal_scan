import { randomUUID } from 'node:crypto';
import { apiLog, getRequestId } from './http-observability.js';
import { Worker } from 'node:worker_threads';
import type { PublicFomoToken, PublicToken } from './public-api-contract.js';

export interface PublicExportSnapshotData {
  generatedAt: number;
  tokens: PublicToken[];
  fomoTokens: PublicFomoToken[];
}

export interface PublicExportSnapshot extends PublicExportSnapshotData {
  findToken(chain: string, ca: string): PublicToken | undefined;
  findFomoToken(chain: string, ca: string): PublicFomoToken | undefined;
}

export function createPublicExportSnapshot(data: PublicExportSnapshotData): PublicExportSnapshot {
  const tokensByKey = new Map(data.tokens.map((token) => [`${token.chain}:${token.ca}`, token]));
  const fomoByKey = new Map(data.fomoTokens.map((token) => [`${token.chain}:${token.ca}`, token]));
  return {
    ...data,
    findToken: (chain, ca) => tokensByKey.get(`${chain}:${ca}`),
    findFomoToken: (chain, ca) => fomoByKey.get(`${chain}:${ca}`),
  };
}

type WorkerSnapshot = PublicExportSnapshotData;
export class PublicExportSnapshotManager {

  private current: { snapshot: WorkerSnapshot; view: PublicExportSnapshot } | null = null;
  private refreshBuildId: string | null = null;
  private refreshFlight: Promise<void> | null = null;
  private worker: Worker | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly workerUrl = new URL(import.meta.url.endsWith('.ts') ? './public-export-snapshot-worker.ts' : './public-export-snapshot-worker.js', import.meta.url),
    private readonly refreshMs = 15_000,
    private readonly maxAgeMs = 60_000,
    private readonly timeoutMs = 55_000,
    private readonly now: () => number = Date.now,
  ) {
    if (![refreshMs, maxAgeMs, timeoutMs].every((value) => Number.isSafeInteger(value) && value > 0)) {
      throw new RangeError('snapshot timing bounds must be positive integers');
    }
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => { void this.refresh().catch(() => undefined); }, this.refreshMs);
    this.timer.unref();
    void this.refresh().catch(() => undefined);
  }

  async get(): Promise<PublicExportSnapshot> {
    if (this.stopped) throw new Error('snapshot manager stopped');
    this.start();
    if (!this.isReady()) {
      const waitStartedAt = performance.now();
      const refresh = this.refresh();
      const buildId = this.refreshBuildId ?? 'unknown';
      try {
        await refresh;
        apiLog.info('[public-export] snapshot_wait_complete', {
          buildId,
          requestId: getRequestId() ?? 'background',
          waitDurationMs: Math.round(performance.now() - waitStartedAt),
          snapshotAgeMs: this.current ? Math.max(0, this.now() - this.current.snapshot.generatedAt) : null,
        });
      } catch {
        apiLog.warn('[public-export] snapshot_wait_failed', {
          buildId,
          requestId: getRequestId() ?? 'background',
          waitDurationMs: Math.round(performance.now() - waitStartedAt),
          snapshotAgeMs: this.current ? Math.max(0, this.now() - this.current.snapshot.generatedAt) : null,
          failure: 'refresh_unavailable',
        });
        throw new Error('snapshot unavailable');
      }
    }
    const cached = this.current;
    if (!cached || !this.isReady()) throw new Error('snapshot unavailable');
    return cached.view;
  }

  async getData(): Promise<PublicExportSnapshotData> {
    await this.get();
    const current = this.current;
    if (!current || !this.isReady()) throw new Error('snapshot unavailable');
    return current.snapshot;
  }

  isReady(): boolean {
    return !this.stopped && this.current !== null && this.now() - this.current.snapshot.generatedAt < this.maxAgeMs;
  }

  refresh(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('snapshot manager stopped'));
    if (this.refreshFlight) return this.refreshFlight;
    this.refreshBuildId = randomUUID();
    const promise = this.loadSnapshot(this.refreshBuildId);
    this.refreshFlight = promise.finally(() => { this.refreshFlight = null; });
    return this.refreshFlight;
  }

  private loadSnapshot(buildId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      const worker = new Worker(this.workerUrl, { resourceLimits: { maxOldGenerationSizeMb: 384 } });
      this.worker = worker;
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          const errorKind = error.message === 'snapshot refresh timed out'
            ? 'timeout'
            : error.message === 'snapshot refresh returned invalid or expired data'
              ? 'invalid_or_expired'
              : error.message.startsWith('snapshot worker exited before delivery')
                ? 'worker_exit'
                : 'worker_error';
          apiLog.warn('[public-export] snapshot_refresh_failed', {
            buildId,
            requestId: getRequestId() ?? 'background',
            durationMs: Math.round(performance.now() - startedAt),
            snapshotAgeMs: this.current ? Math.max(0, this.now() - this.current.snapshot.generatedAt) : null,
            errorKind,
            errorName: error.name,
          });
        }
        void worker.terminate().then(() => {
          if (this.worker === worker) this.worker = null;
          if (error) reject(error); else resolve();
        }, reject);
      };
      const timer = setTimeout(() => finish(new Error('snapshot refresh timed out')), this.timeoutMs);
      worker.once('message', (value: unknown) => {
        if (settled) return;
        if (!validSnapshot(value) || value.generatedAt > this.now() || this.now() - value.generatedAt >= this.maxAgeMs) {
          finish(new Error('snapshot refresh returned invalid or expired data'));
          return;
        }
        this.current = { snapshot: value, view: createPublicExportSnapshot(value) };
        apiLog.info('[public-export] snapshot_refresh_complete', {
          buildId,
          requestId: getRequestId() ?? 'background',
          durationMs: Math.round(performance.now() - startedAt),
          snapshotAgeMs: Math.max(0, this.now() - value.generatedAt),
          tokenCount: value.tokens.length,
          fomoTokenCount: value.fomoTokens.length,
        });
        finish();
      });
      worker.once('error', (error) => finish(error));
      worker.once('exit', (code) => finish(new Error(`snapshot worker exited before delivery (${code})`)));
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer ?? undefined);
    this.timer = null;
    if (this.worker) await this.worker.terminate();
    await this.refreshFlight?.catch(() => undefined);
  }
}

function validSnapshot(value: unknown): value is WorkerSnapshot {
  if (value === null || typeof value !== 'object') return false;
  const snapshot = value as Partial<WorkerSnapshot>;
  const validTokens = (tokens: unknown): tokens is PublicToken[] => Array.isArray(tokens) && tokens.every(
    (token: unknown) => token !== null && typeof token === 'object' &&
      typeof (token as PublicToken).chain === 'string' && typeof (token as PublicToken).ca === 'string',
  );
  return Number.isSafeInteger(snapshot.generatedAt) && (snapshot.generatedAt ?? 0) > 0 &&
    validTokens(snapshot.tokens) && validTokens(snapshot.fomoTokens);
}
