import type { Request, Response } from 'express';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config.js';
import { getCaExportCache } from './ca-export-cache.js';

const WINDOW_MS = positiveInteger(process.env.CA_EXPORT_QUOTA_WINDOW_MS, 60_000);
const LIMIT = positiveInteger(process.env.CA_EXPORT_QUOTA_LIMIT, 1);

function positiveInteger(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function exportDirectory(): string {
  return process.env.CA_EXPORT_DIR || join(dirname(config.dbPath), 'ca-exports');
}

function quotaDb(): Database.Database {
  const directory = exportDirectory();
  mkdirSync(directory, { recursive: true });
  const db = new Database(join(directory, 'quota.sqlite'));
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS stream_quota_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    started_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_stream_quota_events_lookup ON stream_quota_events(email, started_at);`);
  return db;
}

let quota: Database.Database | null = null;
function reserveStream(email: string, now: number): { allowed: true } | { allowed: false; retryAfter: number } {
  const db = (quota ??= quotaDb());
  return db.transaction(() => {
    const normalized = email.trim().toLowerCase();
    db.prepare('DELETE FROM stream_quota_events WHERE started_at <= ?').run(now - WINDOW_MS);
    const rows = db.prepare('SELECT started_at FROM stream_quota_events WHERE email = ? ORDER BY started_at')
      .all(normalized) as { started_at: number }[];
    if (rows.length >= LIMIT) {
      return { allowed: false as const, retryAfter: Math.max(1, Math.ceil((rows[0].started_at + WINDOW_MS - now) / 1000)) };
    }
    db.prepare('INSERT INTO stream_quota_events(email, started_at) VALUES (?, ?)').run(normalized, now);
    return { allowed: true as const };
  }).immediate();
}

function preparing(res: Response, refreshMs: number): void {
  res.setHeader('Retry-After', String(Math.max(1, Math.min(5, Math.ceil(refreshMs / 1000)))));
  res.status(202).json({ status: 'preparing' });
}

export function caExportRoute(req: Request, res: Response): void {
  res.setHeader('Cache-Control', 'private, no-store');
  const cache = getCaExportCache();
  cache.start();
  const version = cache.latest();
  if (!version) {
    preparing(res, cache.refreshMs);
    return;
  }
  res.setHeader('X-Export-CA-Count', String(version.caCount));
  res.setHeader('X-Export-Snapshot-At', new Date(version.capturedAt).toISOString());
  res.setHeader('ETag', version.etag);
  if (req.method === 'HEAD') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="cas.csv"');
    res.setHeader('Content-Length', String(version.bytes));
    res.status(200).end();
    return;
  }
  const email = req.principal?.email;
  if (!email) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }
  const stream = cache.open(version);
  const quota = reserveStream(email, Date.now());
  if (!quota.allowed) {
    stream.destroy();
    res.setHeader('Retry-After', String(quota.retryAfter));
    res.status(429).json({ error: 'rate_limited' });
    return;
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="cas.csv"');
  res.setHeader('Content-Length', String(version.bytes));
  res.once('close', () => stream.destroy());
  stream.on('error', () => {
    if (!res.headersSent) res.status(503).end();
    else res.destroy();
  });
  stream.pipe(res);
}
