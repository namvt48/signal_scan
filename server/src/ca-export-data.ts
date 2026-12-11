import { closeSync, openSync, writeSync } from 'node:fs';
import { canonicalCa } from './shared/chain.js';
import {
  allTokenStates,
  getDb,
  isChain as isDbChain,
  listTrackedCas,
  type TrackedCaRow,
  type TokenStateRow,
} from './db.js';
import { assembleCaExportSignals, type TokenSignal } from './signals.js';
import { allTokenDescriptions } from './token-description.js';

const CSV_COLUMNS = [
  'snapshot_utc', 'ca', 'chain', 'token_id', 'symbol', 'x_handle', 'tracked_ca_id', 'tracked_ca_status',
  'tracked_ca_added_at', 'tracked_ca_note', 'user_note', 'tier', 'nansen_score', 'nansen_fresh_current',
  'nansen_fresh', 'nansen_raw_fresh', 'nansen_fresh_pass', 'nansen_t100_pass', 'nansen_lf_pass',
  'nansen_t100_pct', 'nansen_t100_multiple', 'nansen_lf_token_units', 'nansen_setup_json', 'holders',
  'market_cap_usd', 'volume_24h_usd', 'volume_1h_usd', 'buy_volume_24h_usd', 'sell_volume_24h_usd',
  'tracked_count', 'tracked_wallet_count', 'fomo_user_count', 'total_balance_usd',
  'tracked_wallet_balance_usd', 'fomo_user_balance_usd', 'tracked_inflow_usd', 'tracked_inflow_estimated',
  'tracked_holding_pct', 'tracked_activity_at_ms', 'fomo_activity_at_ms', 'balance_range_json',
  'holders_history_json', 'market_cap_history_json', 'data_updated_at_json', 'tracked_wallets_json',
  'fomo_users_json', 'description_snapshots_json',
] as const;

interface Identity { ca: string; chain: string }
interface DescriptionRevision { id: number; summary: string; details: string; author: string; created_at: number }
interface SnapshotSeries { point: string; source: string; revisions: unknown; capturedAt?: number }

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string'
    ? (/^[\u0000-\u0020]*[=+\-@]/.test(value) ? `'${value}` : value)
    : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function jsonCell(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
}

function collectIdentities(): Map<string, TrackedCaRow> {
  const tracked = listTrackedCas(true);
  const byKey = new Map(tracked.map((row) => [`${row.chain}:${row.address}`, row]));
  const rows = getDb().prepare(`
    SELECT ca, chain FROM token_state
    UNION SELECT ca, chain FROM token_descriptions
    UNION SELECT ca, chain FROM token_description_history
    UNION SELECT ca, chain FROM token_tiers
    UNION SELECT address AS ca, chain FROM blocked_cas
    UNION SELECT ca, chain FROM t100_first_observations
    UNION SELECT ca, chain FROM metric_poll_cache
    UNION SELECT ca, chain FROM holder_snapshots
    UNION SELECT ca, chain FROM nansen_series
    UNION SELECT ca, chain FROM alert_metric_observations
    UNION SELECT ca, chain FROM wallet_trades
    UNION SELECT ca, chain FROM wallet_token_state
    UNION SELECT ca, chain FROM fomo_trades
    UNION SELECT ca, chain FROM fomo_positions
    UNION SELECT ca, chain FROM fomo_holdings
    UNION SELECT ca, chain FROM fomo_api_holdings
  `).all() as Identity[];
  for (const row of rows) {
    if (!isDbChain(row.chain) || typeof row.ca !== 'string' || row.ca.trim() === '') continue;
    const ca = canonicalCa(row.ca, row.chain);
    const key = `${row.chain}:${ca}`;
    if (!byKey.has(key)) byKey.set(key, {
      id: '',
      address: ca,
      chain: row.chain,
      note: '',
      user_note: '',
      vision_note: '',
      added_at: '',
      status: 'untracked',
      entry_usd: null,
    });
  }
  return byKey;
}

function descriptionRevisions(): Map<string, DescriptionRevision[]> {
  const rows = getDb().prepare(`SELECT id, chain, ca, summary, details, author, created_at
    FROM token_description_history ORDER BY chain, ca, created_at, id`).all() as
    (DescriptionRevision & Identity)[];
  const out = new Map<string, DescriptionRevision[]>();
  for (const row of rows) {
    if (!isDbChain(row.chain)) continue;
    const key = `${row.chain}:${canonicalCa(row.ca, row.chain)}`;
    const values = out.get(key);
    const revision = { id: row.id, summary: row.summary, details: row.details, author: row.author, created_at: row.created_at };
    if (values) values.push(revision);
    else out.set(key, [revision]);
  }
  return out;
}

function nansenSeries(): Map<string, SnapshotSeries[]> {
  const rows = getDb().prepare('SELECT ca, chain, window, taken_at, points_json FROM nansen_series ORDER BY chain, ca, window')
    .all() as (Identity & { window: string; taken_at: number; points_json: string })[];
  const out = new Map<string, SnapshotSeries[]>();
  for (const row of rows) {
    if (!isDbChain(row.chain)) continue;
    const key = `${row.chain}:${canonicalCa(row.ca, row.chain)}`;
    const values = out.get(key) ?? [];
    values.push({
      point: `NansenSeries:${row.window}`,
      source: 'nansen_series.points_json',
      revisions: JSON.parse(row.points_json),
      capturedAt: row.taken_at,
    });
    out.set(key, values);
  }
  return out;
}

function historicalSnapshots(): Map<string, SnapshotSeries[]> {
  const grouped = new Map<string, Map<string, SnapshotSeries>>();
  const append = (chain: string, ca: string, point: string, source: string, revision: unknown) => {
    if (!isDbChain(chain)) return;
    const key = `${chain}:${canonicalCa(ca, chain)}`;
    const points = grouped.get(key) ?? new Map<string, SnapshotSeries>();
    const pointKey = `${point}:${source}`;
    const series = points.get(pointKey);
    if (series) {
      (series.revisions as unknown[]).push(revision);
    } else {
      points.set(pointKey, { point, source, revisions: [revision] });
    }
    grouped.set(key, points);
  };

  const firstT100 = getDb().prepare(`SELECT ca, chain, first_multiple, recorded_at
    FROM t100_first_observations ORDER BY chain, ca`).all() as
    (Identity & { first_multiple: number; recorded_at: number })[];
  for (const row of firstT100) {
    append(row.chain, row.ca, 'T100FirstObservation', 't100_first_observations', {
      first_multiple: row.first_multiple,
      recorded_at: row.recorded_at,
    });
  }

  const holders = getDb().prepare(`SELECT id, ca, chain, taken_at, holders_json
    FROM holder_snapshots ORDER BY chain, ca, taken_at, id`).all() as
    (Identity & { id: number; taken_at: number | null; holders_json: string | null })[];
  for (const row of holders) {
    append(row.chain, row.ca, 'HolderSnapshots', 'holder_snapshots.holders_json', {
      id: row.id,
      taken_at: row.taken_at,
      holders: row.holders_json === null ? null : JSON.parse(row.holders_json),
    });
  }

  const alerts = getDb().prepare(`SELECT id, ca, chain, metric, value, response_at, snapshot_json, origin
    FROM alert_metric_observations ORDER BY chain, ca, response_at, id`).all() as
    (Identity & { id: number; metric: string; value: number; response_at: number; snapshot_json: string; origin: string })[];
  for (const row of alerts) {
    append(row.chain, row.ca, 'AlertMetricObservations', 'alert_metric_observations.snapshot_json', {
      id: row.id,
      metric: row.metric,
      value: row.value,
      response_at: row.response_at,
      snapshot: JSON.parse(row.snapshot_json),
      origin: row.origin,
    });
  }

  return new Map([...grouped].map(([key, points]) => [key, [...points.values()]]));
}

function snapshotSeries(state: TokenStateRow | undefined, descriptions: DescriptionRevision[]): SnapshotSeries[] {
  const series: SnapshotSeries[] = [];
  const history = (point: string, source: string, json: string | null | undefined) => {
    if (json === null || json === undefined || json === '') return;
    const parsed: unknown = JSON.parse(json);
    series.push({ point, source, revisions: parsed });
  };
  history('FW', 'token_state.fresh_history_json', state?.fresh_history_json);
  history('T100', 'token_state.t100_history_json', state?.t100_history_json);
  history('Holders', 'token_state.holders_history_json', state?.holders_history_json);
  history('MarketCap', 'token_state.market_cap_history_json', state?.market_cap_history_json);
  if (descriptions.length > 0) series.push({ point: 'Description', source: 'token_description_history', revisions: descriptions });
  return series;
}

function signalValues(signal: TokenSignal, row: TrackedCaRow, state: TokenStateRow | undefined, capturedAt: number, snapshots: SnapshotSeries[]): unknown[] {
  const wallets = signal.trackedWallets;
  const fomo = signal.fomoUsers;
  const walletBalance = wallets.some((item) => item.balUsd === undefined) ? null : wallets.reduce((sum, item) => sum + (item.balUsd ?? 0), 0);
  const fomoBalance = fomo.some((item) => item.balUsd === undefined) ? null : fomo.reduce((sum, item) => sum + (item.balUsd ?? 0), 0);
  const allBalancesKnown = walletBalance !== null && fomoBalance !== null;
  const activityCount = wallets.length + fomo.length;
  return [
    new Date(capturedAt).toISOString(), signal.ca, signal.chain, signal.id, signal.symbol, signal.xHandle,
    row.id, row.status, row.added_at, row.note, row.user_note, signal.tier,
    signal.nansen.score, signal.nansen.freshCurrent, signal.nansen.fresh, signal.nansen.rawFresh,
    signal.nansen.pass.fresh, signal.nansen.pass.t100, signal.nansen.pass.lf,
    signal.nansen.t100?.pct, signal.nansen.t100?.multiple, signal.nansen.lf,
    jsonCell(signal.nansen), signal.holders, signal.marketCap, signal.volume24h, signal.volume1h,
    signal.buyVol24h, signal.sellVol24h, activityCount, wallets.length, fomo.length,
    allBalancesKnown ? walletBalance + fomoBalance : null, walletBalance, fomoBalance,
    signal.trackedInflow, signal.trackedInflowEstimated, signal.trackedHolding,
    signal.trackedActivityAt, signal.fomoActivityAt, jsonCell(signal.balanceRange),
    state?.holders_history_json, state?.market_cap_history_json, jsonCell(signal.dataUpdatedAt),
    jsonCell(wallets.map(({ address: _address, ...stats }) => stats)), jsonCell(fomo), jsonCell(snapshots),
  ];
}

/** Write a complete, read-consistent full-inventory CSV to a caller-owned temporary path. */
export function writeCaExport(path: string, capturedAt: number): { caCount: number } {
  const fd = openSync(path, 'wx', 0o600);
  try {
    const caCount = getDb().transaction(() => {
      const identities = collectIdentities();
      const rows = [...identities.values()].sort((a, b) => a.chain.localeCompare(b.chain) || a.address.localeCompare(b.address));
      const descriptions = allTokenDescriptions();
      const states = allTokenStates();
      const revisions = descriptionRevisions();
      const seriesByCa = nansenSeries();
      const historical = historicalSnapshots();
      const signals = assembleCaExportSignals(capturedAt, rows);
      const signalByKey = new Map(signals.map((signal) => [`${signal.chain}:${signal.ca}`, signal]));
      writeAll(fd, `\uFEFF${CSV_COLUMNS.join(',')}\r\n`);
      for (const row of rows) {
        const key = `${row.chain}:${row.address}`;
        const signal = signalByKey.get(key);
        if (!signal) throw new Error(`CA export projection missing ${key}`);
        const currentDescription = descriptions.get(key);
        const descRevision = revisions.get(key) ?? [];
        const snapshots = snapshotSeries(states.get(key), descRevision);
        if (currentDescription) snapshots.push({
          point: 'DescriptionCurrent',
          source: 'token_descriptions',
          revisions: [{ summary: currentDescription.summary, details: currentDescription.details, updated_at: currentDescription.updated_at ?? null }],
        });
        snapshots.push(...(historical.get(key) ?? []));
        snapshots.push(...(seriesByCa.get(key) ?? []));
        writeAll(fd, `${signalValues(signal, row, states.get(key), capturedAt, snapshots).map(csvCell).join(',')}\r\n`);
      }
      return rows.length;
    })();
    return { caCount };
  } finally {
    closeSync(fd);
  }
}

export const caExportColumns: readonly string[] = CSV_COLUMNS;
