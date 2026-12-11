// REST-backed DataStore — used when VITE_API_BASE is set (docker-compose/dev-proxy
// deployments). Same contract as the localStorage implementation; components
// cannot tell them apart.

import type { BalanceChart, CaSearchResult, Chain, FomoUser, PeriodicScanSettings, Settings, SettingsPatch, TelegramAlertRules, Tier, TokenDescription, TokenDetail, TokenSignal, Wallet } from '../types';
import type { DataStore, DashboardCaPage, FomoImportRow, ImportResult, ImportRow, SignalPage, SignalSelection, SignalSelectionQuery, SignalView, WalletWriteInput, WalletWritePatch } from './dataStore';
import { byHandle, byName } from './sort';
import { parseFomoUserWallets } from './fomoUserWallets';

const BASE = `${import.meta.env.VITE_API_BASE}/api`;

const descriptionRequests = new Map<string, Promise<TokenDescription | null>>();

async function getTokenDescription(ca: string, chain: Chain): Promise<TokenDescription | null> {
  const key = `${chain}:${ca}`;
  const inFlight = descriptionRequests.get(key);
  if (inFlight) return inFlight;

  const url = `${import.meta.env.VITE_API_BASE ?? ''}/api/v1/tokens/${encodeURIComponent(chain)}/${encodeURIComponent(ca)}/description`;
  const request = fetch(url, { headers: { Accept: 'application/json' } })
    .then(async (response): Promise<TokenDescription | null> => {
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`Description request failed (${response.status})`);
      const body = await response.json() as { data?: TokenDescription };
      if (!body.data) throw new Error('Description response is missing data.');
      return body.data;
    });
  descriptionRequests.set(key, request);
  try {
    return await request;
  } finally {
    if (descriptionRequests.get(key) === request) descriptionRequests.delete(key);
  }
}

// Auth bridge, set once by AuthProvider. Keeping it here (rather than importing the
// auth module) means the data layer never depends on React/Firebase.
let tokenGetter: (forceRefresh?: boolean) => Promise<string | null> = async () => null;
let onUnauthorized: () => void = () => {};

/** Wired by AuthProvider: supplies the bearer token and reacts to a 401. */
export function setAuthBridge(
  getToken: (forceRefresh?: boolean) => Promise<string | null>,
  handleUnauthorized: () => void,
): void {
  tokenGetter = getToken;
  onUnauthorized = handleUnauthorized;
}

async function request<T>(path: string, init?: RequestInit, notFoundValue?: T): Promise<T> {
  const res = await authenticatedFetch(`${BASE}${path}`, init);
  if (res.status === 404 && notFoundValue !== undefined) return notFoundValue;
  if (!res.ok) {
    if (res.status === 401) {
      onUnauthorized();
      throw new Error('Session expired — please sign in again.');
    }
    if (res.status === 403) throw new Error('You do not have permission to do that.');
    const body = await res.text().catch(() => '');
    throw new Error(body || `HTTP ${res.status}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

async function authenticatedFetch(url: string, init?: RequestInit): Promise<Response> {
  const doFetch = (token: string | null) =>
    fetch(url, {
      ...init,
      headers: { ...(init?.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });

  const res = await doFetch(await tokenGetter(false));
  if (res.status !== 401) return res;

  // Retry once with a force-refreshed ID token before treating 401 as a dead session.
  const freshToken = await tokenGetter(true).catch(() => null);
  return freshToken ? doFetch(freshToken) : res;
}

export function requestTokenDetail(chain: string, ca: string): Promise<TokenDetail | null> {
  return request<TokenDetail | null>(`/tokens/${encodeURIComponent(chain)}/${encodeURIComponent(ca)}/detail`, undefined, null);
}

export function requestBalanceChart(chain: string, ca: string, window: 'day' | 'week' | 'month'): Promise<BalanceChart | null> {
  const query = new URLSearchParams({ window });
  return request<BalanceChart | null>(`/tokens/${encodeURIComponent(chain)}/${encodeURIComponent(ca)}/balance-chart?${query}`, undefined, null);
}

/** GET the CA export endpoint with the same Firebase auth bridge as REST requests. */
export async function requestCaExport(signal: AbortSignal): Promise<Response> {
  const res = await authenticatedFetch(`${BASE}/exports/cas.csv`, { signal, headers: { Accept: 'text/csv' } });
  if (res.status === 401) {
    onUnauthorized();
    throw new Error('Session expired — please sign in again.');
  }
  return res;
}

function json(method: 'POST' | 'PUT', body: unknown): { method: string; headers: Record<string, string>; body: string } {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export const restDataStore: DataStore = {
  async listWallets(): Promise<Wallet[]> {
    const wallets = await request<Wallet[]>('/wallets');
    return wallets.slice().sort(byName);
  },

  async addWallet(input: WalletWriteInput): Promise<Wallet> {
    return request<Wallet>('/wallets', json('POST', input));
  },

  async updateWallet(id: string, patch: WalletWritePatch): Promise<Wallet> {
    return request<Wallet>(`/wallets/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  },

  async deleteWallet(id: string): Promise<void> {
    await request<void>(`/wallets/${id}`, { method: 'DELETE' });
  },

  async importWallets(rows: ImportRow[]): Promise<ImportResult> {
    return request<ImportResult>('/wallets/import', json('POST', { rows }));
  },

  async listFomoUsers(): Promise<FomoUser[]> {
    const users = await request<FomoUser[]>('/fomo-users');
    return users.slice().sort(byHandle);
  },

  async listFomoUserWallets(id) {
    return parseFomoUserWallets(await request(`/fomo-users/${encodeURIComponent(id)}/wallets`));
  },

  async addFomoUserWallet(id, wallet) {
    return parseFomoUserWallets(await request(`/fomo-users/${encodeURIComponent(id)}/wallets`, json('POST', wallet)));
  },

  async addFomoUser(input: Omit<FomoUser, 'id'>): Promise<FomoUser> {
    return request<FomoUser>('/fomo-users', json('POST', input));
  },

  async updateFomoUser(id: string, patch: Partial<Omit<FomoUser, 'id'>>): Promise<FomoUser> {
    return request<FomoUser>(`/fomo-users/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  },

  async deleteFomoUser(id: string): Promise<void> {
    await request<void>(`/fomo-users/${id}`, { method: 'DELETE' });
  },

  async importFomoUsers(rows: FomoImportRow[]): Promise<ImportResult> {
    return request<ImportResult>('/fomo-users/import', json('POST', { rows }));
  },

  async listSignalsPage(view: SignalView, allFactors: boolean, offset: number, limit: number | 'all', signal?: AbortSignal): Promise<SignalPage> {
    const size = limit === 'all' ? 'full=1' : `limit=${limit}`;
    return request<SignalPage>(`/signals/page?view=${view}&allFactors=${allFactors ? '1' : '0'}&offset=${offset}&${size}`, { signal });
  },
  async getSignalVersion(allFactors: boolean, signal: AbortSignal): Promise<string> {
    const { version } = await request<{ version: string }>(`/signals/page?allFactors=${allFactors ? '1' : '0'}&versionOnly=1`, { signal });
    return version;
  },
  async selectSignals({ view, allFactors, keys, append, offset }: SignalSelectionQuery, signal: AbortSignal): Promise<SignalSelection> {
    return request<SignalSelection>(`/signals/page?view=${view}&allFactors=${allFactors ? '1' : '0'}`, {
      ...json('POST', { keys, append, offset }), signal,
    });
  },
  async listSignals(allFactors?: boolean, signal?: AbortSignal): Promise<TokenSignal[]> {
    return request<TokenSignal[]>(`/signals?allFactors=${allFactors ? '1' : '0'}`, { signal });
  },
  async searchTrackedCas(query: string, signal?: AbortSignal): Promise<CaSearchResult[]> {
    return request<CaSearchResult[]>(`/tracked-cas/search?q=${encodeURIComponent(query)}`, { signal });
  },
  async getCaDashboardSignal(ca: string, chain: Chain, signal?: AbortSignal): Promise<TokenSignal | null> {
    return request<TokenSignal | null>(`/tokens/${encodeURIComponent(chain)}/${encodeURIComponent(ca)}/signal`, { signal }, null);
  },
  async getDashboardCaPage(ca: string, chain: Chain, limit: number, signal?: AbortSignal): Promise<DashboardCaPage | null> {
    const query = new URLSearchParams({
      view: 'dashboard',
      allFactors: '1',
      limit: String(limit),
      offset: '0',
      targetCa: ca,
      targetChain: chain,
    });
    return request<DashboardCaPage | null>(`/signals/page?${query}`, { signal }, null);
  },



  async getSettings(): Promise<Settings> {
    return request<Settings>('/settings');
  },

  async updateSettings(patch: SettingsPatch): Promise<Settings> {
    return request<Settings>('/settings', json('PUT', patch));
  },

  async getTelegramAlertRules(): Promise<TelegramAlertRules> {
    return request<TelegramAlertRules>('/telegram-alert-rules');
  },

  async updateTelegramAlertRules(rules: TelegramAlertRules): Promise<TelegramAlertRules> {
    return request<TelegramAlertRules>('/telegram-alert-rules', json('PUT', rules));
  },
  async getFomoTelegramAlertRules(): Promise<TelegramAlertRules> {
    return request<TelegramAlertRules>('/fomo/telegram-alert-rules');
  },

  async updateFomoTelegramAlertRules(rules: TelegramAlertRules): Promise<TelegramAlertRules> {
    return request<TelegramAlertRules>('/fomo/telegram-alert-rules', json('PUT', rules));
  },

  async getPeriodicScanSettings(): Promise<PeriodicScanSettings> {
    return request<PeriodicScanSettings>('/periodic-scan-settings');
  },

  async updatePeriodicScanSettings(settings: PeriodicScanSettings): Promise<PeriodicScanSettings> {
    return request<PeriodicScanSettings>('/periodic-scan-settings', json('PUT', settings));
  },

  getTokenDescription,
  async setTier(ca: string, chain: Chain, tier: Tier | null): Promise<void> {
    await request<void>('/tier', json('PUT', { ca, chain, tier }));
  },

  async setNote(ca: string, chain: Chain, note: string): Promise<void> {
    await request<{ ca: string; chain: Chain; note: string }>(
      `/tokens/${encodeURIComponent(chain)}/${encodeURIComponent(ca)}/note`,
      json('PUT', { note }),
    );
  },

  async setVisionNote(ca: string, chain: Chain, note: string): Promise<void> {
    await request<{ ca: string; chain: Chain; visionNote: string }>(
      `/tokens/${encodeURIComponent(chain)}/${encodeURIComponent(ca)}/vision-note`,
      json('PUT', { note }),
    );
  },
};

