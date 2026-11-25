export interface NansenAccountSnapshot {
  remaining: number | null;
  checkedAt: string | null;
  error: string | null;
}

const ACCOUNT_URL = 'https://api.nansen.ai/api/v1/account';
const REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 60_000;

/** Read-only, zero-cost view of the gateway-held Nansen account balance. */
export class NansenAccountPoller {
  private cached: NansenAccountSnapshot | null = null;
  private cachedAt = 0;
  private pending: Promise<NansenAccountSnapshot> | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  ) {}

  snapshot(): Promise<NansenAccountSnapshot> {
    if (!this.apiKey) {
      return Promise.resolve({ remaining: null, checkedAt: null, error: 'missing_api_key' });
    }
    const now = this.now();
    if (this.cached !== null && now - this.cachedAt < this.pollIntervalMs) {
      return Promise.resolve(this.cached);
    }
    if (this.pending !== null) return this.pending;

    const request = this.poll();
    this.pending = request;
    void request.finally(() => {
      if (this.pending === request) this.pending = null;
    });
    return request;
  }

  private async poll(): Promise<NansenAccountSnapshot> {
    try {
      const response = await this.fetcher(ACCOUNT_URL, {
        method: 'GET',
        headers: { apikey: this.apiKey },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        return { remaining: null, checkedAt: null, error: `http_${response.status}` };
      }
      const body: unknown = await response.json();
      if (
        body === null || typeof body !== 'object' ||
        !('credits_remaining' in body) ||
        typeof body.credits_remaining !== 'number' ||
        !Number.isSafeInteger(body.credits_remaining) || body.credits_remaining < 0
      ) {
        return { remaining: null, checkedAt: null, error: 'invalid_response' };
      }
      const checkedAt = new Date(this.now()).toISOString();
      const result = { remaining: body.credits_remaining, checkedAt, error: null };
      this.cached = result;
      this.cachedAt = this.now();
      return result;
    } catch {
      return { remaining: null, checkedAt: null, error: 'request_failed' };
    }
  }
}
