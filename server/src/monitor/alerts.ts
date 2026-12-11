import { CHAINS } from '../shared/chain.js';
import type { AlertMetricObservation, AlertMetricSnapshot, AlertTrackedMetadata } from '../alert-feed.js';
import { validatedIconUrl } from '../providers/dexscreener.js';
import { DEFAULT_TELEGRAM_ALERT_RULES, type TelegramAlertRules } from '../telegram-alert-settings.js';
import type { MonitorConfig } from './config.js';
import { MonitorStore } from './store.js';
import { TelegramBot, TelegramSendError, type TelegramAlert } from './telegram.js';

const PAGE_SIZE = 200;
const OUTBOX_BATCH_SIZE = 10;
const GMGN_REFRESH_TIMEOUT_MS = 3_000;
const X_HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
type Source = 'A' | 'B';
type Fetcher = typeof fetch;

function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return Reflect.get(value, key);
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function nullableNumber(value: unknown): value is number | null {
  return value === null || finite(value);
}

function parseTrackedGroup(raw: unknown): AlertTrackedMetadata['wallets'] | null {
  const namesRaw = field(raw, 'names');
  const total = field(raw, 'total');
  if (!Array.isArray(namesRaw) ||
      typeof total !== 'number' || !Number.isSafeInteger(total) || total < namesRaw.length) return null;
  const names: string[] = [];
  for (const name of namesRaw) {
    if (typeof name !== 'string' || name.length > 128) return null;
    if (name.trim()) names.push(name.trim());
  }
  return { names, total };
}

function parseTrackedMetadata(raw: unknown): AlertTrackedMetadata | undefined {
  if (raw === undefined || raw === null) return undefined;
  const count = field(raw, 'count');
  const wallets = parseTrackedGroup(field(raw, 'wallets'));
  const fomoUsers = parseTrackedGroup(field(raw, 'fomoUsers'));
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 ||
      wallets === null || fomoUsers === null || count !== wallets.total + fomoUsers.total) return undefined;
  return { count, wallets, fomoUsers };
}

function parseObservation(raw: unknown): AlertMetricObservation | null {
  const id = field(raw, 'id');
  const ca = field(raw, 'ca');
  const chain = field(raw, 'chain');
  const metric = field(raw, 'metric');
  const value = field(raw, 'value');
  const responseAt = field(raw, 'responseAt');
  const snapshotRaw = field(raw, 'snapshot');
  if (!Number.isSafeInteger(id) || (id as number) <= 0 || typeof ca !== 'string' || ca.length < 1 || ca.length > 128 ||
      typeof chain !== 'string' || !(CHAINS as readonly string[]).includes(chain) ||
      (metric !== 'fresh' && metric !== 't100' && metric !== 'trackerBuy' && metric !== 'trackerSell') || !finite(value) ||
      !Number.isSafeInteger(responseAt) || (responseAt as number) <= 0) return null;
  if (metric === 'fresh' && (value < 0 || value > 100)) return null;
  const capturedAt = field(snapshotRaw, 'capturedAt');
  const symbol = field(snapshotRaw, 'symbol');
  const marketCap = field(snapshotRaw, 'marketCap');
  const marketCapAt = field(snapshotRaw, 'marketCapAt');
  const freshPct = field(snapshotRaw, 'freshPct');
  const freshSource = metric === 'fresh' ? field(snapshotRaw, 'freshSource') : undefined;
  // Unknown explicit labels are not interchangeable with an unattributed legacy reading.
  if (freshSource !== undefined && freshSource !== 'nansen' && freshSource !== 'gmgn' &&
      freshSource !== 'solanaFw' && freshSource !== 'evmFw') return null;
  const freshFirst = metric === 'fresh' ? field(snapshotRaw, 'freshFirst') : undefined;
  if (freshFirst !== undefined && (!finite(freshFirst) || freshFirst < 0 || freshFirst > 100 || !freshSource)) return null;
  const t100Multiple = field(snapshotRaw, 't100Multiple');
  const holders = field(snapshotRaw, 'holders');
  const t100First = field(snapshotRaw, 't100First');
  const firstObservedAt = field(snapshotRaw, 'firstObservedAt');
  if (freshFirst !== undefined && firstObservedAt === undefined) return null;
  if (firstObservedAt !== undefined && (!finite(firstObservedAt) || !Number.isSafeInteger(firstObservedAt) ||
      firstObservedAt <= 0 || firstObservedAt > (responseAt as number) ||
      !(freshFirst !== undefined || (metric === 't100' && finite(t100First) && t100First > 0)))) return null;
  const t100Previous = field(snapshotRaw, 't100Previous');
  const t100HistoryWarning = field(snapshotRaw, 't100HistoryWarning');
  const lf = field(snapshotRaw, 'lf');
  const trackedHoldingPct = field(snapshotRaw, 'trackedHoldingPct');
  const trackerBuyerRaw = field(snapshotRaw, 'trackerBuyer');
  let trackerBuyer: AlertMetricObservation['snapshot']['trackerBuyer'];
  if (trackerBuyerRaw !== undefined && trackerBuyerRaw !== null) {
    const name = field(trackerBuyerRaw, 'name');
    const address = field(trackerBuyerRaw, 'address');
    if (typeof name !== 'string' || name.length > 128 ||
        (address !== undefined && (typeof address !== 'string' || address.length < 1 || address.length > 128))) return null;
    trackerBuyer = typeof address === 'string' ? { name, address } : { name };
  }
  const iconUrlRaw = field(snapshotRaw, 'iconUrl');
  const iconUrl = typeof iconUrlRaw === 'string' && iconUrlRaw.length <= 2048
    ? validatedIconUrl(iconUrlRaw)
    : undefined;
  const xHandleRaw = field(snapshotRaw, 'xHandle');
  const xHandle = typeof xHandleRaw === 'string' && /^[A-Za-z0-9_]{1,15}$/.test(xHandleRaw)
    ? xHandleRaw
    : undefined;
  const tracked = parseTrackedMetadata(field(snapshotRaw, 'tracked'));
  if (!Number.isSafeInteger(capturedAt) || (capturedAt as number) <= 0 ||
      (symbol !== null && typeof symbol !== 'string') ||
      !nullableNumber(marketCap) || !nullableNumber(marketCapAt) || !nullableNumber(freshPct) ||
      !nullableNumber(t100Multiple) || !nullableNumber(lf) || !nullableNumber(trackedHoldingPct) ||
      (holders !== undefined && !nullableNumber(holders)) ||
      (t100First !== undefined && !nullableNumber(t100First))) return null;
  const rawOrigin = field(raw, 'origin');
  const origin = rawOrigin === 'market' || rawOrigin === 'wallet' || rawOrigin === 'fomo'
    ? rawOrigin
    : (metric === 'trackerBuy' || metric === 'trackerSell')
      ? trackerBuyer?.address ? 'wallet' : 'fomo'
      : 'market';
  return {
    id: id as number,
    ca,
    chain: chain as AlertMetricObservation['chain'],
    metric,
    value,
    responseAt: responseAt as number,
    snapshot: {
      capturedAt: capturedAt as number,
      symbol: symbol as string | null,
      marketCap,
      marketCapAt,
      freshPct,
      ...(freshSource !== undefined ? { freshSource } : {}),
      ...(freshFirst === undefined ? {} : { freshFirst }),
      ...(firstObservedAt === undefined ? {} : { firstObservedAt }),
      t100Multiple,
      ...(holders === undefined ? {} : { holders: holders as number | null }),
      ...(t100First === undefined ? {} : { t100First: t100First as number | null }),
      ...(metric === 't100' && finite(t100Previous) ? { t100Previous } : {}),
      ...(metric === 't100' && (t100HistoryWarning === 'revised' || t100HistoryWarning === 'unverified')
        ? { t100HistoryWarning } : {}),
      lf,
      trackedHoldingPct,
      ...(trackerBuyer ? { trackerBuyer } : {}),
      ...(iconUrl ? { iconUrl } : {}),
      ...(xHandle ? { xHandle } : {}),
      ...(tracked ? { tracked } : {}),
    } satisfies AlertMetricSnapshot,
    origin,
  };
}

function responseKind(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  const causeText = cause instanceof Error
    ? `${cause.name}: ${cause.message}`
    : cause === undefined
      ? ''
      : String(cause);
  return `${error.name}: ${error.message}${causeText ? ` cause=${causeText}` : ''}`;
}

function bodyPreview(body: unknown, limit = 500): string {
  try {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
  } catch {
    return '<unstringifiable>';
  }
}
function parseRules(raw: unknown): TelegramAlertRules | null {
  const fwGrowthPct = field(raw, 'fwGrowthPct');
  const minFwPct = field(raw, 'minFwPct');
  const t100GrowthPct = field(raw, 't100GrowthPct');
  const rawMinMcK = field(raw, 'minMcK');
  const rawMaxMcK = field(raw, 'maxMcK');
  const minMcK = rawMinMcK === undefined ? -1 : rawMinMcK;
  const maxMcK = rawMaxMcK === undefined ? -1 : rawMaxMcK;
  const rawMinHolders = field(raw, 'minHolders');
  const rawMaxHolders = field(raw, 'maxHolders');
  const minHolders = rawMinHolders === undefined ? -1 : rawMinHolders;
  const maxHolders = rawMaxHolders === undefined ? -1 : rawMaxHolders;
  const trackerBuyingK = field(raw, 'trackerBuyingK');
  if (!finite(fwGrowthPct) || fwGrowthPct < 0 || !finite(minFwPct) || minFwPct < 0 || minFwPct > 100 ||
      !finite(t100GrowthPct) || t100GrowthPct < 0 || !finite(minMcK) || (minMcK !== -1 && minMcK < 0) ||
      !finite(maxMcK) || (maxMcK !== -1 && maxMcK < 0) ||
      (minMcK >= 0 && maxMcK >= 0 && minMcK > maxMcK) ||
      !finite(minHolders) || (minHolders !== -1 && !Number.isSafeInteger(minHolders)) || minHolders < -1 ||
      !finite(maxHolders) || (maxHolders !== -1 && !Number.isSafeInteger(maxHolders)) || maxHolders < -1 ||
      (minHolders >= 0 && maxHolders >= 0 && minHolders > maxHolders) ||
      !finite(trackerBuyingK) || trackerBuyingK < 0) return null;
  return { fwGrowthPct, minFwPct, t100GrowthPct, minMcK, maxMcK, minHolders, maxHolders, trackerBuyingK };
}

export class MonitorAlerts {
  private readonly rules: Record<Source, TelegramAlertRules> = {
    A: { ...DEFAULT_TELEGRAM_ALERT_RULES },
    B: { ...DEFAULT_TELEGRAM_ALERT_RULES },
  };
  private readonly fomoRules: Record<Source, TelegramAlertRules> = {
    A: { ...DEFAULT_TELEGRAM_ALERT_RULES },
    B: { ...DEFAULT_TELEGRAM_ALERT_RULES },
  };
  constructor(
    private readonly store: MonitorStore,
    private readonly config: MonitorConfig,
    private readonly bot: TelegramBot,
    private readonly fetcher: Fetcher = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async tick(): Promise<void> {
    for (let page = 0; page < 10; page += 1) {
      if (!await this.consumeSource('A', this.config.apiAUrl)) break;
    }
    if (this.config.apiBUrl && this.config.apiBUrl !== this.config.apiAUrl) {
      await this.consumeSource('B', this.config.apiBUrl);
    }
    await this.sendPending();
  }

  private async consumeSource(source: Source, baseUrl: string): Promise<boolean> {
    const cursor = this.store.alertCursor(source);
    const notifyNotBeforeMs = source === 'A' ? this.config.alertANotBeforeMs : 0;
    const endpoint = new URL('/api/monitor/alerts', baseUrl);
    endpoint.searchParams.set('afterId', String(cursor));
    endpoint.searchParams.set('limit', String(PAGE_SIZE));
    let stage = 'fetch';
    try {
      const response = await this.fetcher(endpoint, {
        headers: { Authorization: `Bearer ${this.config.apiToken}` },
        signal: AbortSignal.timeout(5_000),
      });
      stage = 'body';
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        throw new Error(`feed_body_status_${response.status}: ${describeError(error)}`, { cause: error });
      }
      const rawObservations = field(body, 'observations');
      if (!response.ok || !Array.isArray(rawObservations)) {
        throw new Error(`feed_http_${response.status}: ${bodyPreview(body)}`);
      }
      stage = 'validate';
      const observations: AlertMetricObservation[] = [];
      let previousId = cursor;
      let pageHighId = cursor;
      let skipped = 0;
      for (const raw of rawObservations) {
        const rawId = field(raw, 'id');
        if (Number.isSafeInteger(rawId) && (rawId as number) > pageHighId) pageHighId = rawId as number;
        const observation = parseObservation(raw);
        if (observation === null) {
          skipped += 1;
          const snapshot = field(raw, 'snapshot');
          const keys = typeof snapshot === 'object' && snapshot !== null
            ? Object.keys(snapshot).slice(0, 12).join(',')
            : typeof snapshot;
          console.error(
            `[monitor] alert feed ${source} skipped malformed observation id=${String(rawId)}` +
            ` ca=${String(field(raw, 'ca')).slice(0, 24)} metric=${String(field(raw, 'metric'))}` +
            ` snapshotKeys=${keys} raw=${bodyPreview(raw, 300)}`,
          );
          continue;
        }
        if (observation.id <= previousId) {
          skipped += 1;
          console.error(
            `[monitor] alert feed ${source} skipped out-of-order observation id=${observation.id}` +
            ` after=${previousId}`,
          );
          continue;
        }
        observations.push(observation);
        previousId = observation.id;
      }
      if (skipped > 0) {
        console.error(`[monitor] alert feed ${source} skipped ${skipped} observation(s) through id ${pageHighId}`);
      }
      this.rules[source] = parseRules(field(body, 'telegramAlertRules')) ?? this.rules[source];
      this.fomoRules[source] = parseRules(field(body, 'fomoTelegramAlertRules')) ?? this.rules[source];
      stage = 'commit';
      const committedCursor = this.store.commitAlertObservations(
        source, observations, this.rules[source], this.fomoRules[source], pageHighId,
        notifyNotBeforeMs,
      );
      stage = 'ack';
      await this.acknowledgeSource(baseUrl, committedCursor);
      return notifyNotBeforeMs > 0 && committedCursor > cursor &&
        observations.length === PAGE_SIZE &&
        observations.every((observation) => observation.responseAt < notifyNotBeforeMs);
    } catch (error) {
      console.error(`[monitor] alert feed ${source} failed stage=${stage} error=${describeError(error)}`);
      return false;
    }
  }

  private async acknowledgeSource(baseUrl: string, throughId: number): Promise<void> {
    const response = await this.fetcher(new URL('/api/monitor/alerts/ack', baseUrl), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ throughId }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`ack_http_${response.status}`);
  }

  private async refreshAlertFromGmgn(alert: TelegramAlert): Promise<TelegramAlert> {
    const baseUrl = alert.source === 'B' && this.config.apiBUrl ? this.config.apiBUrl : this.config.apiAUrl;
    if (!baseUrl) return alert;
    try {
      const response = await this.fetcher(new URL('/api/monitor/alerts/refresh-gmgn', baseUrl), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ chain: alert.chain, ca: alert.ca }),
        signal: AbortSignal.timeout(GMGN_REFRESH_TIMEOUT_MS),
      });
      if (!response.ok) return alert;
      const body: unknown = await response.json();
      const next: TelegramAlert = { ...alert };
      const symbol = field(body, 'symbol');
      if (typeof symbol === 'string' && symbol.trim().length > 0 && symbol.trim().length <= 128) {
        next.symbol = symbol.trim();
      }
      const marketCap = field(body, 'marketCap');
      const refreshedAt = field(body, 'refreshedAt');
      if (finite(marketCap) && marketCap > 0) {
        next.marketCap = marketCap;
        if (typeof refreshedAt === 'number' && Number.isSafeInteger(refreshedAt) && refreshedAt > 0) {
          next.marketCapAt = refreshedAt;
        }
      }
      const holders = field(body, 'holders');
      if (typeof holders === 'number' && Number.isSafeInteger(holders) && holders >= 0) {
        next.holders = holders;
      }
      const xHandle = field(body, 'xHandle');
      if (typeof xHandle === 'string' && X_HANDLE_RE.test(xHandle)) {
        next.xHandle = xHandle;
      }
      const iconUrl = field(body, 'iconUrl');
      if (typeof iconUrl === 'string' && iconUrl.length <= 2048) {
        const validIcon = validatedIconUrl(iconUrl);
        if (validIcon) next.iconUrl = validIcon;
      }
      return next;
    } catch {
      return alert;
    }
  }

  private async sendPending(): Promise<void> {
    if (!this.bot.configured) return;
    for (const pending of this.store.pendingTelegramAlerts(this.now(), OUTBOX_BATCH_SIZE)) {
      if (pending.payload.source === 'A' && pending.payload.trigger.responseAt < this.config.alertANotBeforeMs) {
        this.store.markTelegramAlertSuppressed(pending.alertId, 'before_feed_recovery');
        continue;
      }
      if (!this.store.markTelegramAlertSending(pending.alertId)) continue;
      try {
        const payload = pending.sentParts === 0
          ? await this.refreshAlertFromGmgn(pending.payload)
          : pending.payload;
        await this.bot.send(payload, {
          sentParts: pending.sentParts,
          deliveryMode: pending.deliveryMode,
          onPartSent: (sentParts, deliveryMode) => {
            if (!this.store.markTelegramAlertPartSent(pending.alertId, sentParts, deliveryMode)) {
              throw new Error('telegram_alert_progress_conflict');
            }
          },
        });
        this.store.markTelegramAlertSent(pending.alertId, this.now());
      } catch (error) {
        const kind = responseKind(error);
        if (error instanceof TelegramSendError && error.deliveryStatus === 'rejected') {
          if (error.retryable) {
            const retryAfterMs = error.retryDelayMs ?? 0;
            const backoffMs = Math.min(3_600_000, 15_000 * 2 ** Math.min(pending.attempts, 8));
            this.store.markTelegramAlertFailure(
              pending.alertId,
              this.now() + Math.max(backoffMs, retryAfterMs),
              kind,
            );
          } else {
            this.store.markTelegramAlertRejected(pending.alertId, kind);
          }
        } else {
          this.store.markTelegramAlertUncertain(pending.alertId, kind);
        }
        break;
      }
    }
  }
}
