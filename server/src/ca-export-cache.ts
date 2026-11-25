import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { config } from './config.js';
import { log } from './log.js';

export interface CaExportVersion {
  file: string;
  caCount: number;
  capturedAt: number;
  builtAt: number;
  bytes: number;
  etag: string;
}
interface Manifest { latest: CaExportVersion | null; daily: CaExportVersion[] }
const DEFAULT_REFRESH_MS = 5 * 60_000;
const DEFAULT_MAX_AGE_MS = 15 * 60_000;
const RETENTION_MS = 48 * 60 * 60_000;
const WORKER_TIMEOUT_MS = 15 * 60_000;

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return `"${hash.digest('hex')}"`;
}

function utcDayStart(time: number): number {
  const date = new Date(time);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export class CaExportCache {
  readonly directory: string;
  readonly manifestPath: string;
  readonly refreshMs: number;
  readonly maxAgeMs: number;
  private readonly workerUrl: string | URL;
  private readonly leaseDb: Database.Database;
  private timer: NodeJS.Timeout | undefined;
  private midnightTimer: NodeJS.Timeout | undefined;
  private running: Worker | null = null;
  private activeBuild: Promise<void> | null = null;
  private closed = false;
  private current: Manifest = { latest: null, daily: [] };

  constructor(options: { directory?: string; refreshMs?: number; maxAgeMs?: number; workerPath?: string | URL } = {}) {
    this.directory = options.directory || process.env.CA_EXPORT_DIR || join(config.dbPath === ':memory:' ? process.cwd() : dirname(config.dbPath), 'ca-exports');
    this.manifestPath = join(this.directory, 'manifest.json');
    this.refreshMs = options.refreshMs ?? (Number(process.env.CA_EXPORT_REFRESH_MS) || DEFAULT_REFRESH_MS);
    this.maxAgeMs = options.maxAgeMs ?? (Number(process.env.CA_EXPORT_MAX_AGE_MS) || DEFAULT_MAX_AGE_MS);
    this.workerUrl = options.workerPath ?? new URL(
      import.meta.url.endsWith('.ts') ? './ca-export-worker.ts' : './ca-export-worker.js',
      import.meta.url,
    );
    if (![this.refreshMs, this.maxAgeMs].every((value) => Number.isSafeInteger(value) && value > 0)) {
      throw new RangeError('CA export refresh and max-age intervals must be positive integers');
    }
    mkdirSync(this.directory, { recursive: true });
    this.leaseDb = new Database(join(this.directory, 'build-lock.sqlite'));
    this.leaseDb.pragma('busy_timeout = 25');
    this.leaseDb.pragma('journal_mode = WAL');
    this.load();
  }

  private load(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.manifestPath, 'utf8')) as Manifest;
      const valid = (version: CaExportVersion | null): version is CaExportVersion =>
        version !== null && basename(version.file) === version.file &&
        Number.isSafeInteger(version.caCount) && version.caCount >= 0 &&
        Number.isFinite(version.capturedAt) && Number.isFinite(version.builtAt) &&
        Number.isSafeInteger(version.bytes) && version.bytes > 0 &&
        typeof version.etag === 'string' && statSync(join(this.directory, version.file)).isFile();
      this.current = {
        latest: valid(parsed.latest) ? parsed.latest : null,
        daily: Array.isArray(parsed.daily) ? parsed.daily.filter(valid) : [],
      };
    } catch {
      this.current = { latest: null, daily: [] };
    }
  }

  latest(now = Date.now()): CaExportVersion | null {
    this.load();
    const version = this.current.latest;
    return version && now >= version.capturedAt && now - version.capturedAt <= this.maxAgeMs
      ? version
      : null;
  }

  private refreshDue(now = Date.now()): Promise<void> {
    this.load();
    const day = utcDayStart(now);
    const dailyMissing = !this.current.daily.some((version) => utcDayStart(version.capturedAt) === day);
    return this.refresh(now, dailyMissing);
  }

  start(): Promise<void> {
    if (this.timer || this.closed) return Promise.resolve();
    const initialRefresh = this.refreshDue();
    void initialRefresh.catch((error: unknown) => log.warn('[ca-export] refresh failed', error));
    this.timer = setInterval(() => {
      void this.refreshDue().catch((error: unknown) => log.warn('[ca-export] refresh failed', error));
    }, this.refreshMs);
    this.timer.unref();
    this.scheduleMidnight();
    return initialRefresh;
  }

  private scheduleMidnight(): void {
    if (this.closed) return;
    const now = Date.now();
    const tomorrow = new Date(utcDayStart(now) + 24 * 60 * 60_000);
    this.midnightTimer = setTimeout(() => {
      void this.refreshDue().catch((error: unknown) => log.warn('[ca-export] daily snapshot failed', error));
      this.scheduleMidnight();
    }, Math.max(1, tomorrow.getTime() - now));
    this.midnightTimer.unref();
  }

  refresh(now = Date.now(), daily = false): Promise<void> {
    if (this.closed) return Promise.reject(new Error('CA export cache is stopped'));
    if (daily) {
      this.load();
      if (this.current.daily.some((version) => utcDayStart(version.capturedAt) === utcDayStart(now))) return Promise.resolve();
    }
    if (this.running) {
      if (daily) this.retryDaily();
      return this.activeBuild ?? Promise.resolve();
    }
    try { this.leaseDb.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      if (daily) this.retryDaily();
      if (error instanceof Error && 'code' in error && String(error.code).startsWith('SQLITE_BUSY')) return Promise.resolve();
      return Promise.reject(error);
    }

    const versionId = `${now}-${process.pid}-${randomUUID()}`;
    const temporary = join(this.directory, `${versionId}.tmp`);
    const finalFile = `${versionId}.csv`;
    let worker: Worker;
    try {
      worker = new Worker(this.workerUrl, { workerData: { temporary } });
    } catch (error) {
      this.leaseDb.exec('ROLLBACK');
      return Promise.reject(error);
    }
    this.running = worker;
    const build = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        void worker.terminate().then(() => finish(new Error('CA export worker timed out')));
      }, WORKER_TIMEOUT_MS);
      const finish = async (error?: Error, caCount?: number, capturedAt?: number): Promise<void> => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (this.running === worker) this.running = null;
        try {
          if (this.closed) {
            rmSync(temporary, { force: true });
            reject(error ?? new Error('CA export cache stopped'));
          } else if (error || caCount === undefined || capturedAt === undefined || !Number.isFinite(capturedAt)) {
            rmSync(temporary, { force: true });
            reject(error ?? new Error('CA export worker produced no result'));
            if (daily) this.retryDaily();
          } else {
            await publish(caCount, capturedAt);
            resolve();
          }
        } catch (failure) {
          reject(failure);
          if (daily) this.retryDaily();
        } finally {
          try { this.leaseDb.exec('COMMIT'); }
          catch (error) { log.error('[ca-export] build lease release failed', error); }
        }
      };
      const publish = async (caCount: number, capturedAt: number): Promise<void> => {
        let finalPath: string | null = null;
        let dailyPath: string | null = null;
        let manifestPublished = false;
        try {
          const etag = await hashFile(temporary);
          const bytes = statSync(temporary).size;
          if (bytes === 0) throw new Error('CA export worker produced an empty CSV');
          finalPath = join(this.directory, finalFile);
          renameSync(temporary, finalPath);
          const version: CaExportVersion = { file: finalFile, caCount, capturedAt, builtAt: Date.now(), bytes, etag };
          this.load();
          const retainedDaily = this.current.daily.filter((item) => item.capturedAt >= Date.now() - RETENTION_MS);
          if (daily && !retainedDaily.some((item) => utcDayStart(item.capturedAt) === utcDayStart(capturedAt))) {
            const dailyName = `daily-${new Date(capturedAt).toISOString().slice(0, 10)}-${versionId}.csv`;
            dailyPath = join(this.directory, dailyName);
            linkSync(finalPath, dailyPath);
            retainedDaily.push({ ...version, file: dailyName });
          }
          const manifest: Manifest = { latest: version, daily: retainedDaily };
          const manifestTemp = `${this.manifestPath}.${process.pid}.tmp`;
          writeFileSync(manifestTemp, JSON.stringify(manifest), { mode: 0o600 });
          renameSync(manifestTemp, this.manifestPath);
          manifestPublished = true;
          const oldFiles = [this.current.latest, ...this.current.daily];
          this.current = manifest;
          const keep = new Set([version.file, ...retainedDaily.map((item) => item.file)]);
          for (const old of oldFiles) {
            if (old && !keep.has(old.file)) {
              try { rmSync(join(this.directory, old.file), { force: true }); }
              catch (error) { log.warn('[ca-export] stale snapshot cleanup failed', error); }
            }
          }
        } catch (error) {
          if (!manifestPublished) {
            if (finalPath) rmSync(finalPath, { force: true });
            if (dailyPath) rmSync(dailyPath, { force: true });
            rmSync(temporary, { force: true });
          }
          throw error;
        }
      };
      worker.on('message', (message: { caCount?: number; capturedAt?: number; error?: string }) => {
        if (message.error) void finish(new Error(message.error));
        else void finish(undefined, message.caCount, message.capturedAt);
      });
      worker.once('error', (error) => { void finish(error); });
      worker.once('exit', (code) => {
        if (!settled) void finish(new Error(`CA export worker exited with code ${code}`));
      });
    });
    this.activeBuild = build;
    void build.finally(() => {
      if (this.activeBuild === build) this.activeBuild = null;
    }).catch(() => undefined);
    return build;
  }

  private retryDaily(): void {
    const timer = setTimeout(() => {
      void this.refresh(Date.now(), true).catch((error: unknown) => log.warn('[ca-export] daily retry failed', error));
    }, 30_000);
    timer.unref();
  }

  open(version: CaExportVersion) {
    if (basename(version.file) !== version.file) throw new Error('Invalid CA export version path');
    const path = join(this.directory, version.file);
    return createReadStream(path, { fd: openSync(path, 'r'), autoClose: true });
  }

  async stop(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.midnightTimer);
    this.timer = undefined;
    this.midnightTimer = undefined;
    if (this.running) await this.running.terminate();
    await this.activeBuild?.catch(() => undefined);
    if (this.leaseDb.open) this.leaseDb.close();
    this.running = null;
  }
}

let singleton: CaExportCache | null = null;

export function getCaExportCache(): CaExportCache { return (singleton ??= new CaExportCache()); }
export async function stopCaExportCache(): Promise<void> {
  if (singleton) await singleton.stop();
  singleton = null;
}
