// CA detail data — REST only (server assembles from its store + Nansen crawl).
// In localStorage mock mode these return null and the page shows a hint.

import type { BalanceChart, TokenDetail } from '../types';
import { requestBalanceChart, requestTokenDetail } from './restDataStore';

// VITE_API_BASE undefined selects localStorage mock mode, matching dataStore.
const API_BASE = import.meta.env.VITE_API_BASE;

export async function getTokenDetail(chain: string, ca: string): Promise<TokenDetail | null> {
  if (API_BASE === undefined) return null;
  return requestTokenDetail(chain, ca);
}

export async function getBalanceChart(chain: string, ca: string, window: 'day' | 'week' | 'month' = 'day'): Promise<BalanceChart | null> {
  if (API_BASE === undefined) return null;
  return requestBalanceChart(chain, ca, window);
}
