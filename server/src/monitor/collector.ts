import { stat } from 'node:fs/promises';
import type { MonitorConfig } from './config.js';
import { parseHeliusBilling, parseRpcKeys, type RpcKeyInventory } from './rpc-key-inventory.js';
import type {
  FomoApiHealthStatus,
  FomoApiSample,
  FomoProdHealthStatus,
  MetricSample,
  ServiceSample,
  SolanaFwRunSample,
  SolanaFwStats,
  SolanaRpcEndpointStatus,
} from './types.js';
import { MonitorStore } from './store.js';

interface RpcUsageMetric {
  provider: 'evm' | 'solana';
  source: 'application' | 'fomo';
  chain: string;
  endpointIndex: number;
  requests: number;
  successes: number;
  failures: number;
  creditExhausted: number;
  endpointId?: string;
  keyId?: string;
  lastAt: number | null;
  retiredUntil?: number | null;
  retiredReason?: string | null;
  lastSuccessfulAt: number | null;
  lastCreditExhaustedAt: number | null;
}

interface CollectedMetric extends MetricSample {
  rpcEndpointId?: string;
  rpcKeyId?: string;
  rpcEndpointIndex?: number;
  rpcSuccesses?: number;
  rpcFailures?: number;
  rpcCreditExhausted?: number;
  rpcRetiredUntil?: number | null;
  rpcRetiredReason?: string | null;
  rpcLastSuccessfulAt?: number | null;
  rpcLastCreditExhaustedAt?: number | null;
  heliusProjectId?: string | null;
  heliusEndpointIndexes?: number[];
  heliusFetchedAtMs?: number | null;
}


type Fetcher = typeof fetch;

function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return Reflect.get(value, key);
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function finiteNonNegativeInteger(value: unknown): value is number {
  return finiteNonNegative(value) && Number.isInteger(value);
}

function fomoHealthStatus(value: unknown): FomoApiHealthStatus {
  return value === 'operational' || value === 'degraded' || value === 'down' || value === 'budget_exhausted'
    ? value : 'unknown';
}

function heliusErrorDetail(error: string): string {
  if (error === 'project_ids_not_configured') {
    return 'Configure HELIUS_PROJECT_IDS in the order of the Helius endpoints in the Solana RPC pool.';
  }
  if (error === 'project_id_count_mismatch') return 'HELIUS_PROJECT_IDS must match the Helius endpoints or the full Solana RPC list, in order.';
  if (error === 'rpc_api_key_missing') return 'A configured Solana RPC endpoint has no API key.';
  if (error === 'invalid_project_id') return 'A configured Helius project ID is invalid.';
  if (error === 'helius_http_400') return 'The Helius project ID does not match the endpoint API key.';
  if (error === 'helius_http_401') return 'The Helius API key is missing or invalid.';
  if (error === 'helius_http_403') return 'Enable the Helius Admin API for this project.';
  if (error === 'helius_http_429') return 'Helius Admin API rate limit reached; the previous balance is retained.';
  return 'Helius Admin API balance is unavailable or could not be refreshed.';
}


function parseRpcUsageMetric(raw: unknown): RpcUsageMetric | null {
  const provider = field(raw, 'provider');
  const source = field(raw, 'source');
  const chain = field(raw, 'chain');
  const endpointIndex = field(raw, 'endpointIndex');
  const endpointId = field(raw, 'endpointId');
  const keyId = field(raw, 'keyId');
  const requests = field(raw, 'requests');
  const successes = field(raw, 'successes');
  const failures = field(raw, 'failures');
  const creditExhausted = field(raw, 'creditExhausted');
  const lastAt = field(raw, 'lastAt');
  const retiredUntil = field(raw, 'retiredUntil');
  const retiredReason = field(raw, 'retiredReason');
  const lastSuccess = field(raw, 'lastSuccessfulAt');
  const lastExhaustion = field(raw, 'lastCreditExhaustedAt');
  const normalizedLastAt = lastAt === null ? null : finiteNonNegative(lastAt) ? lastAt : undefined;
  const normalizedRetiredUntil = retiredUntil === undefined || retiredUntil === null
    ? null
    : finiteNonNegative(retiredUntil) ? retiredUntil : null;
  const normalizedRetiredReason = typeof retiredReason === 'string' && retiredReason.length > 0 ? retiredReason : null;
  const normalizedEndpointId = typeof endpointId === 'string' && /^[a-f0-9]{64}$/.test(endpointId)
    ? endpointId
    : undefined;
  if ((provider !== 'evm' && provider !== 'solana') ||
      (source !== 'application' && source !== 'fomo') ||
      typeof chain !== 'string' || chain.length === 0 ||
      !finiteNonNegative(endpointIndex) || !Number.isInteger(endpointIndex) ||
      !finiteNonNegative(requests) || !finiteNonNegative(successes) ||
      !finiteNonNegative(failures) || !finiteNonNegative(creditExhausted) ||
      normalizedLastAt === undefined ||
      (provider === 'solana' && normalizedEndpointId === undefined)) return null;
  return {
    provider,
    source,
    chain,
    endpointIndex,
    requests,
    successes,
    failures,
    creditExhausted,
    lastAt: normalizedLastAt,
    retiredUntil: normalizedRetiredUntil,
    retiredReason: normalizedRetiredReason,
    lastSuccessfulAt: finiteNonNegativeInteger(lastSuccess) ? lastSuccess : null,
    lastCreditExhaustedAt: finiteNonNegativeInteger(lastExhaustion) ? lastExhaustion : null,
    ...(normalizedEndpointId === undefined ? {} : { endpointId: normalizedEndpointId }),
    ...(provider === 'solana' && typeof keyId === 'string' && /^[a-f0-9]{64}$/.test(keyId) ? { keyId } : {}),
  };
}

interface SetupFreshness {
  trackedCaCount: number;
  latestFwSuccessAt: number | null;
  latestT100SuccessAt: number | null;
  fwFreshCount: number | null | undefined;
  fwStaleCount: number | null | undefined;
  fwUnknownCount: number | null | undefined;
  t100FreshCount: number | null | undefined;
  t100StaleCount: number | null | undefined;
  t100UnknownCount: number | null | undefined;
}

function setupFreshness(value: unknown): SetupFreshness | null {
  const trackedCaCount = field(value, 'trackedCaCount');
  const latestFwSuccessAt = field(value, 'latestFwSuccessAt');
  const latestT100SuccessAt = field(value, 'latestT100SuccessAt');
  const counts = ['fwFreshCount', 'fwStaleCount', 'fwUnknownCount', 't100FreshCount', 't100StaleCount', 't100UnknownCount']
    .map((key) => field(value, key));
  if (!finiteNonNegativeInteger(trackedCaCount) ||
      (latestFwSuccessAt !== null && !finiteNonNegative(latestFwSuccessAt)) ||
      (latestT100SuccessAt !== null && !finiteNonNegative(latestT100SuccessAt)) ||
      counts.some((count) => count !== undefined && !finiteNonNegativeInteger(count))) return null;
  return {
    trackedCaCount, latestFwSuccessAt, latestT100SuccessAt,
    fwFreshCount: counts[0] as number | null, fwStaleCount: counts[1] as number | null,
    fwUnknownCount: counts[2] as number | null, t100FreshCount: counts[3] as number | null,
    t100StaleCount: counts[4] as number | null, t100UnknownCount: counts[5] as number | null,
  };
}

function nansenService(
  id: string,
  name: string,
  status: ServiceSample['status'],
  now: number,
  detail: string,
): ServiceSample {
  return { id, name, scope: 'Nansen', status, checkedAt: new Date(now).toISOString(), latencyMs: null, detail };
}




export class MonitorCollector {
  constructor(
    private readonly store: MonitorStore,
    private readonly config: MonitorConfig,
    private readonly fetcher: Fetcher = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async collect(): Promise<void> {
    const ts = this.now();
    const serviceProbes = [
      this.probe('monitor', 'Monitor service', 'Monitor', `http://127.0.0.1:${this.config.port}/healthz`, true),
      this.probe('api-a', 'Instance A API', 'API', `${this.config.apiAUrl}/api/health`, true),
      ...(this.config.apiBUrl ? [this.probe('api-b', 'Instance B API', 'API', `${this.config.apiBUrl}/api/health`, true)] : []),
      this.probe('web-a', 'Instance A web', 'Web', this.config.webAUrl, false),
      ...(this.config.webBUrl ? [this.probe('web-b', 'Instance B web', 'Web', this.config.webBUrl, false)] : []),
      this.probe('gateway', 'Request gateway', 'Gateway', `${this.config.gatewayUrl}/health`, true),
      this.probe('chrome-a', 'Instance A browser', 'Browser', this.config.chromeAUrl, false),
      ...(this.config.chromeBUrl ? [this.probe('chrome-b', 'Instance B browser', 'Browser', this.config.chromeBUrl, false)] : []),
      this.probe('gateway-chrome', 'Gateway browser', 'Browser', this.config.gatewayChromeUrl, false),
      this.probe('public-https', 'Public HTTPS / Caddy', 'Ingress', this.config.publicSiteUrl, false),
      this.heartbeat('fomo-watch', 'FOMO watcher', this.config.fomoHeartbeatPath, 90_000, ts),
      this.heartbeat('wallet-watch', 'Wallet watcher', this.config.walletHeartbeatPath, 300_000, ts),
    ];
    const [services, fomoProdProbe] = await Promise.all([
      Promise.all(serviceProbes),
      this.probeFomoProd(),
    ]);
    services.push(fomoProdProbe.service);
    services.push(...await this.nansenServices(ts));

    const telemetryProbes = [
      this.fetchPrivateMetrics('api-a-telemetry', 'Instance A telemetry', `${this.config.apiAUrl}/api/monitor/metrics`),
      ...(this.config.apiBUrl ? [this.fetchPrivateMetrics('api-b-telemetry', 'Instance B telemetry', `${this.config.apiBUrl}/api/monitor/metrics`)] : []),
      this.fetchPrivateMetrics('gateway-telemetry', 'Gateway telemetry', `${this.config.gatewayUrl}/monitor/metrics`),
    ];
    const telemetry = await Promise.all(telemetryProbes);
    const collected = telemetry.flatMap((result) => result.metrics);
    const fomoApiSamples = telemetry.flatMap((result) => result.fomoApiSamples);
    const solanaEndpoints = this.extractSolanaEndpointStatuses(collected);
    const metrics = this.aggregateSolanaMetrics(this.aggregateHeliusMetrics(collected));
    services.push(...telemetry.map((result) => result.service));
    this.store.recordServices(services, ts);
    this.store.recordMetrics(metrics, ts);
    this.store.recordFomoApiSamples(fomoApiSamples, ts);
    const inventories = telemetry.map(({ inventory }) => inventory);
    this.store.setOpsTelemetry(solanaEndpoints, fomoProdProbe.health, ts, inventories);
    for (const result of telemetry) {
      if (result.solanaFw) this.store.recordSolanaFw(result.solanaFw, ts);
    }
    this.store.prune(ts);
  }

  private async probeFomoProd(): Promise<{ service: ServiceSample; health: FomoProdHealthStatus | null }> {
    const started = this.now();
    try {
      const response = await this.fetcher(this.config.fomoProdUrl, { signal: AbortSignal.timeout(5_000) });
      const latencyMs = Math.max(0, this.now() - started);
      const body: unknown = await response.json().catch(() => null);
      const ok = field(body, 'ok') === true;
      const guardState = field(field(body, 'guard'), 'state');
      const tokenExpiresInSeconds = field(body, 'tokenExpiresInSeconds');
      const hasValidToken = typeof tokenExpiresInSeconds === 'number' && tokenExpiresInSeconds > 0;
      const budgetPacing = response.status === 503 && guardState === 'budget_exhausted' && hasValidToken;
      const status = budgetPacing
        ? 'healthy'
        : response.status >= 500
          ? 'down'
          : response.ok && ok
            ? 'healthy'
            : 'degraded';
      const failoverCountRaw = field(body, 'failoverCount');
      const lastFailoverAtRaw = field(body, 'lastFailoverAt');
      const lastFailoverReasonRaw = field(body, 'lastFailoverReason');
      const backupConfigured = field(body, 'backupConfigured') === true;
      const checkedAtRaw = field(body, 'checkedAt');
      const health: FomoProdHealthStatus | null = body !== null && typeof body === 'object'
        ? {
          ok,
          failoverCount: finiteNonNegativeInteger(failoverCountRaw) ? failoverCountRaw : 0,
          lastFailoverAt: finiteNonNegativeInteger(lastFailoverAtRaw) ? lastFailoverAtRaw : null,
          lastFailoverReason: typeof lastFailoverReasonRaw === 'string' && lastFailoverReasonRaw.length > 0 ? lastFailoverReasonRaw : null,
          backupConfigured,
          checkedAt: finiteNonNegativeInteger(checkedAtRaw) ? checkedAtRaw : Math.floor(started / 1000),
        }
        : null;
      const detail = budgetPacing
        ? 'HTTP OK (guard=budget_exhausted)'
        : response.ok
          ? (ok ? 'HTTP OK' : `FOMO guard=${typeof guardState === 'string' ? guardState : 'unready'}`)
          : typeof guardState === 'string' && guardState !== 'ready'
            ? `HTTP ${response.status} (guard=${guardState})`
            : `HTTP ${response.status}`;
      return {
        service: {
          id: 'fomo-prod',
          name: 'FOMO prod bridge',
          scope: 'FOMO',
          status,
          checkedAt: new Date(started).toISOString(),
          latencyMs,
          detail,
        },
        health,
      };
    } catch (error) {
      const kind = error instanceof Error ? error.name : 'Error';
      return {
        service: {
          id: 'fomo-prod',
          name: 'FOMO prod bridge',
          scope: 'FOMO',
          status: 'down',
          checkedAt: new Date(started).toISOString(),
          latencyMs: Math.max(0, this.now() - started),
          detail: `Probe failed: ${kind}`,
        },
        health: null,
      };
    }
  }

  private async probe(id: string, name: string, scope: string, url: string, json: boolean): Promise<ServiceSample> {
    const started = this.now();
    try {
      const response = await this.fetcher(url, { signal: AbortSignal.timeout(5_000) });
      const latencyMs = Math.max(0, this.now() - started);
      let body: unknown = null;
      if (json) body = await response.json().catch(() => null);
      else await response.body?.cancel();
      const healthy = field(body, 'healthy');
      const ok = field(body, 'ok');
      const state = field(body, 'status');
      const healthyPayload = healthy !== false && ok !== false && state !== 'degraded';
      const status = response.status >= 500 ? 'down' : response.ok && healthyPayload ? 'healthy' : 'degraded';
      return {
        id,
        name,
        scope,
        status,
        checkedAt: new Date(started).toISOString(),
        latencyMs,
        detail: response.ok ? (healthyPayload ? 'HTTP OK' : 'Application reports degraded') : `HTTP ${response.status}`,
      };
    } catch (error) {
      const kind = error instanceof Error ? error.name : 'Error';
      return {
        id,
        name,
        scope,
        status: 'down',
        checkedAt: new Date(started).toISOString(),
        latencyMs: Math.max(0, this.now() - started),
        detail: `Probe failed: ${kind}`,
      };
    }
  }

  private async heartbeat(id: string, name: string, path: string, ttlMs: number, now: number): Promise<ServiceSample> {
    try {
      const info = await stat(path);
      const ageMs = Math.max(0, now - info.mtimeMs);
      const status = ageMs <= ttlMs ? 'healthy' : 'down';
      return {
        id,
        name,
        scope: 'Watcher',
        status,
        checkedAt: new Date(now).toISOString(),
        latencyMs: null,
        detail: `Heartbeat ${Math.floor(ageMs / 1_000)}s ago`,
      };
    } catch {
      return {
        id,
        name,
        scope: 'Watcher',
        status: 'unknown',
        checkedAt: new Date(now).toISOString(),
        latencyMs: null,
        detail: 'Heartbeat file unavailable',
      };
    }
  }

  private async fetchPrivateMetrics(
    id: string,
    name: string,
    url: string,
  ): Promise<{ service: ServiceSample; metrics: CollectedMetric[]; fomoApiSamples: FomoApiSample[]; solanaFw?: SolanaFwStats; inventory: RpcKeyInventory }> {
    const started = this.now();
    try {
      const response = await this.fetcher(url, {
        headers: { Authorization: `Bearer ${this.config.apiToken}` },
        signal: AbortSignal.timeout(5_000),
      });
      const body: unknown = await response.json().catch(() => null);
      const expectedPayload = id === 'gateway-telemetry'
        ? field(body, 'credits') !== undefined || Array.isArray(field(body, 'gmgnKeys')) ||
          field(body, 'nansenAccount') !== undefined
        : Array.isArray(field(body, 'rpcUsage'));
      if (!response.ok || !expectedPayload) throw new Error(`HTTP ${response.status}`);
      const instance = id === 'api-a-telemetry' ? 'A' : 'B';
      const metrics = id === 'gateway-telemetry'
        ? [
          ...this.gatewayMetrics(body),
          ...this.rpcMetrics(body, 'gateway'),
          ...this.nansenAccountMetrics(field(body, 'nansenAccount'), this.now()),
        ]
        : [
          ...this.rpcMetrics(body, `api-${instance.toLowerCase()}`),
          ...this.heliusMetrics(body),
        ];
      const fomoApiSamples = id === 'gateway-telemetry' ? [] : this.fomoApiSamples(body, instance);
      const solanaFw = id === 'gateway-telemetry' ? this.parseSolanaFwStats(field(body, 'solanaFw'), started) : undefined;
      const keys = parseRpcKeys(field(body, 'rpcKeys'));
      const billing = id === 'gateway-telemetry' ? undefined : parseHeliusBilling(keys, field(body, 'heliusUsage'), this.now());
      return {
        service: {
          id,
          name,
          scope: 'Telemetry',
          status: 'healthy',
          checkedAt: new Date(started).toISOString(),
          latencyMs: Math.max(0, this.now() - started),
          detail: 'Private metrics endpoint reachable',
        },
        metrics,
        fomoApiSamples,
        inventory: { source: id, keys, ...(billing ? { billing } : {}) },
        ...(solanaFw ? { solanaFw } : {}),
      };
    } catch (error) {
      const kind = error instanceof Error && error.message.startsWith('HTTP ') ? error.message : error instanceof Error ? error.name : 'Error';
      return {
        service: {
          id,
          name,
          scope: 'Telemetry',
          status: 'down',
          checkedAt: new Date(started).toISOString(),
          latencyMs: Math.max(0, this.now() - started),
          detail: `Metrics scrape failed: ${kind}`,
        },
        metrics: [],
        fomoApiSamples: [],
        inventory: { source: id, keys: null },
      };
    }
  }

  private parseSolanaFwStats(raw: unknown, now: number): SolanaFwStats | undefined {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const walletAgeTotal = field(raw, 'walletAgeTotal');
    const walletAgeEstablished = field(raw, 'walletAgeEstablished');
    if (!finiteNonNegativeInteger(walletAgeTotal) || !finiteNonNegativeInteger(walletAgeEstablished)) return undefined;
    const rawRuns = field(raw, 'recentRuns');
    const recentRuns: SolanaFwRunSample[] = [];
    if (Array.isArray(rawRuns)) {
      for (const item of rawRuns) {
        const ts = field(item, 'ts');
        const ca = field(item, 'ca');
        const durMs = field(item, 'durMs');
        const credits = field(item, 'credits');
        const cacheHits = field(item, 'cacheHits');
        const checked = field(item, 'checked');
        if (
          finiteNonNegativeInteger(ts) &&
          typeof ca === 'string' && ca.length > 0 &&
          finiteNonNegativeInteger(durMs) &&
          finiteNonNegativeInteger(credits) &&
          finiteNonNegativeInteger(cacheHits) &&
          finiteNonNegativeInteger(checked)
        ) {
          recentRuns.push({ ts, ca, durMs, credits, cacheHits, checked });
        }
      }
    }
    const rawHealth = field(raw, 'health');
    let health: SolanaFwStats['health'];
    if (typeof rawHealth === 'object' && rawHealth !== null && !Array.isArray(rawHealth)) {
      const mode = field(rawHealth, 'mode');
      const intervalMs = field(rawHealth, 'intervalMs');
      const tracked = field(rawHealth, 'tracked');
      const due = field(rawHealth, 'due');
      const staleCount = field(rawHealth, 'staleCount');
      const lastPublishedAt = field(rawHealth, 'lastPublishedAt');
      const oldestOverdueMs = field(rawHealth, 'oldestOverdueMs');
      const checkedAt = field(rawHealth, 'checkedAt');
      if (
        (mode === 'off' || mode === 'shadow' || mode === 'prefer') &&
        finiteNonNegativeInteger(intervalMs) &&
        finiteNonNegativeInteger(tracked) &&
        finiteNonNegativeInteger(due) &&
        finiteNonNegativeInteger(staleCount) &&
        (lastPublishedAt === null || finiteNonNegativeInteger(lastPublishedAt)) &&
        finiteNonNegativeInteger(oldestOverdueMs) &&
        finiteNonNegativeInteger(checkedAt)
      ) {
        health = { mode, intervalMs, tracked, due, staleCount, lastPublishedAt, oldestOverdueMs, checkedAt };
      }
    }
    return {
      walletAgeTotal,
      walletAgeEstablished,
      updatedAt: new Date(now).toISOString(),
      recentRuns,
      ...(health ? { health } : {}),
    };
  }

  private rpcMetrics(body: unknown, instance: string): CollectedMetric[] {
    const usage = field(body, 'rpcUsage');
    if (!Array.isArray(usage)) return [];
    const result: CollectedMetric[] = [];
    for (const raw of usage) {
      const metric = parseRpcUsageMetric(raw);
      if (metric === null) continue;
      const provider = metric.provider === 'solana' ? 'Solana RPC' : `EVM RPC · ${metric.chain}`;
      const key = metric.provider === 'solana'
        ? `solana-endpoint:${metric.endpointId}`
        : `${instance}-${metric.source}-${metric.provider}-${metric.chain}-${metric.endpointIndex}`;
      const currentlyExhausted =
        (metric.retiredUntil != null && metric.retiredUntil > Date.now() && metric.retiredReason === 'credit_exhausted') ||
        (metric.lastCreditExhaustedAt != null &&
          (metric.lastSuccessfulAt == null || metric.lastCreditExhaustedAt > metric.lastSuccessfulAt));
      result.push({
        provider,
        key,
        label: `${instance.toUpperCase()} · ${metric.source === 'fomo' ? 'FOMO' : 'Application'} · ${metric.chain} RPC #${metric.endpointIndex + 1}`,
        unit: 'requests',
        used: metric.requests,
        remaining: null,
        limit: null,
        threshold: null,
        status: currentlyExhausted ? 'exhausted' : 'unknown',
        source: `${metric.successes} HTTP responses accepted, ${metric.failures} HTTP/transport failures since process start; JSON-RPC errors may still arrive via HTTP 2xx. Credit-exhaustion responses: ${metric.creditExhausted}. Provider balance is not exposed.`,
        updatedAt: metric.lastAt === null ? null : new Date(metric.lastAt).toISOString(),
        ...(metric.provider === 'solana' ? {
          rpcEndpointId: metric.endpointId,
          rpcKeyId: metric.keyId,
          rpcEndpointIndex: metric.endpointIndex,
          rpcSuccesses: metric.successes,
          rpcFailures: metric.failures,
          rpcCreditExhausted: metric.creditExhausted,
          rpcRetiredUntil: metric.retiredUntil ?? null,
          rpcRetiredReason: metric.retiredReason ?? null,
          rpcLastSuccessfulAt: metric.lastSuccessfulAt,
          rpcLastCreditExhaustedAt: metric.lastCreditExhaustedAt,
        } : {}),
      });
    }
    return result;
  }

  private fomoApiSamples(body: unknown, instance: 'A' | 'B'): FomoApiSample[] {
    const usage = field(body, 'fomoApiUsage');
    const sampledAtMs = field(usage, 'sampledAtMs');
    const upstream = field(usage, 'upstream');
    const endpoints = field(usage, 'endpoints');
    if (!finiteNonNegative(sampledAtMs) || !Array.isArray(endpoints)) return [];
    const apiStatus = fomoHealthStatus(field(upstream, 'apiStatus'));
    const liveDataStatus = fomoHealthStatus(field(upstream, 'liveDataStatus'));
    const samples: FomoApiSample[] = [];
    for (const raw of endpoints) {
      const endpoint = field(raw, 'endpoint');
      const operations = field(raw, 'operations');
      const attemptedOperations = field(raw, 'attemptedOperations');
      const attempts = field(raw, 'attempts');
      const attemptFailures = field(raw, 'attemptFailures');
      const successes = field(raw, 'successes');
      const noData = field(raw, 'noData');
      const incomplete = field(raw, 'incomplete');
      const failures = field(raw, 'failures');
      const deferred = field(raw, 'deferred');
      const lastOutcome = field(raw, 'lastOutcome');
      const lastOutcomeAtMs = field(raw, 'lastOutcomeAtMs');
      if ((endpoint !== 'balances' && endpoint !== 'swaps') ||
          !finiteNonNegativeInteger(operations) ||
          !finiteNonNegativeInteger(attemptedOperations) ||
          !finiteNonNegativeInteger(attempts) ||
          !finiteNonNegativeInteger(attemptFailures) ||
          !finiteNonNegativeInteger(successes) ||
          !finiteNonNegativeInteger(noData) ||
          !finiteNonNegativeInteger(incomplete) ||
          !finiteNonNegativeInteger(failures) ||
          !finiteNonNegativeInteger(deferred) ||
          (lastOutcome !== null && typeof lastOutcome !== 'string') ||
          (lastOutcomeAtMs !== null && !finiteNonNegative(lastOutcomeAtMs))) continue;
      samples.push({
        instance,
        endpoint,
        operations,
        attemptedOperations,
        attempts,
        attemptFailures,
        successes,
        noData,
        incomplete,
        failures,
        deferred,
        lastOutcome,
        lastOutcomeAtMs,
        sampledAtMs,
        upstreamApiStatus: apiStatus,
        upstreamLiveDataStatus: liveDataStatus,
        stale: false,
      });
    }
    return samples;
  }
  private heliusMetrics(body: unknown): CollectedMetric[] {
    const usage = field(body, 'heliusUsage');
    if (!Array.isArray(usage)) return [];
    const result: CollectedMetric[] = [];
    for (const raw of usage) {
      const projectId = field(raw, 'projectId');
      const endpointIndexesRaw = field(raw, 'endpointIndexes');
      const creditsUsedRaw = field(raw, 'creditsUsed');
      const remainingRaw = field(raw, 'remaining');
      const limitRaw = field(raw, 'limit');
      const fetchedAtMsRaw = field(raw, 'fetchedAtMs');
      const error = field(raw, 'error');
      if ((projectId !== null && typeof projectId !== 'string') ||
          !Array.isArray(endpointIndexesRaw) ||
          !endpointIndexesRaw.every((index) => finiteNonNegative(index) && Number.isInteger(index)) ||
          endpointIndexesRaw.length === 0 ||
          (creditsUsedRaw !== null && !finiteNonNegative(creditsUsedRaw)) ||
          (remainingRaw !== null && !finiteNonNegative(remainingRaw)) ||
          (limitRaw !== null && !finiteNonNegative(limitRaw)) ||
          (fetchedAtMsRaw !== null && !finiteNonNegative(fetchedAtMsRaw)) ||
          (error !== null && typeof error !== 'string')) continue;
      const updatedAt = fetchedAtMsRaw === null ? null : new Date(fetchedAtMsRaw).toISOString();
      const cycleStart = field(raw, 'cycleStart');
      const cycleEnd = field(raw, 'cycleEnd');
      const cycle = [cycleStart, cycleEnd].filter((date): date is string => typeof date === 'string').join('–');
      const errorDetail = typeof error === 'string' ? heliusErrorDetail(error) : '';
      result.push({
        provider: 'Helius',
        key: 'helius-balance',
        label: 'Helius project balance',
        unit: 'credits',
        used: creditsUsedRaw as number | null,
        remaining: remainingRaw as number | null,
        limit: limitRaw as number | null,
        threshold: null,
        status: remainingRaw === null ? 'unknown' : remainingRaw === 0 ? 'exhausted' : error === null ? 'ok' : 'stale',
        source: `Helius Admin API credit cycle${cycle === '' ? '' : ` ${cycle}`}.${errorDetail === '' ? '' : ` ${errorDetail}`}`,
        updatedAt,
        heliusProjectId: projectId,
        heliusEndpointIndexes: endpointIndexesRaw as number[],
        heliusFetchedAtMs: fetchedAtMsRaw as number | null,
      });
    }
    return result;
  }

  private aggregateHeliusMetrics(metrics: readonly CollectedMetric[]): CollectedMetric[] {
    const groups = new Map<string, CollectedMetric[]>();
    const other: CollectedMetric[] = [];
    for (const metric of metrics) {
      if (metric.heliusEndpointIndexes === undefined) {
        other.push(metric);
        continue;
      }
      const groupKey = metric.heliusProjectId ?? 'unconfigured';
      const group = groups.get(groupKey) ?? [];
      group.push(metric);
      groups.set(groupKey, group);
    }
    const ordered = [...groups.entries()].sort(([, left], [, right]) => {
      const leftIndex = Math.min(...left.flatMap((row) => row.heliusEndpointIndexes ?? []));
      const rightIndex = Math.min(...right.flatMap((row) => row.heliusEndpointIndexes ?? []));
      return leftIndex - rightIndex;
    });
    const aggregated = ordered.map(([, rows], index) => {
      const selected = [...rows].sort((left, right) =>
        (right.heliusFetchedAtMs ?? -1) - (left.heliusFetchedAtMs ?? -1))[0]!;
      const endpointIndexes = [...new Set(rows.flatMap((row) => row.heliusEndpointIndexes ?? []))].sort((a, b) => a - b);
      const endpointLabel = endpointIndexes.map((endpointIndex) => `RPC #${endpointIndex + 1}`).join(' + ');
      const { heliusProjectId: _projectId, heliusEndpointIndexes: _endpointIndexes, heliusFetchedAtMs: _fetchedAt, ...sample } = selected;
      return {
        ...sample,
        key: `helius-project-${index + 1}`,
        label: `Helius balance · ${endpointLabel}`,
      };
    });
    return [...other, ...aggregated];
  }

  private extractSolanaEndpointStatuses(metrics: readonly CollectedMetric[]): SolanaRpcEndpointStatus[] {
    const groups = new Map<string, CollectedMetric[]>();
    for (const metric of metrics) {
      if (metric.rpcEndpointId === undefined) continue;
      const group = groups.get(metric.rpcEndpointId) ?? [];
      group.push(metric);
      groups.set(metric.rpcEndpointId, group);
    }
    return [...groups.entries()]
      .sort(([leftId, left], [rightId, right]) => {
        const leftIndex = Math.min(...left.map((row) => row.rpcEndpointIndex ?? 0));
        const rightIndex = Math.min(...right.map((row) => row.rpcEndpointIndex ?? 0));
        return leftIndex - rightIndex || leftId.localeCompare(rightId);
      })
      .map(([endpointId, rows], index): SolanaRpcEndpointStatus => {
        let retired: CollectedMetric | undefined;
        let keyId: string | undefined;
        let lastSuccessfulAt = 0;
        let lastCreditExhaustedAt = 0;
        for (const row of rows) {
          keyId ??= row.rpcKeyId;
          if ((row.rpcRetiredUntil ?? 0) > (retired?.rpcRetiredUntil ?? 0)) retired = row;
          lastSuccessfulAt = Math.max(lastSuccessfulAt, row.rpcLastSuccessfulAt ?? 0);
          lastCreditExhaustedAt = Math.max(lastCreditExhaustedAt, row.rpcLastCreditExhaustedAt ?? 0);
        }
        return {
          endpointId,
          ...(keyId === undefined ? {} : { keyId }),
          endpointIndex: index + 1,
          requests: rows.reduce((sum, row) => sum + (row.used ?? 0), 0),
          successes: rows.reduce((sum, row) => sum + (row.rpcSuccesses ?? 0), 0),
          failures: rows.reduce((sum, row) => sum + (row.rpcFailures ?? 0), 0),
          creditExhausted: rows.reduce((sum, row) => sum + (row.rpcCreditExhausted ?? 0), 0),
          retiredUntil: retired?.rpcRetiredUntil ?? null,
          retiredReason: retired?.rpcRetiredReason ?? null,
          lastSuccessfulAt: lastSuccessfulAt || null,
          lastCreditExhaustedAt: lastCreditExhaustedAt || null,
          updatedAt: rows.map((row) => row.updatedAt).filter((value): value is string => value !== null).sort().at(-1) ?? null,
        };
      });
  }

  private aggregateSolanaMetrics(metrics: readonly CollectedMetric[]): MetricSample[] {
    const groups = new Map<string, CollectedMetric[]>();
    const other: MetricSample[] = [];
    for (const metric of metrics) {
      if (metric.rpcEndpointId === undefined) {
        other.push(metric);
        continue;
      }
      const group = groups.get(metric.rpcEndpointId) ?? [];
      group.push(metric);
      groups.set(metric.rpcEndpointId, group);
    }
    const ordered = [...groups.entries()].sort(([leftId, left], [rightId, right]) => {
      const leftIndex = Math.min(...left.map((row) => row.rpcEndpointIndex ?? 0));
      const rightIndex = Math.min(...right.map((row) => row.rpcEndpointIndex ?? 0));
      return leftIndex - rightIndex || leftId.localeCompare(rightId);
    });
    const aggregated = ordered.map(([, rows], index): MetricSample => {
      const successes = rows.reduce((sum, row) => sum + (row.rpcSuccesses ?? 0), 0);
      const failures = rows.reduce((sum, row) => sum + (row.rpcFailures ?? 0), 0);
      const exhausted = rows.reduce((sum, row) => sum + (row.rpcCreditExhausted ?? 0), 0);
      const used = rows.reduce((sum, row) => sum + (row.used ?? 0), 0);
      const updatedAt = rows.map((row) => row.updatedAt).filter((value): value is string => value !== null).sort().at(-1) ?? null;
      const now = Date.now();
      const currentlyExhausted = rows.some((row) =>
        (row.rpcRetiredUntil != null && row.rpcRetiredUntil > now && row.rpcRetiredReason === 'credit_exhausted') ||
        (row.rpcLastCreditExhaustedAt != null &&
          (row.rpcLastSuccessfulAt == null || row.rpcLastCreditExhaustedAt > row.rpcLastSuccessfulAt)),
      );
      const anySuccess = rows.some((row) => (row.rpcSuccesses ?? 0) > 0);
      return {
        provider: 'Solana RPC',
        key: `solana-rpc-${index + 1}`,
        label: `Solana RPC #${index + 1}`,
        unit: 'requests',
        used,
        remaining: null,
        limit: null,
        threshold: null,
        status: currentlyExhausted ? 'exhausted' : anySuccess ? 'ok' : 'unknown',
        source: `Aggregated ${rows.length} API instance/source counters: ${successes} HTTP responses accepted, ${failures} HTTP/transport failures, ${exhausted} credit-exhaustion responses since process start. Helius account balance is shown separately when project IDs are configured; request counters exclude wallet-watch traffic.`,
        updatedAt,
      };
    });
    return [...other, ...aggregated];
  }


  private nansenAccountMetrics(raw: unknown, sampledAt: number): MetricSample[] {
    if (raw === undefined) return [];
    const remaining = field(raw, 'remaining');
    const checkedAt = field(raw, 'checkedAt');
    const error = field(raw, 'error');
    const validBalance = finiteNonNegativeInteger(remaining);
    const validTimestamp = typeof checkedAt === 'string' && Number.isFinite(Date.parse(checkedAt));
    const fresh = validTimestamp &&
      Date.parse(checkedAt) <= sampledAt &&
      sampledAt - Date.parse(checkedAt) <= this.config.sampleIntervalMs * 3;
    const available = error === null && validBalance && validTimestamp && fresh;
    return [{
      provider: 'Nansen',
      key: 'account-balance',
      label: 'Nansen account balance',
      unit: 'credits',
      used: null,
      remaining: available ? remaining : null,
      limit: null,
      threshold: 1000,
      status: !available ? 'unknown' : remaining === 0 ? 'exhausted' : remaining <= 1000 ? 'low' : 'ok',
      source: available
        ? 'Actual Nansen upstream account credits remaining; free account endpoint.'
        : 'Actual Nansen account balance is currently unavailable; it is not treated as zero.',
      updatedAt: available ? checkedAt : null,
    }];
  }

  private gatewayMetrics(body: unknown): MetricSample[] {
    return [...this.nansenMetrics(field(body, 'credits')), ...this.gmgnMetrics(field(body, 'gmgnKeys'))];
  }

  private nansenMetrics(credits: unknown): MetricSample[] {
    const usedLedger = field(credits, 'used');
    const budget = field(credits, 'budget');
    const usedA = field(usedLedger, 'a');
    const usedB = field(usedLedger, 'b');
    if (!finiteNonNegative(budget) || !finiteNonNegative(usedA) || !finiteNonNegative(usedB)) return [];
    const capped = budget > 0;
    const used = usedA + usedB;
    const remaining = capped ? Math.max(0, budget - used) : null;
    return [{
      provider: 'Nansen',
      key: 'shared-daily',
      label: 'Nansen shared account · internal daily budget',
      unit: 'credits',
      used,
      remaining,
      limit: capped ? budget : null,
      threshold: capped ? this.config.nansenWarnRemaining : null,
      status: remaining === null ? 'unknown' : remaining === 0 ? 'exhausted' : remaining <= this.config.nansenWarnRemaining ? 'low' : 'ok',
      source: capped
        ? 'Gateway internal daily budget shared across callers; this is not the upstream Nansen account balance.'
        : 'Gateway budget is 0 (unlimited); upstream Nansen credit balance is not exposed by this integration.',
      updatedAt: new Date(this.now()).toISOString(),
    }];
  }


  private gmgnMetrics(rawKeys: unknown): MetricSample[] {
    if (!Array.isArray(rawKeys)) return [];
    const result: MetricSample[] = [];
    for (const raw of rawKeys) {
      const index = field(raw, 'index');
      const served = field(raw, 'served');
      const weight = field(raw, 'weight');
      if (!finiteNonNegative(index) || !Number.isInteger(index) ||
          !finiteNonNegative(served) || !finiteNonNegative(weight)) continue;
      result.push({
        provider: 'GMGN',
        key: `key-${index + 1}`,
        label: `GMGN key ${index + 1}`,
        unit: 'requests',
        used: served,
        remaining: null,
        limit: null,
        threshold: null,
        status: 'unknown',
        source: `Successful calls since gateway start; plan weight ${weight}. GMGN credit balance is not exposed by this integration.`,
        updatedAt: new Date(this.now()).toISOString(),
      });
    }
    return result;
  }

  private async nansenServices(now: number): Promise<ServiceSample[]> {
    const readJson = async (url: string): Promise<unknown> => {
      try {
        const response = await this.fetcher(url, { signal: AbortSignal.timeout(5_000) });
        return response.ok ? await response.json() : null;
      } catch {
        return null;
      }
    };
    const [apiA, apiB, gateway] = await Promise.all([
      readJson(`${this.config.apiAUrl}/api/health`),
      this.config.apiBUrl ? readJson(`${this.config.apiBUrl}/api/health`) : Promise.resolve(null),
      readJson(`${this.config.gatewayUrl}/health`),
    ]);
    const freshnessA = setupFreshness(field(apiA, 'nansen'));
    const freshnessB = this.config.apiBUrl ? setupFreshness(field(apiB, 'nansen')) : null;
    const instances: Array<{ suffix: 'a' | 'b'; name: string; stats: SetupFreshness | null }> = [
      { suffix: 'a', name: 'Instance A', stats: freshnessA },
      ...(this.config.apiBUrl ? [{ suffix: 'b' as const, name: 'Instance B', stats: freshnessB }] : []),
    ];
    const active = instances.some(({ stats }) => (stats?.trackedCaCount ?? 0) > 0);
    const result: ServiceSample[] = [];
    if (active) {
      const doors = field(gateway, 'doors');
      const browserReady = field(field(gateway, 'nansen'), 'browserReady');
      if (browserReady === null && doors === null) {
        result.push(nansenService(
          'nansen-browser', 'Nansen browser readiness', 'healthy', now,
          'Browser doors disabled (using API/RPC)',
        ));
      } else {
        const usableDoor = Array.isArray(doors) && doors.some((door) => {
          const state = field(door, 'state');
          return state === 'healthy' || state === 'probation';
        });
        const browser = browserReady === true || (browserReady === undefined && usableDoor);
        result.push(nansenService(
          'nansen-browser', 'Nansen browser readiness', browser ? 'healthy' : 'degraded', now,
          browser ? 'A usable browser door is ready' : 'No usable browser door is ready',
        ));
      }
    } else {
      result.push(nansenService('nansen-browser', 'Nansen browser readiness', 'unknown', now, 'No tracked CAs'));
    }

    for (const { suffix, name, stats } of instances) {
      const metrics = [
        {
          id: `nansen-fw-${suffix}`,
          name: `${name} Nansen FW successful data`,
          latest: stats?.latestFwSuccessAt ?? null,
          fresh: stats?.fwFreshCount ?? 0,
          stale: stats?.fwStaleCount ?? 0,
          unknown: stats?.fwUnknownCount ?? stats?.trackedCaCount ?? 0,
        },
        {
          id: `nansen-t100-${suffix}`,
          name: `${name} Nansen T100/LF successful data`,
          latest: stats?.latestT100SuccessAt ?? null,
          fresh: stats?.t100FreshCount ?? 0,
          stale: stats?.t100StaleCount ?? 0,
          unknown: stats?.t100UnknownCount ?? stats?.trackedCaCount ?? 0,
        },
      ];
      const tracked = stats?.trackedCaCount ?? 0;
      for (const metric of metrics) {
        const fresh = stats === null || tracked === 0 ? 0 : metric.fresh;
        const stale = stats === null || tracked === 0 ? 0 : metric.stale;
        const unknown = stats === null || tracked === 0 ? 0 : metric.unknown;
        const activeRecent = metric.latest !== null && (now - metric.latest) <= 30 * 60_000 && fresh > 0;
        const status = stats === null
          ? 'degraded'
          : tracked === 0
            ? 'unknown'
            : activeRecent
              ? 'healthy'
              : stale === tracked && unknown === 0
                ? 'down'
                : stale > 0 || unknown > 0 || fresh < tracked ? 'degraded' : 'healthy';
        const detail = stats === null ? 'Freshness telemetry unavailable'
          : tracked === 0 ? 'No tracked CAs'
            : `${fresh}/${tracked} tracked CAs fresh; ${stale} stale, ${unknown} unknown` +
              (metric.latest === null ? '' : `; latest successful update ${new Date(metric.latest).toISOString()}`);
        result.push(nansenService(metric.id, metric.name, status, now, detail));
      }
    }
    return result;
  }
}
