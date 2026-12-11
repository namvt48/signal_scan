import type { Logger } from './log.js';
import { apiLog, getRequestId, newRequestId, runWithRequestId, validatedRequestId } from './http-observability.js';
import express, { type Express } from 'express';
import { matchServiceToken } from './auth.js';
import { config } from './config.js';
import { openReadOnly } from './db.js';
import { installGracefulShutdown } from './http-lifecycle.js';
import { diagnosePublicExportNotFound, publicExportResource, type PublicExportNotFound, type PublicExportResult } from './public-export-route.js';
import { PublicExportSnapshotManager, type PublicExportSnapshot } from './public-export-snapshot.js';
import { PublicExportPool } from './public-export-pool.js';
const snapshotRefreshMs = boundedEnvironmentInteger('PUBLIC_EXPORT_SNAPSHOT_REFRESH_MS', 15_000, 1_000, 600_000);
const snapshotMaxAgeMs = Math.max(
  snapshotRefreshMs * 2,
  boundedEnvironmentInteger('PUBLIC_EXPORT_SNAPSHOT_MAX_AGE_MS', Math.max(60_000, snapshotRefreshMs * 3), 5_000, 3_600_000),
);
const snapshots = new PublicExportSnapshotManager(undefined, snapshotRefreshMs, snapshotMaxAgeMs);
let runtimePool: PublicExportPool | undefined;

export function createPublicExportApp(options: { token?: string; logger?: Logger; snapshot?: () => Promise<PublicExportSnapshot> } = {}): Express {
  const token = options.token ?? config.publicApiExportToken;
  const logger = options.logger ?? apiLog;
  const pool = !options.snapshot && process.env.PUBLIC_EXPORT_RUN === '1'
    ? new PublicExportPool({
      workers: boundedEnvironmentInteger('PUBLIC_EXPORT_WORKERS', 1, 1, 16),
      maxQueue: boundedEnvironmentInteger('PUBLIC_EXPORT_MAX_QUEUE', 64, 0, 1024),
      logger,
      onFatal: (error) => {
        logger.error('public_export_pool_fatal', { errorName: error.name });
        process.kill(process.pid, 'SIGTERM');
      },
    })
    : undefined;
  runtimePool = pool;
  const app = express();
  app.use((req, res, next) => {
    const requestId = validatedRequestId(req.headers['x-request-id']) ?? newRequestId();
    runWithRequestId(requestId, () => {
      res.setHeader('X-Request-ID', requestId);
      const started = performance.now();
      const route = req.path === '/api/internal/public-export' ? 'public_export' : req.path === '/healthz' ? 'health' : req.path === '/readyz' ? 'ready' : 'unmatched';
      let completion: Record<string, unknown> = {};
      let completed = false;
      const logCompletion = (event: 'complete' | 'client_disconnect') => {
        if (completed) return;
        completed = true;
        logger.info('public_export_request', {
          requestId, route, status: res.headersSent ? res.statusCode : null,
          durationMs: Math.round(performance.now() - started),
          responseBytes: res.getHeader('content-length') ?? null,
          event, ...completion,
        });
      };
      res.once('finish', () => logCompletion('complete'));
      res.once('close', () => { if (!res.writableFinished) logCompletion('client_disconnect'); });
      if (route === 'public_export') {
        const resource = req.query.resource;
        const limit = safeInteger(req.query.limit, 1, 200);
        const afterId = safeInteger(req.query.afterId, 0, Number.MAX_SAFE_INTEGER);
        completion = {
          resource: typeof resource === 'string' && Object.hasOwn(EXPORT_RESOURCES, resource) ? resource : 'unknown',
          ...(limit !== undefined ? { limit } : {}),
          ...(afterId !== undefined ? { afterId } : {}),
          ...(req.query.origin === 'fomo' || req.query.origin === 'main' ? { origin: req.query.origin } : {}),
        };
        const chain = req.query.chain;
        const ca = req.query.ca;
        if (typeof resource === 'string' && ['token', 'detail', 'fomoToken', 'balance', 'activity', 'description', 'descriptionHistory'].includes(resource) &&
            typeof chain === 'string' && typeof ca === 'string' && chain.length <= 20 && ca.length <= 128) {
          completion = { ...completion, chain, ca };
        }
      }
      res.locals.publicExportCompletion = completion;
      next();
    });
  });
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));
  app.get('/readyz', (_req, res) => {
    const ready = snapshots.isReady() && (pool === undefined || pool.isReady());
    res.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'unavailable' });
  });
  app.get('/api/internal/public-export', async (req, res) => {
    const authorization = req.headers.authorization;
    const provided = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!matchServiceToken(provided, token)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    let failureStage: 'snapshot_wait' | 'queue' | 'export' | 'serialize' = 'export';
    try {
      const exportStarted = performance.now();
      const query = req.query as Record<string, unknown>;
      let result: PublicExportResult;
      let diagnostic: PublicExportNotFound | undefined;
      if (pool) {
        const controller = new AbortController();
        const abort = () => controller.abort();
        const onClose = () => { if (!res.writableFinished) abort(); };
        const deadline = requestDeadline(req.headers['x-signal-scan-deadline']);
        req.once('aborted', abort);
        res.once('close', onClose);
        try {
          if (req.aborted || res.destroyed) abort();
          failureStage = 'snapshot_wait';
          const snapshot = await awaitBeforeDeadline(snapshots.getData(), controller.signal, deadline);
          failureStage = 'queue';
          const work = await pool.run(query, {
            snapshot, signal: controller.signal, deadline, requestId: getRequestId(),
          });
          result = work.result;
          diagnostic = work.diagnostic;
        } finally {
          req.removeListener('aborted', abort);
          res.removeListener('close', onClose);
        }
      } else {
        result = await publicExportResource(query, {
          readOnly: true,
          snapshot: options.snapshot ?? (() => snapshots.get()),
        });
      }
      const exportMs = Math.round(performance.now() - exportStarted);
      failureStage = 'serialize';
      for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
      const serializeStarted = performance.now();
      if (result.status === 404) {
        if (diagnostic) {
          Object.assign(res.locals.publicExportCompletion, diagnostic);
        } else {
          const { resource, chain, ca } = req.query;
          if (typeof resource === 'string' && ['token', 'detail', 'fomoToken', 'balance', 'activity'].includes(resource) &&
              typeof chain === 'string' && ['sol', 'base', 'bsc', 'robinhood', 'eth'].includes(chain) &&
              typeof ca === 'string' && ca.length > 0 && ca.length <= 128) {
            Object.assign(res.locals.publicExportCompletion, diagnosePublicExportNotFound(
              chain as 'sol' | 'base' | 'bsc' | 'robinhood' | 'eth', ca, resource,
            ));
          }
        }
      }
      res.status(result.status).json(result.body);
      Object.assign(res.locals.publicExportCompletion, { exportMs, serializationMs: Math.round(performance.now() - serializeStarted) });
      return;
    } catch (error) {
      if (req.aborted || res.destroyed || res.writableEnded) return;
      const errorMessage = error instanceof Error ? error.message : '';
      if (errorMessage === 'snapshot unavailable') failureStage = 'snapshot_wait';
      else if (errorMessage.includes('queue full')) failureStage = 'queue';
      logger.error('public_export_failed', {
        requestId: getRequestId(),
        errorStage: failureStage,
        errorName: error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'UnknownError',
      });
      res.status(503).json({ error: 'export unavailable' });
    }
  });
  return app;
}

const EXPORT_RESOURCES: Readonly<Record<string, true>> = {
  tokens: true, wallets: true, latestAlertId: true, alerts: true, token: true, detail: true, fomoToken: true,
  balance: true, activity: true, trades: true, fomoUsers: true, fomoTokens: true, fomoTokenStats: true,
  fomoTrades: true, fomoPositions: true, description: true, descriptionHistory: true,
};
function safeInteger(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : undefined;
}

function boundedEnvironmentInteger(name: string, fallback: number, min: number, max: number): number {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value)) throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}
function requestDeadline(value: string | string[] | undefined): number {
  const now = Date.now();
  const fallback = now + 9_000;
  if (typeof value !== 'string') return fallback;
  const forwarded = safeInteger(value, now + 1, Number.MAX_SAFE_INTEGER);
  return forwarded === undefined ? fallback : Math.min(fallback, forwarded);
}
function awaitBeforeDeadline<T>(pending: Promise<T>, signal: AbortSignal, deadline: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    };
    const onAbort = () => finish(() => reject(new Error('export request disconnected')));
    const timer = setTimeout(() => finish(() => reject(new Error('export request expired'))), Math.max(1, deadline - Date.now()));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    pending.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error instanceof Error ? error : new Error('snapshot unavailable'))),
    );
  });
}

if (process.env.PUBLIC_EXPORT_RUN === '1') {
  openReadOnly(config.dbPath, config.marketDbPath);
  const app = createPublicExportApp();
  snapshots.start();
  const server = app.listen(config.port, '0.0.0.0', () => console.log(`[public-export] read-only listener on ${config.port}`));
  installGracefulShutdown(server, {
    drainTimeoutMs: 10_000,
    onClose: async () => {
      await Promise.all([snapshots.stop(), runtimePool?.stop()]);
    },
  });
}
