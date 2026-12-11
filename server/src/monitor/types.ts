export type ServiceStatus = 'healthy' | 'degraded' | 'down' | 'unknown';
export type CreditStatus = 'ok' | 'low' | 'exhausted' | 'unknown' | 'stale';

export interface ServiceSample {
  id: string;
  name: string;
  scope: string;
  status: ServiceStatus;
  checkedAt: string | null;
  latencyMs: number | null;
  detail: string | null;
}

export interface MetricSample {
  provider: string;
  key: string;
  label: string;
  unit: string;
  used: number | null;
  remaining: number | null;
  limit: number | null;
  threshold: number | null;
  status: CreditStatus;
  source: string;
  updatedAt: string | null;
}

export type FomoApiEndpoint = 'balances' | 'swaps';
export type FomoApiHealthStatus = 'operational' | 'degraded' | 'down' | 'budget_exhausted' | 'unknown';

export interface FomoApiSample {
  instance: 'A' | 'B';
  endpoint: FomoApiEndpoint;
  operations: number;
  attemptedOperations: number;
  attempts: number;
  attemptFailures: number;
  successes: number;
  noData: number;
  incomplete: number;
  failures: number;
  deferred: number;
  lastOutcome: string | null;
  lastOutcomeAtMs: number | null;
  sampledAtMs: number;
  upstreamApiStatus: FomoApiHealthStatus;
  upstreamLiveDataStatus: FomoApiHealthStatus;
  stale: boolean;
}

export interface SolanaFwRunSample {
  ts: number;
  ca: string;
  durMs: number;
  credits: number;
  cacheHits: number;
  checked: number;
}

export interface SolanaFwBucket {
  ts: number;
  caCount: number;
  avgDurMs: number;
  avgCredits: number;
  totalCredits: number;
  avgCacheHits: number;
  avgChecked: number;
}

export interface SolanaFwHealth {
  mode: 'off' | 'shadow' | 'prefer';
  intervalMs: number;
  tracked: number;
  due: number;
  staleCount: number;
  lastPublishedAt: number | null;
  oldestOverdueMs: number;
  checkedAt: number;
}

export interface SolanaFwStats {
  walletAgeTotal: number;
  walletAgeEstablished: number;
  updatedAt: string | null;
  recentRuns: SolanaFwRunSample[];
  buckets30m?: SolanaFwBucket[];
  health?: SolanaFwHealth;
}

export interface SolanaRpcEndpointStatus {
  endpointId: string;
  keyId?: string; // quota identity across URLs; older producers only supply endpointId
  endpointIndex: number;
  requests: number;
  successes: number;
  failures: number;
  creditExhausted: number;
  retiredUntil: number | null;
  retiredReason: string | null;
  lastSuccessfulAt?: number | null;
  lastCreditExhaustedAt?: number | null;
  updatedAt: string | null;
}

export interface FomoProdHealthStatus {
  ok: boolean;
  failoverCount: number;
  lastFailoverAt: number | null;
  lastFailoverReason: string | null;
  backupConfigured: boolean;
  checkedAt: number;
}

export interface MonitorSnapshot {
  generatedAt: string;
  services: ServiceSample[];
  credits: MetricSample[];
  fomoApi: FomoApiSample[];
  solanaFw?: SolanaFwStats;
  notifications: { discordConfigured: boolean; lastDeliveryAt: string | null; lastError: string | null };
}

export interface HistoryPoint {
  ts: number;
  value: number;
}

export interface HistorySeries {
  provider: string;
  key: string;
  label: string;
  unit: string;
  points: HistoryPoint[];
}

export interface MonitorHistory {
  series: HistorySeries[];
}
