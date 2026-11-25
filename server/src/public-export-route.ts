import { canonicalCa, CHAINS, type Chain } from './shared/chain.js';
import { findTrackedCa, getDb, getLatestAlertMetricObservationId, getTokenState, hasPublicTokenData, isPassTier } from './db.js';
import { isGmgnFwCurrent } from './gmgn-fw.js';
import {
  exportActivity,
  exportAlerts,
  exportBalanceSeries,
  exportFomoPositions,
  exportFomoTokenStats,
  exportFomoTokens,
  exportFomoTrades,
  exportFomoUsers,
  exportSnapshot,
  exportTokenDetail,
  exportTrades,
  exportTrackedFomoToken,
  exportTrackedToken,
  exportWallets,
  readPublicFresh,
} from './public-export.js';
import { assemblePublicCaSignal, assemblePublicSignals, type TokenSignal } from './signals.js';
import type { PublicFomoToken, PublicToken } from './public-api-contract.js';
import { getTokenDescription, getTokenDescriptionHistory } from './token-description.js';

export interface PublicExportResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

function isPriceEligible(token: Pick<PublicToken, 'market'>): boolean {
  return token.market.price == null || token.market.price <= 5;
}

function tokenForLookup(
  chain: Chain,
  ca: string,
  cachedToken: PublicToken | undefined,
  getSignals: () => readonly TokenSignal[],
): PublicToken | undefined {
  if (isPassTier(ca, chain)) return undefined;
  if (cachedToken) return isPriceEligible(cachedToken) ? cachedToken : undefined;
  const token = exportTrackedToken(chain, ca, Date.now(), getSignals());
  return token && isPriceEligible(token) ? token : undefined;
}


function isCurrentPriceEligible(chain: Chain, ca: string): boolean {
  const state = getDb().prepare('SELECT price FROM token_state WHERE chain = ? AND ca = ?').get(chain, ca) as
    { price: number | null } | undefined;
  return state?.price == null || state.price <= 5;
}

let cachedExportSnapshot: { revision: number; externalRevision: number; computedAt: number; signals: TokenSignal[] } | null = null;
function cachedSignals(): readonly TokenSignal[] {
  const db = getDb();
  const dbRevision = (): { local: number; external: number } => {
    const row = db.prepare('SELECT total_changes() AS revision').get() as { revision: number };
    return { local: row.revision, external: db.pragma('data_version', { simple: true }) as number };
  };
  const before = dbRevision();
  if (cachedExportSnapshot?.revision === before.local && cachedExportSnapshot.externalRevision === before.external &&
      Date.now() - cachedExportSnapshot.computedAt < 500) {
    return cachedExportSnapshot.signals;
  }
  const signals = assemblePublicSignals();
  const after = dbRevision();
  if (before.local !== after.local || before.external !== after.external) return signals;
  cachedExportSnapshot = { revision: after.local, externalRevision: after.external, computedAt: Date.now(), signals };
  return signals;
}


export interface PublicExportNotFound {
  resource: string;
  chain: string;
  ca: string;
  reason: 'untracked' | 'incomplete' | 'stale';
  missingFields?: string[];
}

export function diagnosePublicExportNotFound(chain: Chain, ca: string, resource: string, now = Date.now()): PublicExportNotFound {
  const state = getTokenState(ca, chain);
  if (!state && !findTrackedCa(ca, chain, true) && !hasPublicTokenData(ca, chain)) {
    return { resource, chain, ca, reason: 'untracked' };
  }
  const missingFields: string[] = [];
  if (!state) missingFields.push('token_state');
  else {
    if (!state.symbol?.trim()) missingFields.push('symbol');
    if (state.supply == null) missingFields.push('supply');
    if (state.price == null) missingFields.push('price');
    if (state.t100_multiple == null) missingFields.push('t100');
    if (state.genesis_bal == null) missingFields.push('genesis');
    const fw = readPublicFresh(state, now);
    if (!fw) missingFields.push('fresh');
    else if (!isGmgnFwCurrent(fw.t, now)) missingFields.push('fresh_current');
  }
  return { resource, chain, ca, reason: missingFields.includes('fresh_current') ? 'stale' : 'incomplete', missingFields };
}
export async function publicExportResource(
  query: Record<string, unknown>,
  options: { signals?: () => readonly TokenSignal[]; snapshot?: () => Promise<{ generatedAt: number; tokens: PublicToken[]; fomoTokens: PublicFomoToken[]; findToken?: (chain: string, ca: string) => PublicToken | undefined; findFomoToken?: (chain: string, ca: string) => PublicFomoToken | undefined }>; readOnly?: boolean } = {},
): Promise<PublicExportResult> {
  const resource = query.resource;
  const limitRaw = query.limit;
  const limit = limitRaw === undefined ? 100 : typeof limitRaw === 'string' && /^\d+$/.test(limitRaw) ? Number(limitRaw) : NaN;
  const afterIdRaw = query.afterId;
  const afterId = afterIdRaw === undefined ? 0 : typeof afterIdRaw === 'string' && /^\d+$/.test(afterIdRaw) ? Number(afterIdRaw) : NaN;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(afterId) || afterId < 0) {
    return { status: 400, body: { error: 'invalid pagination' } };
  }
  const signals = options.signals ?? cachedSignals;
  const lookupSignals = (chain: Chain, ca: string): readonly TokenSignal[] => {
    if (options.signals && findTrackedCa(ca, chain)) {
      const signal = options.signals().find((item) => item.chain === chain && item.ca === ca);
      if (signal) return [signal];
    }
    const signal = assemblePublicCaSignal(ca, chain);
    return signal ? [signal] : [];
  };
  if (resource === 'tokens') {
    if (options.snapshot) {
      const snapshot = await options.snapshot();
      const eligible = snapshot.tokens.filter(isPriceEligible);
      return { status: 200, headers: { 'X-Signal-Scan-Snapshot-At': String(snapshot.generatedAt) }, body: { generatedAt: snapshot.generatedAt, data: eligible.slice(afterId, afterId + limit), nextOffset: afterId + limit < eligible.length ? afterId + limit : null } };
    }
    const snapshot = exportSnapshot(Date.now(), signals());
    return { status: 200, body: { generatedAt: snapshot.generatedAt, data: snapshot.tokens.slice(afterId, afterId + limit), nextOffset: afterId + limit < snapshot.tokens.length ? afterId + limit : null } };
  }
  if (resource === 'wallets') {
    const data = exportWallets();
    return { status: 200, body: { data: data.slice(afterId, afterId + limit), nextOffset: afterId + limit < data.length ? afterId + limit : null } };
  }
  if (resource === 'latestAlertId') return { status: 200, body: { data: [], nextId: getLatestAlertMetricObservationId() } };
  if (resource === 'alerts') {
    const origin = query.origin === 'fomo' ? 'fomo' : 'main';
    return { status: 200, body: exportAlerts(afterId, limit, origin) };
  }
  if (resource === 'description') {
    const { chain, ca } = query;
    if (typeof chain !== 'string' || !CHAINS.includes(chain as Chain) || typeof ca !== 'string' || ca.length < 1 || ca.length > 128) {
      return { status: 400, body: { error: 'invalid token identity' } };
    }
    const description = getTokenDescription(ca, chain as Chain);
    return description
      ? { status: 200, body: { data: description } }
      : { status: 404, body: { error: 'description not found' } };
  }
  if (resource === 'descriptionHistory') {
    const { chain, ca } = query;
    if (typeof chain !== 'string' || !CHAINS.includes(chain as Chain) || typeof ca !== 'string' || ca.length < 1 || ca.length > 128) {
      return { status: 400, body: { error: 'invalid token identity' } };
    }
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 50));
    const history = getTokenDescriptionHistory(ca, chain as Chain, limit);
    return { status: 200, body: { data: history } };
  }
  if (resource === 'token' || resource === 'detail' || resource === 'fomoToken') {
    const chain = query.chain;
    const ca = query.ca;
    if (typeof chain !== 'string' || !CHAINS.includes(chain as Chain) || typeof ca !== 'string' || ca.length < 1 || ca.length > 128) {
      return { status: 400, body: { error: 'invalid token identity' } };
    }
    const normalized = canonicalCa(ca, chain as Chain);
    if (resource === 'detail') {
      const tokenSnapshot = options.snapshot ? await options.snapshot() : undefined;
      const cachedToken = tokenSnapshot?.findToken?.(chain, normalized) ?? tokenSnapshot?.tokens.find((item) => item.chain === chain && item.ca === normalized);
      const token = tokenForLookup(chain as Chain, normalized, cachedToken, () => lookupSignals(chain as Chain, normalized));
      if (!token) {
        return { status: 404, body: { error: 'token not found' } };
      }
      const detail = exportTokenDetail(chain as Chain, normalized, token.metrics);
      return detail ? { status: 200, body: detail } : { status: 404, body: { error: 'token not found' } };
    }
    if (resource === 'fomoToken') {
      if (isPassTier(normalized, chain as Chain)) return { status: 404, body: { error: 'token not found' } };
      const tokenSnapshot = options.snapshot ? await options.snapshot() : undefined;
      const cachedToken = tokenSnapshot
        ? tokenSnapshot.findFomoToken?.(chain, normalized) ?? tokenSnapshot.fomoTokens.find((item) => item.chain === chain && item.ca === normalized)
        : undefined;
      const token = cachedToken ?? exportTrackedFomoToken(chain as Chain, normalized, Date.now(), lookupSignals(chain as Chain, normalized));
      return token && isPriceEligible(token)
        ? { status: 200, ...(cachedToken && tokenSnapshot ? { headers: { 'X-Signal-Scan-Snapshot-At': String(tokenSnapshot.generatedAt) } } : {}), body: token }
        : { status: 404, body: { error: 'token not found' } };
    }
    const tokenSnapshot = options.snapshot ? await options.snapshot() : undefined;
    const cachedToken = tokenSnapshot
      ? tokenSnapshot.findToken?.(chain, normalized) ?? tokenSnapshot.tokens.find((item) => item.chain === chain && item.ca === normalized)
      : undefined;
    const token = tokenForLookup(chain as Chain, normalized, cachedToken, () => lookupSignals(chain as Chain, normalized));
    return token
      ? { status: 200, ...(cachedToken && tokenSnapshot ? { headers: { 'X-Signal-Scan-Snapshot-At': String(tokenSnapshot.generatedAt) } } : {}), body: token }
      : { status: 404, body: { error: 'token not found' } };
  }
  if (resource === 'balance') {
    const chain = query.chain;
    const ca = query.ca;
    const window = query.window === undefined ? 'day' : query.window;
    if (typeof chain !== 'string' || !CHAINS.includes(chain as Chain) || typeof ca !== 'string' || ca.length < 1 || ca.length > 128 ||
        (window !== 'day' && window !== 'week' && window !== 'month')) {
      return { status: 400, body: { error: 'invalid balance query' } };
    }
    const normalized = canonicalCa(ca, chain as Chain);
    const tokenSnapshot = options.snapshot ? await options.snapshot() : undefined;
    const cachedToken = tokenSnapshot?.findToken?.(chain, normalized) ?? tokenSnapshot?.tokens.find((item) => item.chain === chain && item.ca === normalized);
    if (!tokenForLookup(chain as Chain, normalized, cachedToken, () => lookupSignals(chain as Chain, normalized))) {
      return { status: 404, body: { error: 'token not found' } };
    }
    try {
      const allowRefresh = options.readOnly !== true && findTrackedCa(normalized, chain as Chain) !== undefined;
      return { status: 200, body: await exportBalanceSeries(chain as Chain, normalized, window, { allowRefresh }) };
    } catch {
      return { status: 503, body: { error: 'balance series unavailable' } };
    }
  }
  if (resource === 'activity') {
    const chain = query.chain;
    const ca = query.ca;
    const from = Number(query.from); const to = Number(query.to);
    if (typeof chain !== 'string' || !CHAINS.includes(chain as Chain) || typeof ca !== 'string' ||
        !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from || to - from > 31 * 86_400_000) {
      return { status: 400, body: { error: 'invalid activity query' } };
    }
    const normalized = canonicalCa(ca, chain as Chain);
    const tokenSnapshot = options.snapshot ? await options.snapshot() : undefined;
    const cachedToken = tokenSnapshot?.findToken?.(chain, normalized) ?? tokenSnapshot?.tokens.find((item) => item.chain === chain && item.ca === normalized);
    if (!tokenForLookup(chain as Chain, normalized, cachedToken, () => lookupSignals(chain as Chain, normalized))) {
      return { status: 404, body: { error: 'token not found' } };
    }
    return { status: 200, body: exportActivity(chain as Chain, normalized, from, to) };
  }
  if (resource === 'trades') {
    const walletId = query.walletId;
    const from = Number(query.from); const to = Number(query.to);
    if (typeof walletId !== 'string' || walletId.length > 128 || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
        from < 0 || to <= from || to - from > 31 * 86_400_000) {
      return { status: 400, body: { error: 'invalid trade query' } };
    }
    return { status: 200, body: exportTrades(walletId, afterId, limit, from, to) };
  }
  if (resource === 'fomoUsers') {
    const data = exportFomoUsers();
    return { status: 200, body: { data: data.slice(afterId, afterId + limit), nextOffset: afterId + limit < data.length ? afterId + limit : null } };
  }
  if (resource === 'fomoTokens') {
    if (options.snapshot) {
      const snapshot = await options.snapshot();
      const eligible = snapshot.fomoTokens.filter(isPriceEligible);
      return { status: 200, headers: { 'X-Signal-Scan-Snapshot-At': String(snapshot.generatedAt) }, body: { generatedAt: snapshot.generatedAt, data: eligible.slice(afterId, afterId + limit), nextOffset: afterId + limit < eligible.length ? afterId + limit : null } };
    }
    const snapshot = exportFomoTokens(Date.now(), signals());
    return { status: 200, body: { generatedAt: snapshot.generatedAt, data: snapshot.tokens.slice(afterId, afterId + limit), nextOffset: afterId + limit < snapshot.tokens.length ? afterId + limit : null } };
  }
  if (resource === 'fomoTokenStats') {
    const chain = query.chain;
    const ca = query.ca;
    if (typeof chain !== 'string' || !CHAINS.includes(chain as Chain) || typeof ca !== 'string' || ca.length < 1 || ca.length > 128) {
      return { status: 400, body: { error: 'invalid token identity' } };
    }
    const normalized = canonicalCa(ca, chain as Chain);
    if (!isCurrentPriceEligible(chain as Chain, normalized)) return { status: 404, body: { error: 'token not found' } };
    return { status: 200, body: { data: exportFomoTokenStats(chain as Chain, normalized) } };
  }
  if (resource === 'fomoTrades') {
    const userId = query.userId;
    const from = Number(query.from); const to = Number(query.to);
    if (typeof userId !== 'string' || userId.length < 1 || userId.length > 128 || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
        from < 0 || to <= from || to - from > 31 * 86_400_000) {
      return { status: 400, body: { error: 'invalid fomo trade query' } };
    }
    return { status: 200, body: exportFomoTrades(userId, afterId, limit, from, to) };
  }
  if (resource === 'fomoPositions') {
    const userId = query.userId;
    if (typeof userId !== 'string' || userId.length < 1 || userId.length > 128) {
      return { status: 400, body: { error: 'invalid fomo user id' } };
    }
    return { status: 200, body: exportFomoPositions(userId) };
  }
  return { status: 400, body: { error: 'unknown resource' } };
}
