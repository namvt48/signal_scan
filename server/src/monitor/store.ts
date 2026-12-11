import type { RpcKeyInventory } from './rpc-key-inventory.js';
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AlertMetricObservation } from '../alert-feed.js';
import { DEFAULT_TELEGRAM_ALERT_RULES, type TelegramAlertRules } from '../telegram-alert-settings.js';
import type { TelegramAlert } from './telegram.js';
import type {
  FomoApiSample,
  FomoProdHealthStatus,
  HistorySeries,
  MetricSample,
  MonitorSnapshot,
  ServiceSample,
  SolanaFwBucket,
  SolanaFwRunSample,
  SolanaFwStats,
  SolanaRpcEndpointStatus,
} from './types.js';


interface MetricRow {
  provider: string;
  metric_key: string;
  label: string;
  unit: string;
  used: number | null;
  delta: number;
  remaining: number | null;
  limit_value: number | null;
  threshold: number | null;
  status: MetricSample['status'];
  source: string;
  updated_at: string | null;
  ts: number;
}

interface ServiceRow {
  id: string;
  name: string;
  scope: string;
  status: ServiceSample['status'];
  checked_at: string | null;
  latency_ms: number | null;
  detail: string | null;
  ts: number;
}

interface FomoApiSampleRow extends FomoApiSample {
  ts: number;
}

interface UsageRow {
  provider: string;
  metric_key: string;
  label: string;
  unit: string;
  amount: number;
}

interface PendingTelegramAlert {
  alertId: string;
  attempts: number;
  sentParts: number;
  deliveryMode: 'photo' | 'text';
  payload: TelegramAlert;
}

interface AlertBaseline {
  value: number;
  first_value: number | null;
  first_at: number | null;
}

// Legacy rolling values cannot identify the original sample. An older, dated
// producer anchor can repair a first point established locally after migration.
function firstAlertPoint(obs: AlertMetricObservation, prior?: AlertBaseline) {
  const fw = obs.metric === 'fresh';
  if (!fw && obs.metric !== 't100') return undefined;
  const fromFeed = fw ? obs.snapshot.freshFirst : obs.snapshot.t100First;
  const fromFeedAt = obs.snapshot.firstObservedAt ?? obs.responseAt;
  if (typeof fromFeed === 'number' && Number.isFinite(fromFeed) && (fw ? fromFeed >= 0 : fromFeed > 0)
      && (prior?.first_at == null || fromFeedAt < prior.first_at)) {
    return { value: fromFeed, at: fromFeedAt };
  }
  if (prior?.first_value != null && prior.first_at != null) return { value: prior.first_value, at: prior.first_at };
  return (fw ? obs.value >= 0 : obs.value > 0) ? { value: obs.value, at: obs.responseAt } : undefined;
}

/** Exact fraction of a finite number's serialized decimal, including scientific notation. */
function decimalFraction(value: number): [bigint, bigint] {
  const [mantissa, exponent] = String(value).split('e');
  const [whole, decimals = ''] = mantissa!.split('.');
  const n = BigInt(whole + decimals);
  const scale = decimals.length - Number(exponent ?? 0);
  return scale <= 0 ? [n * 10n ** BigInt(-scale), 1n] : [n, 10n ** BigInt(scale)];
}

function exceedsGrowth(current: number, first: number, pct: number): boolean {
  if (current <= first) return false;
  if (first === 0 || pct === 0) return true;
  // Compare 100 * current > first * (100 + pct) without rounding equality into an alert.
  const [c, cd] = decimalFraction(current), [f, fd] = decimalFraction(first), [p, pd] = decimalFraction(pct);
  return 100n * c * fd * pd > f * (100n * pd + p) * cd;
}

export class MonitorStore {
  private readonly db: Database.Database;
  private lastPrunedAt = 0;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS metric_samples (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        provider TEXT NOT NULL,
        metric_key TEXT NOT NULL,
        label TEXT NOT NULL,
        unit TEXT NOT NULL,
        used REAL,
        delta REAL NOT NULL,
        remaining REAL,
        limit_value REAL,
        threshold REAL,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS metric_samples_time ON metric_samples(ts);
      CREATE INDEX IF NOT EXISTS metric_samples_key_time ON metric_samples(provider, metric_key, ts DESC, id DESC);
      CREATE TABLE IF NOT EXISTS service_samples (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        service_id TEXT NOT NULL,
        name TEXT NOT NULL,
        scope TEXT NOT NULL,
        status TEXT NOT NULL,
        checked_at TEXT,
        latency_ms REAL,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS service_samples_key_time ON service_samples(service_id, ts DESC, id DESC);
      CREATE TABLE IF NOT EXISTS notification_state (
        state_key TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        sent_at INTEGER,
        last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS alert_cursors (
        source TEXT PRIMARY KEY,
        observation_id INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS alert_baselines (
        source TEXT NOT NULL,
        chain TEXT NOT NULL,
        ca TEXT NOT NULL,
        metric TEXT NOT NULL,
        value REAL NOT NULL,
        first_value REAL,
        first_at INTEGER,
        PRIMARY KEY (source, chain, ca, metric)
      );
      CREATE TABLE IF NOT EXISTS telegram_alert_outbox (
        alert_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        next_attempt_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        sent_at INTEGER,
        last_error TEXT,
        delivery_state TEXT NOT NULL DEFAULT 'pending',
        sent_parts INTEGER NOT NULL DEFAULT 0,
        delivery_mode TEXT NOT NULL DEFAULT 'photo'
      );
      CREATE TABLE IF NOT EXISTS fomo_api_samples (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        instance TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        operations INTEGER NOT NULL,
        attempted_operations INTEGER NOT NULL,
        attempts INTEGER NOT NULL,
        attempt_failures INTEGER NOT NULL,
        successes INTEGER NOT NULL,
        no_data INTEGER NOT NULL,
        incomplete INTEGER NOT NULL,
        failures INTEGER NOT NULL,
        deferred INTEGER NOT NULL,
        credits_cost REAL NOT NULL,
        last_outcome TEXT,
        last_outcome_at_ms INTEGER,
        sampled_at_ms INTEGER NOT NULL,
        upstream_api_status TEXT NOT NULL,
        upstream_live_data_status TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS fomo_api_samples_key_time
        ON fomo_api_samples(instance, endpoint, ts DESC, id DESC);
      CREATE TABLE IF NOT EXISTS solana_fw_runs (
        ts INTEGER NOT NULL,
        ca TEXT NOT NULL,
        dur_ms INTEGER NOT NULL,
        credits INTEGER NOT NULL,
        cache_hits INTEGER NOT NULL,
        checked INTEGER NOT NULL,
        PRIMARY KEY (ts, ca)
      );
      CREATE INDEX IF NOT EXISTS solana_fw_runs_ts ON solana_fw_runs(ts DESC);
      CREATE TABLE IF NOT EXISTS solana_fw_db_stats (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        total INTEGER NOT NULL,
        established INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS monitor_kv (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const baselineColumns = this.db.pragma('table_info(alert_baselines)') as { name: string }[];
    for (const [name, type] of [['first_value', 'REAL'], ['first_at', 'INTEGER']]) {
      if (!baselineColumns.some((column) => column.name === name)) {
        this.db.exec(`ALTER TABLE alert_baselines ADD COLUMN ${name} ${type}`);
      }
    }
    const outboxColumns = this.db.pragma('table_info(telegram_alert_outbox)') as { name: string }[];
    if (!outboxColumns.some((column) => column.name === 'delivery_state')) {
      this.db.exec(`
        ALTER TABLE telegram_alert_outbox
        ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'pending'
      `);
      this.db.exec(`
        UPDATE telegram_alert_outbox SET delivery_state = 'sent'
        WHERE sent_at IS NOT NULL AND delivery_state = 'pending';
        UPDATE telegram_alert_outbox
        SET delivery_state = 'uncertain',
            last_error = COALESCE(last_error, 'delivery outcome predates single-attempt protection')
        WHERE sent_at IS NULL AND attempts > 0 AND delivery_state = 'pending';
      `);
    }
    const currentOutboxColumns = this.db.pragma('table_info(telegram_alert_outbox)') as { name: string }[];
    if (!currentOutboxColumns.some((column) => column.name === 'sent_parts')) {
      this.db.exec(`
        ALTER TABLE telegram_alert_outbox
        ADD COLUMN sent_parts INTEGER NOT NULL DEFAULT 0
      `);
    }
    const updatedOutboxColumns = this.db.pragma('table_info(telegram_alert_outbox)') as { name: string }[];
    if (!updatedOutboxColumns.some((column) => column.name === 'delivery_mode')) {
      this.db.exec(`
        ALTER TABLE telegram_alert_outbox ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'photo';
        UPDATE telegram_alert_outbox SET delivery_mode = 'text' WHERE sent_parts > 0;
      `);
    }
  }

  recordMetrics(metrics: readonly MetricSample[], ts = Date.now()): void {
    const latest = this.db.prepare(
      'SELECT used FROM metric_samples WHERE provider = ? AND metric_key = ? ORDER BY ts DESC, id DESC LIMIT 1',
    );
    const previousNansenCallers = this.db.prepare(`
      SELECT SUM(used) AS used
      FROM metric_samples
      WHERE provider = 'Nansen' AND metric_key IN ('caller-a', 'caller-b')
        AND id IN (
          SELECT MAX(id)
          FROM metric_samples
          WHERE provider = 'Nansen' AND metric_key IN ('caller-a', 'caller-b')
          GROUP BY metric_key
        )
    `);
    const insert = this.db.prepare(`
      INSERT INTO metric_samples (
        ts, provider, metric_key, label, unit, used, delta, remaining,
        limit_value, threshold, status, source, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const writeAll = this.db.transaction((rows: readonly MetricSample[]) => {
      for (const row of rows) {
        const previous = latest.get(row.provider, row.key) as { used: number | null } | undefined;
        const legacyNansenUsed = row.provider === 'Nansen' && row.key === 'shared-daily' && previous === undefined
          ? (previousNansenCallers.get() as { used: number | null }).used
          : null;
        const delta = row.used === null
          ? 0
          : previous !== undefined
            ? previous.used === null
              ? 0
              : Math.max(0, row.used >= previous.used ? row.used - previous.used : row.used)
            : legacyNansenUsed === null
              ? 0
              : Math.max(0, row.used >= legacyNansenUsed ? row.used - legacyNansenUsed : row.used);
        insert.run(
          ts,
          row.provider,
          row.key,
          row.label,
          row.unit,
          row.used,
          delta,
          row.remaining,
          row.limit,
          row.threshold,
          row.status,
          row.source,
          row.updatedAt,
        );
      }
    });
    writeAll(metrics);
  }


  recordServices(services: readonly ServiceSample[], ts = Date.now()): void {
    const insert = this.db.prepare(`
      INSERT INTO service_samples (
        ts, service_id, name, scope, status, checked_at, latency_ms, detail
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const writeAll = this.db.transaction((rows: readonly ServiceSample[]) => {
      for (const row of rows) {
        insert.run(ts, row.id, row.name, row.scope, row.status, row.checkedAt, row.latencyMs, row.detail);
      }
    });
    writeAll(services);
  }

  recordFomoApiSamples(samples: readonly FomoApiSample[], ts = Date.now()): void {
    const insert = this.db.prepare(`
      INSERT INTO fomo_api_samples (
        ts, instance, endpoint, operations, attempted_operations, attempts, attempt_failures,
        successes, no_data, incomplete, failures, deferred, credits_cost, last_outcome,
        last_outcome_at_ms, sampled_at_ms, upstream_api_status, upstream_live_data_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const writeAll = this.db.transaction((rows: readonly FomoApiSample[]) => {
      for (const sample of rows) {
        insert.run(
          ts, sample.instance, sample.endpoint, sample.operations, sample.attemptedOperations,
          sample.attempts, sample.attemptFailures, sample.successes, sample.noData,
          sample.incomplete, sample.failures, sample.deferred, 0,
          sample.lastOutcome, sample.lastOutcomeAtMs, sample.sampledAtMs,
          sample.upstreamApiStatus, sample.upstreamLiveDataStatus,
        );
      }
    });
    writeAll(samples);
  }

  recordSolanaFw(stats: SolanaFwStats, now = Date.now()): void {
    this.db.prepare(`
      INSERT INTO solana_fw_db_stats (id, total, established, updated_at)
      VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        total = excluded.total,
        established = excluded.established,
        updated_at = excluded.updated_at
    `).run(stats.walletAgeTotal, stats.walletAgeEstablished, stats.updatedAt ?? new Date(now).toISOString());
    if (stats.health) {
      this.db.prepare(`
        INSERT INTO monitor_kv (key, value_json, updated_at)
        VALUES ('solana_fw_health', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run(JSON.stringify(stats.health), now);
    }
    if (stats.recentRuns.length === 0) return;
    const insertRun = this.db.prepare(`
      INSERT OR IGNORE INTO solana_fw_runs (ts, ca, dur_ms, credits, cache_hits, checked)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const writeRuns = this.db.transaction((runs: readonly SolanaFwRunSample[]) => {
      for (const r of runs) {
        insertRun.run(r.ts, r.ca, r.durMs, r.credits, r.cacheHits, r.checked);
      }
    });
    writeRuns(stats.recentRuns);
  }

  snapshot(now = Date.now(), staleAfterMs = 300_000): Pick<MonitorSnapshot, 'services' | 'credits' | 'fomoApi' | 'solanaFw'> {
    const serviceRows = this.db.prepare(`
      SELECT s.service_id AS id, s.name, s.scope, s.status, s.checked_at AS checked_at,
             s.latency_ms AS latency_ms, s.detail, s.ts
      FROM service_samples s
      JOIN (SELECT service_id, MAX(id) AS latest_id FROM service_samples GROUP BY service_id) latest
        ON latest.latest_id = s.id
      ORDER BY s.scope, s.name
    `).all() as ServiceRow[];
    const metricRows = this.db.prepare(`
      SELECT m.provider, m.metric_key, m.label, m.unit, m.used, m.remaining,
             m.limit_value, m.threshold, m.status, m.source, m.updated_at, m.ts
      FROM metric_samples m
      JOIN (SELECT provider, metric_key, MAX(id) AS latest_id FROM metric_samples GROUP BY provider, metric_key) latest
        ON latest.latest_id = m.id
      ORDER BY m.provider, m.label
    `).all() as MetricRow[];
    const fomoApiRows = this.db.prepare(`
      SELECT f.instance, f.endpoint, f.operations,
             f.attempted_operations AS attemptedOperations,
             f.attempts, f.attempt_failures AS attemptFailures,
             f.successes, f.no_data AS noData, f.incomplete, f.failures, f.deferred,
             f.last_outcome AS lastOutcome,
             f.last_outcome_at_ms AS lastOutcomeAtMs, f.sampled_at_ms AS sampledAtMs,
             f.upstream_api_status AS upstreamApiStatus,
             f.upstream_live_data_status AS upstreamLiveDataStatus, f.ts
      FROM fomo_api_samples f
      JOIN (
        SELECT instance, endpoint, MAX(id) AS latest_id
        FROM fomo_api_samples GROUP BY instance, endpoint
      ) latest ON latest.latest_id = f.id
      ORDER BY f.instance, f.endpoint
    `).all() as FomoApiSampleRow[];
    const hasSharedNansen = metricRows.some((row) => row.provider === 'Nansen' && row.metric_key === 'shared-daily');
    const hasMergedSolana = metricRows.some((row) =>
      row.provider === 'Solana RPC' && row.metric_key.startsWith('solana-rpc-'),
    );
    const visibleMetricRows = metricRows.filter((row) =>
      !(hasSharedNansen && row.provider === 'Nansen' && (row.metric_key === 'caller-a' || row.metric_key === 'caller-b')) &&
      !(hasMergedSolana && row.provider === 'Solana RPC' && !row.metric_key.startsWith('solana-rpc-')),
    );
    return {
      services: serviceRows.map((row) => ({
        id: row.id,
        name: row.name,
        scope: row.scope,
        status: row.ts + staleAfterMs < now ? 'unknown' : row.status,
        checkedAt: row.checked_at,
        latencyMs: row.latency_ms,
        detail: row.ts + staleAfterMs < now ? 'No recent health sample' : row.detail,
      })),
      credits: visibleMetricRows.map((row) => ({
        provider: row.provider,
        key: row.metric_key,
        label: row.label,
        unit: row.unit,
        used: row.used,
        remaining: row.remaining,
        limit: row.limit_value,
        threshold: row.threshold,
        status: row.ts + staleAfterMs < now ? 'stale' : row.status,
        source: row.source,
        updatedAt: row.updated_at,
      })),
      fomoApi: fomoApiRows.map((row) => {
        const stale = row.ts + staleAfterMs < now;
        const { ts: _ts, ...sample } = row;
        return {
          ...sample,
          upstreamApiStatus: stale ? 'unknown' : sample.upstreamApiStatus,
          upstreamLiveDataStatus: stale ? 'unknown' : sample.upstreamLiveDataStatus,
          stale,
        };
      }),
      solanaFw: this.readSolanaFwStats(now),
    };
  }

  private readSolanaFwStats(now: number): SolanaFwStats {
    const counts = this.db.prepare(
      'SELECT total, established, updated_at FROM solana_fw_db_stats WHERE id = 1',
    ).get() as { total: number; established: number; updated_at: string } | undefined;
    const since = now - 24 * 3_600_000;
    const rows = this.db.prepare(`
      SELECT ts, ca, dur_ms AS durMs, credits, cache_hits AS cacheHits, checked
      FROM solana_fw_runs
      WHERE ts >= ?
      ORDER BY ts ASC
    `).all(since) as SolanaFwRunSample[];

    const BUCKET_MS = 30 * 60_000;
    const byBucket = new Map<number, {
      caCount: number;
      durSum: number;
      creditsSum: number;
      cacheHitsSum: number;
      checkedSum: number;
    }>();
    for (const r of rows) {
      const bucketTs = Math.floor(r.ts / BUCKET_MS) * BUCKET_MS;
      const b = byBucket.get(bucketTs) ?? { caCount: 0, durSum: 0, creditsSum: 0, cacheHitsSum: 0, checkedSum: 0 };
      b.caCount++;
      b.durSum += r.durMs;
      b.creditsSum += r.credits;
      b.cacheHitsSum += r.cacheHits;
      b.checkedSum += r.checked;
      byBucket.set(bucketTs, b);
    }
    const buckets30m: SolanaFwBucket[] = [...byBucket.entries()]
      .sort(([a], [b]) => a - b)
      .map(([ts, b]) => ({
        ts,
        caCount: b.caCount,
        avgDurMs: Math.round(b.durSum / b.caCount),
        avgCredits: Math.round((b.creditsSum / b.caCount) * 10) / 10,
        totalCredits: b.creditsSum,
        avgCacheHits: Math.round(b.cacheHitsSum / b.caCount),
        avgChecked: Math.round(b.checkedSum / b.caCount),
      }));

    const healthRow = this.db.prepare(
      "SELECT value_json FROM monitor_kv WHERE key = 'solana_fw_health'",
    ).get() as { value_json: string } | undefined;
    let health: SolanaFwStats['health'];
    if (healthRow) {
      try {
        health = JSON.parse(healthRow.value_json) as SolanaFwStats['health'];
      } catch {
        // Ignore corrupt JSON.
      }
    }

    return {
      walletAgeTotal: counts?.total ?? 0,
      walletAgeEstablished: counts?.established ?? 0,
      updatedAt: counts?.updated_at ?? null,
      recentRuns: rows.slice(-120),
      buckets30m,
      ...(health ? { health } : {}),
    };
  }
  history(hours: number, now = Date.now()): { series: HistorySeries[] } {
    const since = now - hours * 3_600_000;
    const rows = this.db.prepare(`
      SELECT ts, provider, metric_key, label, unit, delta
      FROM metric_samples
      WHERE ts >= ? AND ts <= ?
      ORDER BY ts, id
    `).all(since, now) as Array<Pick<MetricRow, 'ts' | 'provider' | 'metric_key' | 'label' | 'unit' | 'delta'>>;
    const hasMergedSolana = rows.some((row) =>
      row.provider === 'Solana RPC' && row.metric_key.startsWith('solana-rpc-'),
    );
    const byKey = new Map<string, {
      provider: string;
      key: string;
      label: string;
      unit: string;
      deltas: Map<number, number>;
    }>();
    for (const row of rows) {
      if (hasMergedSolana && row.provider === 'Solana RPC' && !row.metric_key.startsWith('solana-rpc-')) continue;
      const isNansen = row.provider === 'Nansen' &&
        (row.metric_key === 'caller-a' || row.metric_key === 'caller-b' || row.metric_key === 'shared-daily');
      const metricKey = isNansen ? 'shared-daily' : row.metric_key;
      const key = `${row.provider}\0${metricKey}`;
      let series = byKey.get(key);
      if (series === undefined) {
        series = {
          provider: row.provider,
          key: metricKey,
          label: isNansen ? 'Nansen shared account · internal daily budget' : row.label,
          unit: row.unit,
          deltas: new Map(),
        };
        byKey.set(key, series);
      }
      series.deltas.set(row.ts, (series.deltas.get(row.ts) ?? 0) + row.delta);
    }
    const series = [...byKey.values()].map(({ deltas, ...row }): HistorySeries => {
      let total = 0;
      const points = [...deltas.entries()].sort(([left], [right]) => left - right).map(([ts, delta]) => {
        total += delta;
        return { ts, value: total };
      });
      return { ...row, points };
    });
    return { series };
  }

  usageBetween(start: number, end: number): UsageRow[] {
    const rows = this.db.prepare(`
      SELECT provider, metric_key, label, unit, SUM(delta) AS amount
      FROM metric_samples
      WHERE ts >= ? AND ts < ?
      GROUP BY provider, metric_key, label, unit
      ORDER BY provider, label
    `).all(start, end) as UsageRow[];
    const hasMergedSolana = rows.some((row) =>
      row.provider === 'Solana RPC' && row.metric_key.startsWith('solana-rpc-'),
    );
    const merged = new Map<string, UsageRow>();
    for (const row of rows) {
      if (hasMergedSolana && row.provider === 'Solana RPC' && !row.metric_key.startsWith('solana-rpc-')) continue;
      const isNansen = row.provider === 'Nansen' &&
        (row.metric_key === 'caller-a' || row.metric_key === 'caller-b' || row.metric_key === 'shared-daily');
      const metricKey = isNansen ? 'shared-daily' : row.metric_key;
      const key = `${row.provider}\0${metricKey}\0${row.unit}`;
      const previous = merged.get(key);
      merged.set(key, {
        provider: row.provider,
        metric_key: metricKey,
        label: isNansen ? 'Nansen shared account · internal daily budget' : row.label,
        unit: row.unit,
        amount: (previous?.amount ?? 0) + row.amount,
      });
    }
    return [...merged.values()].sort((left, right) =>
      left.provider.localeCompare(right.provider) || left.label.localeCompare(right.label),
    );
  }

  nansenUsageBetween(start: number, end: number): number {
    const baseline = this.db.prepare(`
      SELECT ts, remaining FROM metric_samples
      WHERE provider = 'Nansen' AND metric_key = 'account-balance'
        AND ts <= ? AND remaining IS NOT NULL
      ORDER BY ts DESC, id DESC LIMIT 1
    `).get(start) as { ts: number; remaining: number } | undefined;

    const samples = this.db.prepare(`
      SELECT ts, remaining FROM metric_samples
      WHERE provider = 'Nansen' AND metric_key = 'account-balance'
        AND ts >= ? AND ts < ? AND remaining IS NOT NULL
      ORDER BY ts ASC, id ASC
    `).all(start, end) as Array<{ ts: number; remaining: number }>;

    let consumed = 0;
    const isBaselineFresh = baseline !== undefined && (start - baseline.ts) <= 15 * 60_000;
    let last = isBaselineFresh ? baseline.remaining : samples[0]?.remaining;

    for (const sample of samples) {
      if (last !== undefined && sample.remaining < last) {
        consumed += (last - sample.remaining);
      }
      last = sample.remaining;
    }

    if (samples.length > 0) {
      return consumed;
    }

    const shared = this.db.prepare(`
      SELECT COALESCE(SUM(delta), 0) AS total
      FROM metric_samples
      WHERE provider = 'Nansen' AND metric_key = 'shared-daily'
        AND ts >= ? AND ts < ?
    `).get(start, end) as { total: number };

    return Math.round(shared.total ?? 0);
  }


  notificationState(key: string): { state: string; sentAt: number | null; error: string | null } | null {
    const row = this.db.prepare(
      'SELECT state, sent_at, last_error FROM notification_state WHERE state_key = ?',
    ).get(key) as { state: string; sent_at: number | null; last_error: string | null } | undefined;
    return row === undefined ? null : { state: row.state, sentAt: row.sent_at, error: row.last_error };
  }

  setNotificationState(key: string, state: string, sentAt: number | null, error: string | null): void {
    this.db.prepare(`
      INSERT INTO notification_state (state_key, state, sent_at, last_error) VALUES (?, ?, ?, ?)
      ON CONFLICT(state_key) DO UPDATE SET state = excluded.state, sent_at = excluded.sent_at,
        last_error = excluded.last_error
    `).run(key, state, sentAt, error);
  }
  lastNotificationDeliveryAt(): number | null {
    const row = this.db.prepare('SELECT MAX(sent_at) AS latest FROM notification_state').get() as { latest: number | null };
    return row.latest;
  }


  alertCursor(source: 'A' | 'B'): number {
    const row = this.db.prepare('SELECT observation_id FROM alert_cursors WHERE source = ?')
      .get(source) as { observation_id: number } | undefined;
    return row?.observation_id ?? 0;
  }

  commitAlertObservations(
    source: 'A' | 'B',
    observations: readonly AlertMetricObservation[],
    rules: TelegramAlertRules = DEFAULT_TELEGRAM_ALERT_RULES,
    fomoRules: TelegramAlertRules = rules,
    throughId?: number,
    notifyNotBeforeMs = 0,
  ): number {
    const transaction = this.db.transaction((rows: readonly AlertMetricObservation[]) => {
      let cursor = this.alertCursor(source);
      const skippedHighId = Number.isSafeInteger(throughId) && (throughId as number) > cursor
        ? throughId as number
        : cursor;
      const previousValue = this.db.prepare(`
        SELECT value, first_value, first_at FROM alert_baselines
        WHERE source = ? AND chain = ? AND ca = ? AND metric = ?
      `);
      const saveBaseline = this.db.prepare(`
        INSERT INTO alert_baselines (source, chain, ca, metric, value, first_value, first_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source, chain, ca, metric) DO UPDATE SET
          value = excluded.value, first_value = excluded.first_value, first_at = excluded.first_at
      `);
      const enqueue = this.db.prepare(`
        INSERT OR IGNORE INTO telegram_alert_outbox
          (alert_id, payload_json, created_at, next_attempt_at)
        VALUES (?, ?, ?, ?)
      `);
      for (const observation of rows) {
        if (observation.id <= cursor) continue;
        cursor = observation.id;
        const freshSource = observation.metric === 'fresh' ? observation.snapshot.freshSource : undefined;
        // A legacy FW sample can come from any provider. Consume its ID, not its value.
        if (observation.metric === 'fresh' && freshSource === undefined) continue;
        const activeRules = observation.origin === 'fomo' ? fomoRules : rules;
        const nansenFresh = freshSource === undefined || freshSource === 'nansen';
        const baselineMetric = freshSource === undefined ? observation.metric : `fresh:${freshSource}`;
        const baseline = (observation.metric === 'trackerBuy' || observation.metric === 'trackerSell') ? undefined :
          previousValue.get(source, observation.chain, observation.ca, baselineMetric) as AlertBaseline | undefined;
        const current = observation.value;
        const freshPctForAlert = observation.metric === 'fresh' ? current : observation.snapshot.freshPct;
        const marketCapK = observation.snapshot.marketCap === null ? null : observation.snapshot.marketCap / 1000;
        const marketCapAllowed = (activeRules.minMcK === -1 && activeRules.maxMcK === -1) ||
          (marketCapK !== null && Number.isFinite(marketCapK) &&
            (activeRules.minMcK === -1 || marketCapK >= activeRules.minMcK) &&
            (activeRules.maxMcK === -1 || marketCapK <= activeRules.maxMcK));
        const minHolders = activeRules.minHolders ?? -1;
        const maxHolders = activeRules.maxHolders ?? -1;
        const holders = observation.snapshot.holders;
        const holdersAllowed = (minHolders === -1 && maxHolders === -1) ||
          (typeof holders === 'number' && Number.isFinite(holders) &&
            (minHolders === -1 || holders >= minHolders) &&
            (maxHolders === -1 || holders <= maxHolders));
        const growthThreshold = observation.metric === 'fresh' ? activeRules.fwGrowthPct : activeRules.t100GrowthPct;
        const freshAllowed = observation.metric !== 'fresh' ||
          (freshPctForAlert !== null &&
            Number.isFinite(freshPctForAlert) &&
            freshPctForAlert >= activeRules.minFwPct);
        const first = firstAlertPoint(observation, baseline);
        // Zero is a valid FW anchor; any positive FW clears the relative-growth gate from zero.
        const qualifyingBaseline = freshAllowed && first && exceedsGrowth(current, first.value, growthThreshold)
          ? first.value : undefined;
        const last = observation.metric === 't100' ? observation.snapshot.t100Previous ?? baseline?.value : baseline?.value;
        const increased = last === undefined || current > last;
        const shouldAlert = increased && marketCapAllowed && holdersAllowed && (
          observation.metric === 'trackerBuy'
            ? activeRules.trackerBuyingK > 0 &&
              observation.snapshot.trackerBuyer !== undefined &&
              current > activeRules.trackerBuyingK * 1000
            : observation.metric === 'trackerSell'
              ? false
              : qualifyingBaseline !== undefined
        );
        if (shouldAlert && observation.responseAt >= notifyNotBeforeMs) {
          const snapshot = observation.snapshot;
          const alert: TelegramAlert = {
            alertId: `${source}:${observation.id}`,
            chain: observation.chain,
            ca: observation.ca,
            ...(snapshot.symbol ? { symbol: snapshot.symbol } : {}),
            ...(snapshot.marketCap !== null ? { marketCap: snapshot.marketCap } : {}),
            ...(snapshot.marketCapAt !== null ? { marketCapAt: snapshot.marketCapAt } : {}),
            trigger: {
              metric: observation.metric,
              previous: qualifyingBaseline ?? 0,
              current,
              responseAt: observation.responseAt,
              ...(freshSource !== undefined ? { freshSource } : {}),
              ...(snapshot.t100HistoryWarning ? { t100HistoryWarning: snapshot.t100HistoryWarning } : {}),
              ...(observation.metric === 'trackerBuy' && observation.snapshot.trackerBuyer
                ? { buyer: observation.snapshot.trackerBuyer }
                : {}),
            },
            nansen: {
              ...(nansenFresh && snapshot.freshPct !== null ? { freshPct: snapshot.freshPct } : {}),
              ...(snapshot.t100Multiple !== null ? { t100Multiple: snapshot.t100Multiple } : {}),
              ...(snapshot.lf !== null ? { lf: snapshot.lf } : {}),
            },
            ...(holders != null ? { holders } : {}),
            ...(snapshot.trackedHoldingPct !== null ? { trackedHoldingPct: snapshot.trackedHoldingPct } : {}),
            ...(snapshot.iconUrl ? { iconUrl: snapshot.iconUrl } : {}),
            ...(snapshot.xHandle ? { xHandle: snapshot.xHandle } : {}),
            ...(snapshot.tracked ? { tracked: snapshot.tracked } : {}),
            source,
          };
          enqueue.run(alert.alertId, JSON.stringify(alert), snapshot.capturedAt, snapshot.capturedAt);
        }
        if (observation.metric !== 'trackerBuy' && observation.metric !== 'trackerSell') {
          // Track new readings even outside the filters, without moving the first point forward.
          saveBaseline.run(source, observation.chain, observation.ca, baselineMetric, current, first?.value ?? null, first?.at ?? null);
        }
      }
      cursor = Math.max(cursor, skippedHighId);
      this.db.prepare(`
        INSERT INTO alert_cursors (source, observation_id) VALUES (?, ?)
        ON CONFLICT(source) DO UPDATE SET observation_id = excluded.observation_id
      `).run(source, cursor);
      return cursor;
    });
    return transaction(observations);
  }

  pendingTelegramAlerts(now: number, limit: number): PendingTelegramAlert[] {
    const rows = this.db.prepare(`
      SELECT alert_id, payload_json, attempts, sent_parts, delivery_mode FROM telegram_alert_outbox
      WHERE sent_at IS NULL AND delivery_state = 'pending' AND next_attempt_at <= ?
      ORDER BY created_at, alert_id LIMIT ?
    `).all(now, limit) as {
      alert_id: string;
      payload_json: string;
      attempts: number;
      sent_parts: number;
      delivery_mode: 'photo' | 'text';
    }[];
    return rows.map((row) => ({
      alertId: row.alert_id,
      attempts: row.attempts,
      sentParts: row.sent_parts,
      deliveryMode: row.delivery_mode,
      payload: JSON.parse(row.payload_json) as TelegramAlert,
    }));
  }
  markTelegramAlertSending(alertId: string): boolean {
    const result = this.db.prepare(`
      UPDATE telegram_alert_outbox SET delivery_state = 'sending'
      WHERE alert_id = ? AND sent_at IS NULL AND delivery_state = 'pending'
    `).run(alertId);
    return result.changes === 1;
  }
  markTelegramAlertSuppressed(alertId: string, reason = 'source_b_sol_suppressed'): void {
    this.db.prepare(`
      UPDATE telegram_alert_outbox
      SET delivery_state = 'suppressed', last_error = ?
      WHERE alert_id = ? AND sent_at IS NULL AND delivery_state = 'pending'
    `).run(reason, alertId);
  }
  markTelegramAlertPartSent(alertId: string, sentParts: number, deliveryMode: 'photo' | 'text'): boolean {
    if (!Number.isSafeInteger(sentParts) || sentParts < 1) return false;
    const result = this.db.prepare(`
      UPDATE telegram_alert_outbox SET sent_parts = ?, delivery_mode = ?
      WHERE alert_id = ? AND delivery_state = 'sending' AND sent_parts = ?
    `).run(sentParts, deliveryMode, alertId, sentParts - 1);
    return result.changes === 1;
  }


  markTelegramAlertSent(alertId: string, sentAt: number): void {
    this.db.prepare(`
      UPDATE telegram_alert_outbox
      SET sent_at = ?, last_error = NULL, delivery_state = 'sent'
      WHERE alert_id = ? AND delivery_state = 'sending'
    `).run(sentAt, alertId);

  }
  markTelegramAlertFailure(alertId: string, nextAttemptAt: number, error: string): void {
    this.db.prepare(`
      UPDATE telegram_alert_outbox
      SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?, delivery_state = 'pending'
      WHERE alert_id = ? AND sent_at IS NULL AND delivery_state = 'sending'
    `).run(nextAttemptAt, error.slice(0, 200), alertId);
  }

  markTelegramAlertUncertain(alertId: string, error: string): void {
    this.db.prepare(`
      UPDATE telegram_alert_outbox
      SET attempts = attempts + 1, last_error = ?, delivery_state = 'uncertain'
      WHERE alert_id = ? AND sent_at IS NULL AND delivery_state = 'sending'
    `).run(error.slice(0, 200), alertId);
  }

  markTelegramAlertRejected(alertId: string, error: string): void {
    this.db.prepare(`
      UPDATE telegram_alert_outbox
      SET attempts = attempts + 1, last_error = ?, delivery_state = 'rejected'
      WHERE alert_id = ? AND sent_at IS NULL AND delivery_state = 'sending'
    `).run(error.slice(0, 200), alertId);
  }

  setOpsTelemetry(
    solanaEndpoints: readonly SolanaRpcEndpointStatus[],
    fomoProdHealth: FomoProdHealthStatus | null,
    ts: number,
    inventories: readonly RpcKeyInventory[] = [],
  ): void {
    const stmt = this.db.prepare(`
      INSERT INTO monitor_kv (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `);
    stmt.run('ops_solana_endpoints', JSON.stringify(solanaEndpoints), ts);
    stmt.run('ops_rpc_key_inventories', JSON.stringify(inventories), ts);
    if (fomoProdHealth !== null) {
      stmt.run('ops_fomo_prod_health', JSON.stringify(fomoProdHealth), ts);
    }
  }

  getOpsTelemetry(): {
    solanaEndpoints: SolanaRpcEndpointStatus[];
    inventories: RpcKeyInventory[];
    fomoProdHealth: FomoProdHealthStatus | null;
  } {
    const rows = this.db
      .prepare('SELECT key, value_json FROM monitor_kv WHERE key IN (?, ?, ?)')
      .all('ops_solana_endpoints', 'ops_fomo_prod_health', 'ops_rpc_key_inventories') as { key: string; value_json: string }[];
    let solanaEndpoints: SolanaRpcEndpointStatus[] = [];
    let inventories: RpcKeyInventory[] = [];
    let fomoProdHealth: FomoProdHealthStatus | null = null;
    for (const row of rows) {
      try {
        if (row.key === 'ops_solana_endpoints') {
          const parsed = JSON.parse(row.value_json);
          if (Array.isArray(parsed)) solanaEndpoints = parsed as SolanaRpcEndpointStatus[];
        } else if (row.key === 'ops_rpc_key_inventories') {
          const parsed = JSON.parse(row.value_json);
          if (Array.isArray(parsed)) inventories = parsed as RpcKeyInventory[];
        } else if (row.key === 'ops_fomo_prod_health') {
          const parsed = JSON.parse(row.value_json);
          if (typeof parsed === 'object' && parsed !== null) fomoProdHealth = parsed as FomoProdHealthStatus;
        }
      } catch {
        // Ignore malformed persisted telemetry.
      }
    }
    return { solanaEndpoints, fomoProdHealth, inventories };
  }

  prune(now = Date.now()): void {
    if (now - this.lastPrunedAt < 3_600_000) return;
    this.db.prepare('DELETE FROM metric_samples WHERE ts < ?').run(now - 90 * 86_400_000);
    this.db.prepare('DELETE FROM fomo_api_samples WHERE ts < ?').run(now - 14 * 86_400_000);
    this.db.prepare('DELETE FROM service_samples WHERE ts < ?').run(now - 14 * 86_400_000);
    this.db.prepare('DELETE FROM solana_fw_runs WHERE ts < ?').run(now - 7 * 86_400_000);
    this.lastPrunedAt = now;
  }

  close(): void {
    this.db.close();
  }
}
