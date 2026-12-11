// REST API — mirrors the frontend DataStore contract (src/services/dataStore.ts)
// exactly: response JSON field names/types are what the components already
// consume. Validation happens at this boundary (Metis: chain ∈ CHAINS,
// address non-empty → 400; duplicate → 409).

import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { CHAINS, EVM_ADDRESS, canonicalCa, isSolanaAddress, type Chain } from './shared/chain.js';
import { TIERS, isTier, type Tier } from './shared/tier.js';
import { matchServiceToken, type AuthDeps, createAuthMiddleware } from './auth.js';
import { CA_INFLOW_WINDOW_MS, config } from './config.js';
import { limiters } from './ratelimit/index.js';
import { providerRequestCache } from './providers/request-cache.js';
import { snapshotRpcUsage } from './providers/rpc-usage.js';
import { snapshotRpcKeys } from './providers/rpc-key-inventory.js';
import { HeliusUsagePoller } from './providers/helius-usage.js';
import { getFomoApiUsageSnapshot } from './fomo-api.js';
import { runAlitaFollowSync } from './fomo-follow-sync.js';
import { solanaRpcEndpoints } from './providers/solana.js';
import { lookupLiveFallbackPrice } from './trade-valuation.js';
import {
  acknowledgeAlertMetricObservations,
  appendAlertMetricObservation,
  getAlertMetricObservations,
  importSharedAlertMetricObservations,
  deleteFomoUser,
  deleteTier,
  deleteTrackedCa,
  deleteEvmWalletGroupById,
  findFomoUserByHandle,
  findFomoUserByUserId,
  findTrackedCa,
  isTrackedCaPriceAllowed,
  findWalletByAddress,
  getFomoFollowSync,
  getDb,
  getWallet,
  importFomoUsers,
  importWallets,
  insertFomoTrade,
  insertFomoUser,
  addManualFomoWalletLink,
  insertTrackedCa,
  insertEvmWalletGroup,
  isChain,
  isPassTier,
  getTokenState,
  listFomoUsers,
  getFomoWalletLinks,
  searchTrackedCas,
  listTrackedCas,
  listWallets,
  maxTokenFetchedAt,
  reactivateTrackedCa,
  setTier,
  setTrackedCaEntryUsd,
  setTrackedCaNote,
  setTrackedCaVisionNote,
  updateFomoUser,
  updateEvmWalletGroupById,
  type FomoUserInput,
  type FomoUserRow,
  type ImportCandidate,
  type TrackedCaRow,
  type WalletRow,
  deleteWallet,
  getTier,
  insertWallet,
  updateWallet,
} from './db.js';
import {
  getFomoTelegramAlertRules,
  getTelegramAlertRules,
  TELEGRAM_ALERT_RULE_KEYS,
  updateFomoTelegramAlertRules,
  updateTelegramAlertRules,
} from './telegram-alert-settings.js';
import { buildTokenDetail } from './detail.js';
import { balanceSeries } from './crawl.js';
import { log } from './log.js';
import { alertSignalMetadata, assemblePublicSignals, assembleSignals, assembleTrackedCaSignal, type TokenSignal } from './signals.js';
import { createSignalResponseCache } from './signal-response-cache.js';
import { createDashboardSnapshots, createDashboardWorkerAssembler } from './dashboard-snapshot.js';
import type { SignalView } from './signal-page.js';
import { tokenAvatarBytes, validAvatarIdentity } from './token-avatar.js';
import {
  getDebugAllFactors,
  getThresholds,
  isThresholdValueFor,
  setDebugAllFactors,
  getTrackingSinceMs,
  settingsResponse,
  thresholdValueError,
  updateThresholds,
  THRESHOLD_KEYS,
  type NansenThresholds,
} from './settings.js';
import { insertTrades, recomputeMarketCap, updateTokenMetrics } from './ingest.js';
import type { MetricPatch } from './providers/provider.js';
import { HttpError } from './ratelimit/types.js';
import { enqueueWalletDiscovery, enqueueWalletDiscoveriesForWallets } from './wallet-holdings-discovery.js';
import { enqueueAllFomoDiscoveries, enqueueFomoDiscovery } from './fomo-balance-discovery.js';
import { getSetupFreshnessStats, kickCAs, kickFomoHoldings, kickFomoPositions, kickWalletRow } from './poller.js';
import { cohortLabelIndex } from './cohort-labels.js';
import { getPeriodicScanSettings, updatePeriodicScanSettings } from './periodic-scan-settings.js';
import { selectPeriodicScanSignals, toPeriodicScanItem } from './periodic-scan.js';
import { publicExportResource } from './public-export-route.js';
import { caExportRoute } from './ca-export-route.js';
import { getTokenDescriptionHistory, parseTokenDescription, setTokenDescription } from './token-description.js';

interface WalletJson {
  id: string;
  address: string;
  name: string;
  tags: string[];
  chain: Chain;
  source: string;
  clan: string;
  rank?: string;
  groups?: string[];
}

function toWallet(row: WalletRow): WalletJson {
  const labels = cohortLabelIndex.get(row.address);
  return {
    id: row.id,
    address: row.address,
    name: row.name,
    tags: JSON.parse(row.tags) as string[], // written by us via JSON.stringify(string[])
    chain: row.chain,
    source: row.source,
    clan: row.clan ?? '',
    ...(labels?.rank ? { rank: labels.rank } : {}),
    ...(labels ? { groups: labels.groups } : {}),
  };
}

function toTrackedCa(row: TrackedCaRow) {
  return {
    id: row.id,
    address: row.address,
    chain: row.chain,
    note: row.note,
    addedAt: row.added_at,
    status: row.status,
  };
}

/** FOMO user JSON DTO — the wire shape src/types.ts `FomoUser` / restDataStore
 *  expect (camelCase). DB rows are snake_case; nullable columns are OMITTED (the
 *  FE types them optional), never leaked as snake_case or null. */
interface FomoUserJson {
  id: string;
  handle: string;
  name: string;
  tags: string[];
  clan?: string;
  userId?: string;
  walletSolana?: string;
  walletEvm?: string;
  source: string;
}

function toFomoUser(row: FomoUserRow): FomoUserJson {
  return {
    id: row.id,
    handle: row.handle,
    name: row.name,
    tags: JSON.parse(row.tags) as string[], // written by us via JSON.stringify(string[])
    ...(row.clan !== null ? { clan: row.clan } : {}),
    ...(row.user_id !== null ? { userId: row.user_id } : {}),
    ...(row.wallet_solana !== null ? { walletSolana: row.wallet_solana } : {}),
    ...(row.wallet_evm !== null ? { walletEvm: row.wallet_evm } : {}),
    source: row.source,
  };
}

interface WalletBody {
  address: string;
  name: string;
  tags: string[];
  chain: Chain | 'evm';
  source: string;
  clan: string;
}

type ParseResult<T> = T | { error: string };

function isParseError<T extends object>(r: ParseResult<T>): r is { error: string } {
  return 'error' in r && typeof r.error === 'string';
}
type WalletScope = Chain | 'evm';

function isWalletScope(value: unknown): value is WalletScope {
  return isChain(value) || (config.showFomo && value === 'evm');
}

function strField(b: Record<string, unknown>, key: string): string {
  return typeof b[key] === 'string' ? (b[key] as string).trim() : '';
}

function tagsField(b: Record<string, unknown>): string[] {
  return Array.isArray(b.tags) ? b.tags.filter((t): t is string => typeof t === 'string') : [];
}

function parseWalletBody(body: unknown): ParseResult<WalletBody> {
  if (typeof body !== 'object' || body === null) return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const address = strField(b, 'address');
  if (!address) return { error: 'address is required' };
  if (!isWalletScope(b.chain)) return { error: `invalid chain (expected one of ${CHAINS.join(', ')}${config.showFomo ? ', evm' : ''})` };
  if (b.chain === 'evm' && !EVM_ADDRESS.test(address)) {
    return { error: 'invalid EVM address (expected 0x + 40 hex characters)' };
  }
  if (b.chain === 'sol' && !isSolanaAddress(address)) return { error: 'invalid sol address (base58, 32 bytes)' };
  return { address, name: strField(b, 'name'), tags: tagsField(b), chain: b.chain, source: strField(b, 'source'), clan: strField(b, 'clan') };
}

function parseWalletPatch(body: unknown): ParseResult<Partial<WalletBody>> {
  if (typeof body !== 'object' || body === null) return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const patch: Partial<WalletBody> = {};
  if (b.address !== undefined) {
    const address = strField(b, 'address');
    if (!address) return { error: 'address must be a non-empty string' };
    patch.address = address;
  }
  if (b.chain !== undefined) {
    if (!isWalletScope(b.chain)) return { error: `invalid chain (expected one of ${CHAINS.join(', ')}${config.showFomo ? ', evm' : ''})` };
    patch.chain = b.chain;
  }
  if (b.name !== undefined) patch.name = strField(b, 'name');
  if (b.tags !== undefined) {
    if (!Array.isArray(b.tags)) return { error: 'tags must be an array of strings' };
    patch.tags = tagsField(b);
  }
  if (b.source !== undefined) patch.source = strField(b, 'source');
  if (b.clan !== undefined) patch.clan = strField(b, 'clan');
  return patch;
}

function parseFomoWalletLink(body: unknown): ParseResult<{ chain: Chain; address: string }> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  if (!isChain(b.chain)) return { error: `invalid chain (expected one of ${CHAINS.join(', ')})` };
  const address = strField(b, 'address');
  if (b.chain === 'sol' ? !isSolanaAddress(address) : !EVM_ADDRESS.test(address)) {
    return { error: b.chain === 'sol' ? 'invalid sol address (base58, 32 bytes)' : 'invalid EVM address (expected 0x + 40 hex characters)' };
  }
  return { chain: b.chain, address };
}

/** POST /api/fomo-users body → db input. Accepts the camelCase DTO keys
 *  restDataStore sends; `handle` required + trimmed (empty → 400), the rest are
 *  optional strings. Unknown extra fields are ignored — never persisted. */
function parseFomoUserBody(body: unknown): ParseResult<FomoUserInput> {
  if (typeof body !== 'object' || body === null) return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const handle = strField(b, 'handle');
  if (!handle) return { error: 'handle is required' };
  const opt = (key: string): string | null => strField(b, key) || null;
  const input: FomoUserInput = {
    handle,
    name: strField(b, 'name'),
    user_id: opt('userId'),
    clan: opt('clan'),
    tags: tagsField(b),
    wallet_solana: opt('walletSolana'),
    wallet_evm: opt('walletEvm'),
  };
  const source = opt('source');
  if (source) input.source = source;
  return input;
}

/** PATCH /api/fomo-users/:id — only provided camelCase keys are written
 *  (mirrors parseWalletPatch); '' clears a nullable field. */
function parseFomoUserPatch(body: unknown): ParseResult<Partial<FomoUserInput>> {
  if (typeof body !== 'object' || body === null) return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const patch: Partial<FomoUserInput> = {};
  if (b.handle !== undefined) {
    const handle = strField(b, 'handle');
    if (!handle) return { error: 'handle must be a non-empty string' };
    patch.handle = handle;
  }
  if (b.name !== undefined) patch.name = strField(b, 'name');
  if (b.userId !== undefined) patch.user_id = strField(b, 'userId') || null;
  if (b.clan !== undefined) patch.clan = strField(b, 'clan') || null;
  if (b.tags !== undefined) {
    if (!Array.isArray(b.tags)) return { error: 'tags must be an array of strings' };
    patch.tags = tagsField(b);
  }
  if (b.walletSolana !== undefined) patch.wallet_solana = strField(b, 'walletSolana') || null;
  if (b.walletEvm !== undefined) patch.wallet_evm = strField(b, 'walletEvm') || null;
  if (b.source !== undefined) patch.source = strField(b, 'source');
  return patch;
}

type TradeProvenance = 'live' | 'cursor' | 'historical';

function parseTradeProvenance(value: unknown): TradeProvenance | undefined {
  return value === 'live' || value === 'cursor' || value === 'historical' ? value : undefined;
}
function parseTrackedCaBody(body: unknown): ParseResult<{ address: string; chain: Chain; note: string; entryUsd?: number }> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const address = strField(b, 'address');
  if (!address) return { error: 'address is required' };
  if (!isChain(b.chain)) return { error: `invalid chain (expected one of ${CHAINS.join(', ')})` };
  const usd: unknown = b.usd;
  if (usd !== undefined && (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0)) {
    return { error: 'usd must be a finite number >= 0' };
  }
  return { address, chain: b.chain, note: strField(b, 'note'), ...(typeof usd === 'number' ? { entryUsd: usd } : {}) };
}



function parseTierBody(body: unknown): ParseResult<{ ca: string; chain: Chain; tier: Tier | null }> {
  if (typeof body !== 'object' || body === null) return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const ca = strField(b, 'ca');
  if (!ca) return { error: 'ca is required' };
  if (!isChain(b.chain)) return { error: `invalid chain (expected one of ${CHAINS.join(', ')})` };
  let raw = b.tier;
  if (raw === undefined || raw === null || raw === '') return { ca, chain: b.chain, tier: null };
  if (typeof raw === 'string' && (raw.toLowerCase() === 'pass' || raw === 'P')) {
    raw = 'P';
  }
  if (!isTier(raw)) return { error: `tier must be one of ${TIERS.join(', ')} or null` };
  return { ca, chain: b.chain, tier: raw };
}

/** One event a wallet-watch daemon detected (POST /api/wallet-watch/trades). */
interface WatchTrade {
  wallet: string;
  ca: string;
  tx: string;
  ts: number;
  side: 'buy' | 'sell' | 'transfer';
  chain: Chain;
  provenance: TradeProvenance;
  amountUsd?: number;
  price?: number;
  tokenAmount?: number;
  valuationSource?: 'route' | 'cache';
  priceAt?: number;
}


/**
 * wallet+ca+chain+tx+side identify the event (UNIQUE(wallet_id, ca, chain, tx,
 * side)). `side` defaults to 'buy' so the pre-existing BUY-only daemon keeps
 * working; `chain` defaults to 'sol' so the DEPLOYED Sol daemon (which predates
 * the field) keeps working during rollout — an unknown chain is a 400. A
 * `transfer` is NOT a trade row — it only triggers the balance refresh below.
 * amountUsd/price are optional: a buy the daemon could not price still proves
 * the wallet bought, and `Tracked by` never reads them.
 */
function parseWatchTradeBody(body: unknown): ParseResult<WatchTrade> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const wallet = strField(b, 'wallet');
  const ca = strField(b, 'ca');
  const tx = strField(b, 'tx');
  if (!wallet) return { error: 'wallet is required' };
  if (!ca) return { error: 'ca is required' };
  if (!tx) return { error: 'tx is required' };
  const ts: unknown = b.ts;
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
    return { error: 'ts must be a finite epoch-ms number > 0' };
  }
  if (ts > Date.now()) return { error: 'ts cannot be in the future' };
  const provenance = parseTradeProvenance(b.provenance);
  if (provenance === undefined) return { error: "provenance must be 'live', 'cursor' or 'historical'" };
  const rawSide = strField(b, 'side') || 'buy';
  if (rawSide !== 'buy' && rawSide !== 'sell' && rawSide !== 'transfer') {
    return { error: "side must be 'buy', 'sell' or 'transfer'" };
  }
  let chain: Chain = 'sol';
  if (b.chain !== undefined) {
    if (!isChain(b.chain)) return { error: `invalid chain (expected one of ${CHAINS.join(', ')})` };
    chain = b.chain;
  }
  const trade: WatchTrade = { wallet, ca, tx, ts, side: rawSide, chain, provenance };
  for (const key of ['amountUsd', 'price', 'tokenAmount'] as const) {
    const v: unknown = b[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || (key === 'tokenAmount' && v === 0)) {
      return { error: `${key} must be a finite number ${key === 'tokenAmount' ? '> 0' : '>= 0'}` };
    }
    if (v === 0) continue;
    trade[key] = v;
  }
  if (b.valuationSource !== undefined && b.valuationSource !== 'route' && b.valuationSource !== 'cache') {
    return { error: "valuationSource must be 'route' or 'cache'" };
  }
  if (b.priceAt !== undefined && (typeof b.priceAt !== 'number' || !Number.isFinite(b.priceAt) || b.priceAt <= 0 || b.priceAt > Date.now())) {
    return { error: 'priceAt must be a finite epoch-ms number > 0 and not in the future' };
  }
  if (b.valuationSource !== undefined && b.priceAt === undefined) {
    return { error: 'priceAt is required when valuationSource is provided' };
  }
  trade.valuationSource = b.valuationSource as WatchTrade['valuationSource'];
  trade.priceAt = b.priceAt as number | undefined;
  return trade;
}

const WALLET_TRADE_PRICE_CACHE_MS = 60 * 60 * 1_000;

function resolveWalletTradeValue(trade: WatchTrade): {
  amountUsd: number | null;
  price: number | null;
  valuationSource: 'route' | 'cache' | null;
  priceAt: number | null;
} {
  let amountUsd = trade.amountUsd && trade.amountUsd > 0 ? trade.amountUsd : null;
  let price = trade.price && trade.price > 0 ? trade.price : null;
  let valuationSource = trade.valuationSource ?? (amountUsd !== null || price !== null ? 'route' : null);
  let priceAt = trade.priceAt ?? (valuationSource ? trade.ts : null);
  if (price === null && amountUsd !== null && trade.tokenAmount) {
    price = amountUsd / trade.tokenAmount;
  }
  if (amountUsd === null && trade.tokenAmount && price === null) {
    const state = getTokenState(trade.ca, trade.chain);
    const candidates: { price: number; at: number }[] = [];
    if (state?.price != null && Number.isFinite(state.price) && state.price > 0 &&
        state.price_updated_at != null && state.price_updated_at <= trade.ts &&
        trade.ts - state.price_updated_at <= WALLET_TRADE_PRICE_CACHE_MS) {
      candidates.push({ price: state.price, at: state.price_updated_at });
    }
    const previousTrade = getDb().prepare(`
      SELECT price, COALESCE(price_at, ts) AS at FROM wallet_trades
      WHERE ca = ? AND chain = ? AND source = 'watch' AND price > 0
        AND COALESCE(price_at, ts) <= ? AND COALESCE(price_at, ts) >= ?
        AND COALESCE(valuation_source, '') != 'estimated'
      ORDER BY COALESCE(price_at, ts) DESC LIMIT 1
    `).get(canonicalCa(trade.ca, trade.chain), trade.chain, trade.ts, trade.ts - WALLET_TRADE_PRICE_CACHE_MS) as
      { price: number; at: number } | undefined;
    if (previousTrade && Number.isFinite(previousTrade.price) && previousTrade.price > 0) {
      candidates.push(previousTrade);
    }
    candidates.sort((a, b) => b.at - a.at);
    const cached = candidates[0];
    if (cached && cached.at <= Date.now()) {
      price = cached.price;
      valuationSource = 'cache';
      priceAt = cached.at;
    }
  }
  if (amountUsd === null && price !== null && trade.tokenAmount) {
    const value = trade.tokenAmount * price;
    if (Number.isFinite(value) && value > 0) amountUsd = value;
  }
  return { amountUsd, price, valuationSource, priceAt };
}
/** One FOMO alert the daemon kept (POST /api/fomo-watch/trades). Wire field
 *  names are the CAPTURED alert schema (.omo/evidence/fomo-user-watch/task-0-alert-sample.jsonl):
 *  `chain` arrives ALREADY MAPPED to the Chain union (the daemon drops
 *  solana/base/bsc outsiders), `type` is the narrowed `alertType`. */
interface FomoWatchTrade {
  eventId: string;
  userId?: string;
  trader?: string;
  type: 'buy' | 'sell';
  /** tokenAddress, canonicalized — keys like the wallet/tracked-CA store. */
  ca: string;
  chain: Chain;
  ts: number;
  provenance: TradeProvenance;
  usdValue?: number;
  /** USD actually traded, both directions. Present on ~17/102 captured rows. */
  tradeUsd?: number;
  price?: number;
  token?: string;
  /** On-chain tx that produced the alert (present on ~17/102 captured rows). Used
   *  to resolve the trader's wallet — opportunistic, absent ⇒ no wallet work. */
  txHash?: string;
}

/** One namespace for a fill: the feed used to post `fomo-feed:<swap id>`. */
function canonicalFomoEventId(eventId: string): string {
  const legacy = 'fomo-feed:';
  return eventId.startsWith(legacy) ? `fomo-swap:${eventId.slice(legacy.length)}` : eventId;
}

/**
 * `eventId` is the idempotency key (UNIQUE on fomo_trades). At least one
 * identity (`userId` or `trader` handle) must be present. `type` accepts ONLY
 * buy/sell — perp/thesis/listing are rejected here as the boundary backstop
 * even though the daemon already drops them; a perp row's null `tokenAddress`
 * makes such a body doubly invalid. usdValue is TYPE-DEPENDENT (buy → post-fill
 * size, sell → SIGNED realised PnL) so — unlike the wallet parser — a negative
 * value is legal; both stay optional and store NULL. tradeUsd is likewise
 * optional and is the ONLY field Buy-$ sums. txHash is NEVER required
 * (present on only 17/102 captured rows).
 */
function parseFomoWatchTradeBody(body: unknown): ParseResult<FomoWatchTrade> {
  if (typeof body !== 'object' || body === null) return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const rawEventId = strField(b, 'eventId');
  if (!rawEventId) return { error: 'eventId is required' };
  const eventId = canonicalFomoEventId(rawEventId);
  const userId = strField(b, 'userId');
  const trader = strField(b, 'trader');
  if (!userId && !trader) return { error: 'userId or trader is required' };
  const type = strField(b, 'type');
  if (type !== 'buy' && type !== 'sell') return { error: "type must be 'buy' or 'sell'" };
  const tokenAddress = strField(b, 'tokenAddress');
  if (!tokenAddress) return { error: 'tokenAddress is required' };

  if (!isChain(b.chain)) return { error: `invalid chain (expected one of ${CHAINS.join(', ')})` };
  const ts: unknown = b.ts;
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
    return { error: 'ts must be a finite epoch-ms number > 0' };
  }
  if (ts > Date.now()) return { error: 'ts cannot be in the future' };
  const provenance = parseTradeProvenance(b.provenance);
  if (!provenance) return { error: "provenance must be 'live', 'cursor' or 'historical'" };
  const trade: FomoWatchTrade = {
    eventId, type, ca: canonicalCa(tokenAddress, b.chain), chain: b.chain, ts, provenance,
  };
  if (userId) trade.userId = userId;
  if (trader) trade.trader = trader;
  const token = strField(b, 'token');
  if (token) trade.token = token;
  const txHash = strField(b, 'txHash');
  if (txHash) trade.txHash = txHash;
  for (const key of ['usdValue', 'price', 'tradeUsd'] as const) {
    const v: unknown = b[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      return { error: `${key} must be a finite number` };
    }
    trade[key] = v;
  }
  return trade;
}

/** PUT /api/settings body — any subset of the numeric threshold keys AND/OR the boolean `allFactors`. */
interface SettingsPatch {
  thresholds: Partial<NansenThresholds>;
  allFactors?: boolean;
}

/**
 * Keeps only known keys (unknown ignored, EXCEPT the retired pre-2026-09-17
 * threshold names below — those 400 so stale clients fail loud), validates each
 * via isThresholdValueFor; allFactors must be a real boolean.
 */
const RETIRED_THRESHOLD_KEYS: readonly string[] = ['t100MinPct', 'lfMaxPct'];

function parseSettingsBody(body: unknown): ParseResult<SettingsPatch> {
  if (typeof body !== 'object' || body === null) return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  for (const old of RETIRED_THRESHOLD_KEYS) {
    if (b[old] !== undefined) return { error: `${old} was retired — use t100MinMultiple / lfMin + lfMax` };
  }
  const thresholds: Partial<NansenThresholds> = {};
  for (const key of THRESHOLD_KEYS) {
    const v: unknown = b[key];
    if (v === undefined) continue;
    if (!isThresholdValueFor(key, v)) return { error: thresholdValueError(key) };
    thresholds[key] = v;
  }
  const af: unknown = b.allFactors;
  if (af !== undefined && typeof af !== 'boolean') return { error: 'allFactors must be a boolean' };
  const patch: SettingsPatch = { thresholds };
  if (typeof af === 'boolean') patch.allFactors = af;
  return patch;
}

function parseImportRows(body: unknown): ImportCandidate[] | null {
  if (typeof body !== 'object' || body === null) return null;
  const rows = (body as Record<string, unknown>).rows;
  if (!Array.isArray(rows)) return null;
  // Keep every entry (even junk → empty address) so `row` indices reference the
  // caller's input array, matching the frontend ImportResult contract.
  return rows.map((r) => {
    if (typeof r !== 'object' || r === null) {
      return { address: '', name: '', tags: [], chain: '', source: '', clan: '' };
    }
    const b = r as Record<string, unknown>;
    return {
      address: strField(b, 'address'),
      name: strField(b, 'name'),
      tags: tagsField(b),
      chain: strField(b, 'chain'),
      source: strField(b, 'source'),
      clan: strField(b, 'clan'),
    };
  });
}

/** POST /api/fomo-users/import body — the same { rows: [...] } envelope as
 *  parseImportRows, rows being camelCase FomoImportRow (parseFomoUsersCsv output).
 *  Junk entries are kept as empty-handle so `row` indices reference the caller's
 *  array. The CSV parser emits no source → absent source stamps 'csv' (DDL
 *  fomo_users.source); a caller-supplied source wins. */
function parseFomoImportRows(body: unknown): FomoUserInput[] | null {
  if (typeof body !== 'object' || body === null) return null;
  const rows = (body as Record<string, unknown>).rows;
  if (!Array.isArray(rows)) return null;
  return rows.map((r) => {
    if (typeof r !== 'object' || r === null) return { handle: '', source: 'csv' };
    const b = r as Record<string, unknown>;
    return {
      handle: strField(b, 'handle'),
      name: strField(b, 'name'),
      user_id: strField(b, 'userId') || null,
      clan: strField(b, 'clan') || null,
      tags: tagsField(b),
      wallet_solana: strField(b, 'walletSolana') || null,
      wallet_evm: strField(b, 'walletEvm') || null,
      source: strField(b, 'source') || 'csv',
    };
  });
}

/** Door-table row re-served on the PUBLIC /api/health — the gateway's raw
 *  `egressIp` and masked proxy string are deliberately absent. */
interface PublicDoorStat {
  id: number;
  state: string;
  requests: number;
  lastStatus: number | null;
  budgetUsed: number;
  retiredReason: string | null;
}

/** Fail-open budget for the gateway /health read: a slow/dead gateway must never
 *  stall the PUBLIC api health probe. */
const GATEWAY_HEALTH_TIMEOUT_MS = 1_500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Keep ONLY non-sensitive door fields; drop `egressIp` + `proxy` so the PUBLIC
 *  /api/health cannot leak an egress IP or proxy string (auth.ts marks it public). */
function publicDoorStat(raw: unknown): PublicDoorStat | null {
  if (!isRecord(raw)) return null;
  const { id, state, lastStatus, retiredReason } = raw;
  if (typeof id !== 'number' || typeof state !== 'string') return null;
  return {
    id,
    state,
    requests: typeof raw.requests === 'number' ? raw.requests : 0,
    lastStatus: typeof lastStatus === 'number' || lastStatus === null ? lastStatus : null,
    budgetUsed: typeof raw.budgetUsed === 'number' ? raw.budgetUsed : 0,
    retiredReason: typeof retiredReason === 'string' ? retiredReason : null,
  };
}

/** Read the gateway /health door table FAIL-OPEN (plan todo 10). The api container
 *  no longer builds a pool, so the local singleton is always null; the gateway is
 *  the single authority. Unset GATEWAY_URL → null; any error/timeout → null. Never
 *  throws, so the PUBLIC /api/health can never 500 or block on it. Todo 14 will
 *  source the base URL from `config.gatewayUrl` instead of process.env. */
async function fetchGatewayDoors(): Promise<PublicDoorStat[] | null> {
  const base = process.env.GATEWAY_URL;
  if (!base) return null;
  try {
    const res = await fetch(`${base.replace(/\/+$/, '')}/health`, {
      signal: AbortSignal.timeout(GATEWAY_HEALTH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    if (!isRecord(body) || !Array.isArray(body.doors)) return null;
    return body.doors.map(publicDoorStat).filter((d): d is PublicDoorStat => d !== null);
  } catch (err) {
    log.warn('[api] gateway /health unreachable — doors degraded', { err });
    return null;
  }
}

/** Outcome of enqueueTrackedCa — the caller shapes its own HTTP response from it. */
type EnqueueOutcome =
  | { kind: 'inserted'; row: TrackedCaRow }
  | { kind: 'backfilled'; row: TrackedCaRow }
  | { kind: 'exists' }
  | { kind: 'chain-disabled' }
  | { kind: 'stale-buy' }
  | { kind: 'skipped' };

/**
 * The common gate for explicit admin adds and newly inserted live/cursor BUYs.
 * Historical enrichment and duplicate trade deliveries never invoke admission:
 *   - already tracked → backfill entry_usd when unknown, or upgrade when
 *     sub-threshold (< minUsd) and a larger trade arrives; else no-op.
 *   - new + KNOWN entryUsd below minUsd → skipped. Absent usd fails open: the
 *     detector must never drop a real trade it could not price.
 *   - new → insert + kickCAs.
 *   - a BUY timestamp at or beyond the 48h cutoff cannot admit/reactivate a CA.
 */
function enqueueTrackedCa(input: {
  address: string;
  chain: Chain;
  note: string;
  entryUsd?: number;
  buyTs?: number;
  provenance?: TradeProvenance;
}): EnqueueOutcome {
  if (isPassTier(input.address, input.chain)) {
    return { kind: 'skipped' };
  }
  if (input.provenance === 'historical') return { kind: 'stale-buy' };
  if (input.buyTs !== undefined && (!Number.isFinite(input.buyTs) || input.buyTs > Date.now())) {
    return { kind: 'stale-buy' };
  }
  if (input.buyTs !== undefined && input.buyTs <= Date.now() - CA_INFLOW_WINDOW_MS) {
    return { kind: 'stale-buy' };
  }
  if (!isTrackedCaPriceAllowed(input.address, input.chain)) return { kind: 'skipped' };
  const existing = findTrackedCa(input.address, input.chain, true);
  if (existing) {
    if (existing.status === 'inactive') {
      const row = reactivateTrackedCa(input.address, input.chain, input.note, input.entryUsd) ?? existing;
      kickCAs([{ address: row.address, chain: row.chain }], true);
      return { kind: 'inserted', row };
    }
    if (input.entryUsd != null) {
      const minUsd = getThresholds().minUsd;
      if (existing.entry_usd == null || (existing.entry_usd < minUsd && input.entryUsd > existing.entry_usd)) {
        const row = setTrackedCaEntryUsd(input.address, input.chain, input.entryUsd, minUsd) ?? existing;
        return { kind: 'backfilled', row };
      }
    }
    return { kind: 'exists' };
  }
  if (input.entryUsd !== undefined && input.entryUsd < getThresholds().minUsd) {
    return { kind: 'skipped' };
  }
  const row = insertTrackedCa(input);
  kickCAs([{ address: row.address, chain: row.chain }], true);
  return { kind: 'inserted', row };
}

export type GmgnTokenRefresh = (ca: string, chain: Chain) => Promise<MetricPatch>;

export function createApp(
  providerName: string,
  authDeps?: AuthDeps,
  warmDashboard = false,
  gmgnRefresh?: GmgnTokenRefresh,
): Express & {
  missingDashboardSolFw: () => ReadonlySet<string>;
} {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const signalResponseCache = createSignalResponseCache<TokenSignal[]>();
  // The public export is polled continuously by the paper-trading consumer, and
  // each page used to re-run the multi-second assemble — enough to pin the event
  // loop. Reuse the snapshot until the DB actually changes: total_changes() is a
  // per-connection write counter, so every insert/update (including the pollers'
  // and direct test writes) invalidates it without a blind staleness window.
  let exportSnapshotCache: { revision: number; externalRevision: string; signals: TokenSignal[] } | null = null;
  /** Detect local writes and writes committed by the separate worker connection. */
  const dbRevision = (): { local: number; external: string } => {
    const db = getDb();
    const row = db.prepare('SELECT total_changes() AS revision').get() as { revision: number };
    return { local: row.revision, external: `${mainChanges.get()}:${marketChanges?.get() ?? ''}` };
  };
  const dashboardAssembler = warmDashboard && config.dbPath !== ':memory:'
    ? createDashboardWorkerAssembler(new URL(
      import.meta.url.endsWith('.ts') ? './dashboard-snapshot-worker.ts' : './dashboard-snapshot-worker.js',
      import.meta.url,
    ), (rows) => rows.map((row) => ({
      ...row,
      trackedWallets: row.trackedWallets.map((wallet) => {
        const labels = cohortLabelIndex.get(wallet.address);
        return labels ? { ...wallet, groups: labels.groups, ...(labels.rank ? { rank: labels.rank } : {}) } : wallet;
      }),
    })))
    : assembleSignals;
  const database = getDb();
  const solWalletCount = database.prepare(
    "SELECT COUNT(*) FROM wallets WHERE chain = 'sol' AND tracking_active = 1 AND address <> '' AND address NOT GLOB '0x*'",
  ).pluck();
  const localChanges = database.prepare('SELECT total_changes() AS revision').pluck();
  const mainChanges = database.prepare('PRAGMA main.data_version').pluck();
  const marketChanges = (database.pragma('database_list') as { name: string }[]).some((entry) => entry.name === 'market_data')
    ? database.prepare('PRAGMA market_data.data_version').pluck()
    : null;
  const dashboard = createDashboardSnapshots(
    () => `${localChanges.get()}:${mainChanges.get()}:${marketChanges?.get() ?? ''}`,
    dashboardAssembler,
    config.showFomo,
  );
  if (warmDashboard) {
    const refresh = () => {
      const warn = (error: unknown) => log.warn('[dashboard] snapshot rebuild failed', error);
      void dashboard.refresh(false, warn);
      if (dashboard.has(true) || getDebugAllFactors()) void dashboard.refresh(true, warn);
    };
    setImmediate(refresh).unref();
    setInterval(refresh, 2_000).unref();
  }
  const exportSignals = (): TokenSignal[] => {
    let before = dbRevision();
    if (
      exportSnapshotCache !== null &&
      exportSnapshotCache.revision === before.local &&
      exportSnapshotCache.externalRevision === before.external
    ) return exportSnapshotCache.signals;
    let signals = assemblePublicSignals();
    let after = dbRevision();
    if (before.local !== after.local || before.external !== after.external) {
      before = after;
      signals = assemblePublicSignals();
      after = dbRevision();
      if (before.local !== after.local || before.external !== after.external) return signals;
    }
    exportSnapshotCache = { revision: after.local, externalRevision: after.external, signals };
    return signals;
  };
  app.use((req, res, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      next();
      return;
    }
    res.once('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        if (req.method === 'POST' && req.path === '/api/signals/page') return;
        signalResponseCache.invalidate();
        if (!warmDashboard || req.path === '/api/settings' || req.path === '/api/tier' || req.path.endsWith('/note') || req.path.endsWith('/vision-note')) {
          dashboard.invalidate();
        }
      }
    });
    next();
  });

  app.use((req, res, next) => {
    const t0 = Date.now();
    res.on('finish', () => {
      const fields = { method: req.method, path: req.path, status: res.statusCode, dur: Date.now() - t0 };
      if (req.path === '/api/health') log.debug('[api]', fields);
      else log.info('[api]', fields);
    });
    next();
  });

  // AUTH CONTRACT v1 (src/auth.ts): everything below except /api/health sits
  // behind the Bearer gate; the policy table is deny-by-default.
  app.use(createAuthMiddleware(authDeps));

  app.get('/api/health', async (_req, res) => {
    res.json({
      mode: config.mode,
      provider: providerName,
      lastTokenFetchAt: maxTokenFetchedAt(),
      nansen: getSetupFreshnessStats(Date.now(), config.pollSetupMs * 2),
      healthy: true,
      // Door table from the gateway (single authority); null when GATEWAY_URL is
      // unset, the gateway is unreachable, or its pool is not built yet. /api/health
      // is PUBLIC, so `egressIp`/proxy strings are stripped (see fetchGatewayDoors).
      doors: await fetchGatewayDoors(),
      ratelimit: limiters.snapshot(),
      providerCache: providerRequestCache.stats(),
    });
  });
  app.get('/api/internal/public-export', async (req, res) => {
    const result = await publicExportResource(req.query as Record<string, unknown>, { signals: exportSignals });
    res.status(result.status).json(result.body);
  });
  app.get('/api/exports/cas.csv', caExportRoute);
  app.head('/api/exports/cas.csv', caExportRoute);
  app.get('/api/token-avatar/:chain/:ca', async (req, res) => {
    const { chain, ca } = req.params;
    if (!validAvatarIdentity(chain, ca)) {
      res.status(400).json({ error: 'invalid token identity' });
      return;
    }
    try {
      const token = getTokenState(ca, chain);
      const image = await tokenAvatarBytes(getDb(), chain, ca, token?.icon_url);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(image);
    } catch {
      res.status(503).json({ error: 'token avatar unavailable' });
    }
  });
  const heliusUsagePoller = new HeliusUsagePoller();
  const monitorToken = authDeps?.monitorToken ?? config.monitorApiToken;
  app.get('/api/monitor/metrics', (req, res) => {
    const authorization = req.headers.authorization;
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!matchServiceToken(token, monitorToken)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const solanaEndpoints = solanaRpcEndpoints();
    res.json({
      rpcUsage: snapshotRpcUsage(),
      rpcKeys: snapshotRpcKeys(solanaEndpoints),
      heliusUsage: heliusUsagePoller.snapshot(solanaEndpoints, config.heliusProjectIds),
      fomoApiUsage: getFomoApiUsageSnapshot(),
    });
  });

  app.get('/api/monitor/alerts', (req, res) => {
    const afterIdRaw = req.query.afterId;
    const limitRaw = req.query.limit;
    const afterId = afterIdRaw === undefined ? 0 : typeof afterIdRaw === 'string' && /^\d+$/.test(afterIdRaw)
      ? Number(afterIdRaw)
      : NaN;
    const limit = limitRaw === undefined ? 100 : typeof limitRaw === 'string' && /^\d+$/.test(limitRaw)
      ? Number(limitRaw)
      : NaN;
    if (!Number.isSafeInteger(afterId) || afterId < 0 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      res.status(400).json({ error: 'afterId must be >= 0 and limit must be 1..200' });
      return;
    }
    importSharedAlertMetricObservations();
    const sourceObservations = getAlertMetricObservations(afterId, limit);
    const metadataByCa = alertSignalMetadata(sourceObservations, Date.now());
    const observations = sourceObservations.map((observation) => {
      const metadata = metadataByCa.get(`${observation.chain}:${observation.ca}`);
      if (!metadata) return observation;
      return {
        ...observation,
        snapshot: {
          ...observation.snapshot,
          ...metadata,
        },
      };
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      observations,
      nextId: observations[observations.length - 1]?.id ?? afterId,
      telegramAlertRules: getTelegramAlertRules(),
      fomoTelegramAlertRules: getFomoTelegramAlertRules(),
    });

  });
  app.post('/api/monitor/alerts/ack', (req, res) => {
    const body: unknown = req.body;
    const throughId = typeof body === 'object' && body !== null && !Array.isArray(body)
      ? Reflect.get(body, 'throughId')
      : undefined;
    if (typeof throughId !== 'number' || !Number.isSafeInteger(throughId) || throughId < 0) {
      res.status(400).json({ error: 'throughId must be a non-negative integer' });
      return;
    }
    if (!acknowledgeAlertMetricObservations(throughId)) {
      res.status(409).json({ error: 'acknowledgement exceeds the available feed' });
      return;
    }
    res.status(204).end();
  });

  app.post('/api/monitor/alerts/refresh-gmgn', async (req, res) => {
    const body: unknown = req.body;
    const rawChain = typeof body === 'object' && body !== null && !Array.isArray(body)
      ? Reflect.get(body, 'chain')
      : undefined;
    const rawCa = typeof body === 'object' && body !== null && !Array.isArray(body)
      ? Reflect.get(body, 'ca')
      : undefined;
    if (typeof rawChain !== 'string' || !isChain(rawChain) ||
        typeof rawCa !== 'string' || rawCa.trim().length < 1 || rawCa.trim().length > 128) {
      res.status(400).json({ error: 'valid chain and ca are required' });
      return;
    }
    if (!gmgnRefresh) {
      res.status(503).json({ error: 'gmgn_unavailable' });
      return;
    }
    const chain = rawChain;
    const targetCa = canonicalCa(rawCa.trim(), chain);
    try {
      const patch = await gmgnRefresh(targetCa, chain);
      const sampledAt = Date.now();
      const price = typeof patch.price === 'number' && Number.isFinite(patch.price) && patch.price > 0
        ? patch.price
        : undefined;
      updateTokenMetrics(targetCa, chain, {
        ...(price !== undefined ? { price } : {}),
        ...(patch.symbol !== undefined ? { symbol: patch.symbol } : {}),
        ...(patch.liquidity !== undefined ? { liquidity: patch.liquidity } : {}),
        ...(patch.holders !== undefined ? { holders: patch.holders } : {}),
        ...(patch.supply !== undefined ? { supply: patch.supply } : {}),
        ...(patch.xHandle !== undefined ? { xHandle: patch.xHandle } : {}),
        ...(patch.deployedAt !== undefined ? { deployedAt: patch.deployedAt } : {}),
        ...(patch.iconUrl !== undefined ? { iconUrl: patch.iconUrl } : {}),
        ...(patch.volume24h !== undefined ? { volume24h: patch.volume24h } : {}),
        ...(patch.buyVol24h !== undefined ? { buyVol24h: patch.buyVol24h } : {}),
        ...(patch.sellVol24h !== undefined ? { sellVol24h: patch.sellVol24h } : {}),
        ...(patch.volume1h !== undefined ? { volume1h: patch.volume1h } : {}),
      }, sampledAt);
      if (price !== undefined || patch.supply !== undefined) {
        recomputeMarketCap(targetCa, chain, sampledAt);
      }
      const state = getTokenState(targetCa, chain);
      const marketCap = patch.marketCap !== undefined
        ? patch.marketCap
        : (typeof state?.market_cap === 'number' && Number.isFinite(state.market_cap) && state.market_cap > 0
          ? state.market_cap
          : undefined);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        refreshedAt: sampledAt,
        ...(patch.symbol !== undefined ? { symbol: patch.symbol } : {}),
        ...(marketCap !== undefined ? { marketCap } : {}),
        ...(patch.holders !== undefined ? { holders: patch.holders } : {}),
        ...(patch.xHandle !== undefined ? { xHandle: patch.xHandle } : {}),
        ...(patch.iconUrl !== undefined ? { iconUrl: patch.iconUrl } : {}),
      });
    } catch (error) {
      log.warn('[api] monitor gmgn alert refresh failed', { chain, ca: targetCa, error });
      const status = error instanceof HttpError && (error.status === 429 || error.status === 503)
        ? error.status
        : 502;
      res.status(status).json({ error: 'gmgn_refresh_failed' });
    }
  });


  // The FE's session probe: who the Bearer token authenticated as. The service
  // token has no email identity → { email: null, role: 'service' }.
  app.get('/api/me', (req, res) => {
    const principal = req.principal;
    if (!principal) {
      // Unreachable: /api/me is gated. Defensive — never answer unauthenticated.
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    res.json({ email: principal.email, role: principal.role });
  });

  // allFactors is PER REQUEST (session-scoped per browser tab): the query param wins,
  // the persisted server setting is only the default when the param is absent.
  app.get('/api/signals', (req, res) => {
    const af = req.query.allFactors;
    const allFactors = af === undefined ? getDebugAllFactors() : af === '1';
    res.json(signalResponseCache.getStale(allFactors, () => assembleSignals(Date.now(), allFactors)));
  });

  // Snapshot metadata and pages serve the same materialized, globally ordered view.
  app.get('/api/signals/page', async (req, res, next) => {
    const targetCaRaw = req.query.targetCa;
    const targetChainRaw = req.query.targetChain;
    const hasTarget = targetCaRaw !== undefined || targetChainRaw !== undefined;
    let target: { ca: string; chain: Chain } | undefined;
    if (hasTarget) {
      if (typeof targetCaRaw !== 'string' || typeof targetChainRaw !== 'string' ||
          !(CHAINS as readonly string[]).includes(targetChainRaw)) {
        res.status(400).json({ error: 'targetCa and targetChain must be provided together' });
        return;
      }
      if (targetChainRaw === 'sol' ? !isSolanaAddress(targetCaRaw) : !EVM_ADDRESS.test(targetCaRaw)) {
        res.status(400).json({ error: 'invalid target CA address' });
        return;
      }
      target = { ca: canonicalCa(targetCaRaw, targetChainRaw as Chain), chain: targetChainRaw as Chain };
    }

    const af = req.query.allFactors;
    const allFactors = target ? true : af === undefined ? getDebugAllFactors() : af === '1';
    const view: SignalView = target ? 'dashboard' : req.query.view === 'rated' ? 'rated' : 'dashboard';
    const limitRaw = req.query.limit;
    const offsetRaw = req.query.offset;
    const limit = limitRaw === undefined ? 60 : Number(limitRaw);
    const offset = offsetRaw === undefined ? 0 : Number(offsetRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
        !Number.isSafeInteger(offset) || offset < 0) {
      res.status(400).json({ error: 'invalid pagination' });
      return;
    }
    const snapshot = await dashboard.get(allFactors).catch(next);
    if (!snapshot) return;
    res.set('Cache-Control', 'private, no-store');
    if (!target && req.query.versionOnly === '1') {
      res.json({ version: snapshot.version });
      return;
    }
    const { rows, total, stats } = snapshot.view(view);
    let start = offset;
    let targetIndex: number | undefined;
    if (target) {
      targetIndex = rows.findIndex((row) => row.chain === target.chain && row.ca === target.ca);
      if (targetIndex < 0) {
        res.status(404).json({ error: 'CA is not in the dashboard inventory' });
        return;
      }
      start = Math.max(0, Math.min(targetIndex - Math.floor(limit / 2), rows.length - limit));
    }
    const end = !target && req.query.full === '1' ? rows.length : start + limit;
    res.json({
      rows: rows.slice(start, end), total, stats: { ...stats, solWalletCount: solWalletCount.get() }, version: snapshot.version,
      ...(targetIndex === undefined ? {} : { offset: start, targetIndex }),
    });
  });

  app.post('/api/signals/page', async (req, res, next) => {
    const { keys, append = 0, offset = 0 } = req.body ?? {};
    if (!Array.isArray(keys) || keys.length > 25_000 ||
        keys.some((key: unknown) => typeof key !== 'string' || key.length > 64) ||
        !Number.isSafeInteger(append) || append < 0 || append > 500 ||
        !Number.isSafeInteger(offset) || offset < 0) {
      res.status(400).json({ error: 'invalid dashboard selection' });
      return;
    }
    const snapshot = await dashboard.get(req.query.allFactors === '1').catch(next);
    if (!snapshot) return;
    const view = req.query.view === 'rated' ? 'rated' : 'dashboard';
    const selection = snapshot.select(view, keys, append, offset, 60);
    res.set('Cache-Control', 'private, no-store').json({
      ...selection,
      stats: { ...selection.stats, solWalletCount: solWalletCount.get() },
    });
  });
  app.get('/api/periodic-scan-settings', (_req, res) => {
    res.json(getPeriodicScanSettings());
  });

  app.put('/api/periodic-scan-settings', (req, res) => {
    const result = updatePeriodicScanSettings(req.body);
    if ('error' in result) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json(result);
  });

  app.get('/api/monitor/periodic-scan', (_req, res) => {
    const settings = getPeriodicScanSettings();
    const signals = settings.enabled
      ? selectPeriodicScanSignals(assembleSignals(Date.now(), true), settings).map(toPeriodicScanItem)
      : [];
    res.setHeader('Cache-Control', 'no-store');
    res.json({ settings, signals });
  });

  // Nansen factor thresholds + the allFactors debug flag — runtime-adjustable gates behind the X/3 score above.
  app.get('/api/settings', (_req, res) => {
    res.json(settingsResponse(getThresholds()));
  });

  app.put('/api/settings', (req, res) => {
    const parsed = parseSettingsBody(req.body);
    if (isParseError(parsed)) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const result = updateThresholds(parsed.thresholds);
    if ('error' in result) {
      res.status(400).json({ error: result.error });
      return;
    }
    // Set the debug flag after validation (no partial write on 400), before the response reads it back.
    if (parsed.allFactors !== undefined) setDebugAllFactors(parsed.allFactors);
    res.json(settingsResponse(result));
  });
  
  app.get('/api/telegram-alert-rules', (_req, res) => {
    res.json(getTelegramAlertRules());
  });

  app.put('/api/telegram-alert-rules', (req, res) => {
    const body: unknown = req.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      res.status(400).json({ error: 'body must be a JSON object' });
      return;
    }
    const values = body as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    const ruleKeys = TELEGRAM_ALERT_RULE_KEYS;
    for (const key of ruleKeys) {
      if (values[key] !== undefined) patch[key] = values[key];
    }
    if (Object.keys(values).some((key) => !(ruleKeys as readonly string[]).includes(key))) {
      res.status(400).json({ error: 'unknown Telegram alert rule' });
      return;
    }
    const result = updateTelegramAlertRules(patch);
    if ('error' in result) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json(result);
  });
  app.get('/api/fomo/telegram-alert-rules', (_req, res) => {
    if (!config.showFomo) {
      res.status(404).json({ error: 'FOMO Telegram alert rules are available on instance B only' });
      return;
    }
    res.json(getFomoTelegramAlertRules());
  });

  app.put('/api/fomo/telegram-alert-rules', (req, res) => {
    if (!config.showFomo) {
      res.status(404).json({ error: 'FOMO Telegram alert rules are available on instance B only' });
      return;
    }
    const body: unknown = req.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      res.status(400).json({ error: 'body must be a JSON object' });
      return;
    }
    const values = body as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    const ruleKeys = TELEGRAM_ALERT_RULE_KEYS;
    for (const key of ruleKeys) {
      if (values[key] !== undefined) patch[key] = values[key];
    }
    if (Object.keys(values).some((key) => !(ruleKeys as readonly string[]).includes(key))) {
      res.status(400).json({ error: 'unknown Telegram alert rule' });
      return;
    }
    const result = updateFomoTelegramAlertRules(patch);
    if ('error' in result) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json(result);
  });

  app.get('/api/wallets', (_req, res) => {
    res.json(listWallets().map(toWallet));
  });

  app.post('/api/wallets', (req, res) => {
    const parsed = parseWalletBody(req.body);
    if (isParseError(parsed)) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (parsed.chain === 'evm') {
      const inserted = insertEvmWalletGroup({
        address: parsed.address,
        name: parsed.name,
        tags: parsed.tags,
        source: parsed.source,
        clan: parsed.clan,
      });
      if (!inserted) {
        res.status(409).json({ error: 'wallet address already exists' });
        return;
      }
      enqueueWalletDiscoveriesForWallets(inserted);
      enqueueAllFomoDiscoveries();
      res.status(201).json(toWallet(inserted[0]));
      return;
    }
    if (findWalletByAddress(parsed.address, parsed.chain)) {
      res.status(409).json({ error: 'wallet address already exists' });
      return;
    }
    const inserted = insertWallet({ ...parsed, chain: parsed.chain as Chain });
    enqueueWalletDiscovery(inserted);
    enqueueAllFomoDiscoveries();
    kickWalletRow(inserted);
    res.status(201).json(toWallet(inserted));
  });
  app.patch('/api/wallets/:id', (req, res) => {
    const cur = getWallet(req.params.id);
    if (!cur) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    const parsed = parseWalletPatch(req.body);
    if (isParseError(parsed)) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const current = toWallet(cur);
    const actualChain = parsed.chain === 'evm' ? current.chain : parsed.chain ?? current.chain;
    const next = { ...current, ...parsed, chain: actualChain };
    if (config.showFomo && current.chain !== 'sol') {
      if (parsed.chain !== undefined && parsed.chain !== 'evm' && parsed.chain !== current.chain) {
        res.status(400).json({ error: 'EVM wallet network is fixed to all supported EVM chains' });
        return;
      }
      if (!EVM_ADDRESS.test(next.address)) {
        res.status(400).json({ error: 'invalid EVM address (expected 0x + 40 hex characters)' });
        return;
      }
      const updated = updateEvmWalletGroupById(cur.id, {
        address: next.address,
        name: next.name,
        tags: next.tags,
        source: next.source,
        clan: next.clan,
      });
      if (updated === 'duplicate') {
        res.status(409).json({ error: 'wallet address already exists' });
        return;
      }
      if (!updated) {
        res.status(404).json({ error: 'not found' });
        return;
      }
      if (next.address !== current.address) {
        enqueueWalletDiscoveriesForWallets(updated);
        enqueueAllFomoDiscoveries();
      }
      res.json(toWallet(updated[0]));
      return;
    }
    if (parsed.chain === 'evm') {
      res.status(400).json({ error: 'add this address as an EVM wallet instead of converting a Solana wallet' });
      return;
    }
    if (next.chain === 'sol' && !isSolanaAddress(next.address)) {
      res.status(400).json({ error: 'invalid sol address (base58, 32 bytes)' });
      return;
    }
    if (
      (next.address !== current.address || next.chain !== current.chain) &&
      findWalletByAddress(next.address, next.chain)
    ) {
      res.status(409).json({ error: 'wallet address already exists' });
      return;
    }
    const updated = updateWallet(cur.id, { ...next, chain: next.chain });
    if (!updated) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    if (next.address !== current.address || next.chain !== current.chain) {
      enqueueWalletDiscovery(updated);
      enqueueAllFomoDiscoveries();
    }
    res.json(toWallet(updated));
  });

  app.delete('/api/wallets/:id', (req, res) => {
    if (!(config.showFomo && deleteEvmWalletGroupById(req.params.id))) {
      deleteWallet(req.params.id);
    }
    res.status(204).end();
  });

  app.post('/api/monitor/alerts/refresh-gmgn', async (req, res) => {
    const body: unknown = req.body;
    const rawChain = typeof body === 'object' && body !== null && !Array.isArray(body)
      ? Reflect.get(body, 'chain')
      : undefined;
    const rawCa = typeof body === 'object' && body !== null && !Array.isArray(body)
      ? Reflect.get(body, 'ca')
      : undefined;
    if (typeof rawChain !== 'string' || !isChain(rawChain) ||
        typeof rawCa !== 'string' || rawCa.trim().length < 1 || rawCa.trim().length > 128) {
      res.status(400).json({ error: 'valid chain and ca are required' });
      return;
    }
    if (!gmgnRefresh) {
      res.status(503).json({ error: 'gmgn_unavailable' });
      return;
    }
    const chain = rawChain;
    const targetCa = canonicalCa(rawCa.trim(), chain);
    try {
      const patch = await gmgnRefresh(targetCa, chain);
      const sampledAt = Date.now();
      const price = typeof patch.price === 'number' && Number.isFinite(patch.price) && patch.price > 0
        ? patch.price
        : undefined;
      updateTokenMetrics(targetCa, chain, {
        ...(price !== undefined ? { price } : {}),
        ...(patch.symbol !== undefined ? { symbol: patch.symbol } : {}),
        ...(patch.liquidity !== undefined ? { liquidity: patch.liquidity } : {}),
        ...(patch.holders !== undefined ? { holders: patch.holders } : {}),
        ...(patch.supply !== undefined ? { supply: patch.supply } : {}),
        ...(patch.xHandle !== undefined ? { xHandle: patch.xHandle } : {}),
        ...(patch.deployedAt !== undefined ? { deployedAt: patch.deployedAt } : {}),
        ...(patch.iconUrl !== undefined ? { iconUrl: patch.iconUrl } : {}),
        ...(patch.volume24h !== undefined ? { volume24h: patch.volume24h } : {}),
        ...(patch.buyVol24h !== undefined ? { buyVol24h: patch.buyVol24h } : {}),
        ...(patch.sellVol24h !== undefined ? { sellVol24h: patch.sellVol24h } : {}),
        ...(patch.volume1h !== undefined ? { volume1h: patch.volume1h } : {}),
      }, sampledAt);
      if (price !== undefined || patch.supply !== undefined) {
        recomputeMarketCap(targetCa, chain, sampledAt);
      }
      const state = getTokenState(targetCa, chain);
      const marketCap = patch.marketCap !== undefined
        ? patch.marketCap
        : (typeof state?.market_cap === 'number' && Number.isFinite(state.market_cap) && state.market_cap > 0
          ? state.market_cap
          : undefined);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        refreshedAt: sampledAt,
        ...(patch.symbol !== undefined ? { symbol: patch.symbol } : {}),
        ...(marketCap !== undefined ? { marketCap } : {}),
        ...(patch.holders !== undefined ? { holders: patch.holders } : {}),
        ...(patch.xHandle !== undefined ? { xHandle: patch.xHandle } : {}),
        ...(patch.iconUrl !== undefined ? { iconUrl: patch.iconUrl } : {}),
      });
    } catch (error) {
      log.warn('[api] monitor gmgn alert refresh failed', { chain, ca: targetCa, error });
      const status = error instanceof HttpError && (error.status === 429 || error.status === 503)
        ? error.status
        : 502;
      res.status(status).json({ error: 'gmgn_refresh_failed' });
    }
  });


  app.post('/api/wallets/import', (req, res) => {
    const rows = parseImportRows(req.body);
    if (!rows) {
      res.status(400).json({ error: 'body must be { rows: [...] }' });
      return;
    }
    const existingIds = new Set(listWallets().map((wallet) => wallet.id));
    const result = importWallets(rows);
    if (listWallets().some((wallet) => !existingIds.has(wallet.id))) {
      const added = listWallets().filter((wallet) => !existingIds.has(wallet.id));
      enqueueWalletDiscoveriesForWallets(added);
      enqueueAllFomoDiscoveries();
    }
    res.json(result);
  });

  // FOMO watch-list: a FOMO user is NOT a wallet — own table, own accessors,
  // never resolved through findWalletByAddress.
  app.get('/api/fomo-users', (_req, res) => {
    res.json(listFomoUsers().map(toFomoUser));
  });

  app.post('/api/fomo-users', (req, res) => {
    const parsed = parseFomoUserBody(req.body);
    if (isParseError(parsed)) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (findFomoUserByHandle(parsed.handle)) {
      res.status(409).json({ error: 'fomo user handle already exists' });
      return;
    }
    const user = insertFomoUser(parsed);
    enqueueFomoDiscovery(user);
    res.status(201).json(toFomoUser(user));
  });

  app.get('/api/fomo-users/:id/wallets', (req, res) => {
    const wallets = getFomoWalletLinks(req.params.id);
    if (!wallets) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(wallets);
  });

  app.post('/api/fomo-users/:id/wallets', (req, res) => {
    const wallet = parseFomoWalletLink(req.body);
    if (isParseError(wallet)) {
      res.status(400).json({ error: wallet.error });
      return;
    }
    const wallets = addManualFomoWalletLink(req.params.id, wallet);
    if (wallets === 'conflict') {
      res.status(409).json({ error: 'wallet already belongs to another FOMO user' });
      return;
    }
    if (!wallets) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(wallets);
  });

  app.patch('/api/fomo-users/:id', (req, res) => {
    const parsed = parseFomoUserPatch(req.body);
    if (isParseError(parsed)) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    // Identity key is `handle`: a change can collide with another row.
    if (parsed.handle !== undefined) {
      const other = findFomoUserByHandle(parsed.handle);
      if (other && other.id !== req.params.id) {
        res.status(409).json({ error: 'fomo user handle already exists' });
        return;
      }
    }
    const updated = updateFomoUser(req.params.id, parsed);
    if (!updated) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    enqueueFomoDiscovery(updated);
    res.json(toFomoUser(updated));
  });

  app.delete('/api/fomo-users/:id', (req, res) => {
    // FK cascade cleans fomo_trades.
    deleteFomoUser(req.params.id);
    res.status(204).end();
  });

  app.post('/api/monitor/alerts/refresh-gmgn', async (req, res) => {
    const body: unknown = req.body;
    const rawChain = typeof body === 'object' && body !== null && !Array.isArray(body)
      ? Reflect.get(body, 'chain')
      : undefined;
    const rawCa = typeof body === 'object' && body !== null && !Array.isArray(body)
      ? Reflect.get(body, 'ca')
      : undefined;
    if (typeof rawChain !== 'string' || !isChain(rawChain) ||
        typeof rawCa !== 'string' || rawCa.trim().length < 1 || rawCa.trim().length > 128) {
      res.status(400).json({ error: 'valid chain and ca are required' });
      return;
    }
    if (!gmgnRefresh) {
      res.status(503).json({ error: 'gmgn_unavailable' });
      return;
    }
    const chain = rawChain;
    const targetCa = canonicalCa(rawCa.trim(), chain);
    try {
      const patch = await gmgnRefresh(targetCa, chain);
      const sampledAt = Date.now();
      const price = typeof patch.price === 'number' && Number.isFinite(patch.price) && patch.price > 0
        ? patch.price
        : undefined;
      updateTokenMetrics(targetCa, chain, {
        ...(price !== undefined ? { price } : {}),
        ...(patch.symbol !== undefined ? { symbol: patch.symbol } : {}),
        ...(patch.liquidity !== undefined ? { liquidity: patch.liquidity } : {}),
        ...(patch.holders !== undefined ? { holders: patch.holders } : {}),
        ...(patch.supply !== undefined ? { supply: patch.supply } : {}),
        ...(patch.xHandle !== undefined ? { xHandle: patch.xHandle } : {}),
        ...(patch.deployedAt !== undefined ? { deployedAt: patch.deployedAt } : {}),
        ...(patch.iconUrl !== undefined ? { iconUrl: patch.iconUrl } : {}),
        ...(patch.volume24h !== undefined ? { volume24h: patch.volume24h } : {}),
        ...(patch.buyVol24h !== undefined ? { buyVol24h: patch.buyVol24h } : {}),
        ...(patch.sellVol24h !== undefined ? { sellVol24h: patch.sellVol24h } : {}),
        ...(patch.volume1h !== undefined ? { volume1h: patch.volume1h } : {}),
      }, sampledAt);
      if (price !== undefined || patch.supply !== undefined) {
        recomputeMarketCap(targetCa, chain, sampledAt);
      }
      const state = getTokenState(targetCa, chain);
      const marketCap = patch.marketCap !== undefined
        ? patch.marketCap
        : (typeof state?.market_cap === 'number' && Number.isFinite(state.market_cap) && state.market_cap > 0
          ? state.market_cap
          : undefined);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        refreshedAt: sampledAt,
        ...(patch.symbol !== undefined ? { symbol: patch.symbol } : {}),
        ...(marketCap !== undefined ? { marketCap } : {}),
        ...(patch.holders !== undefined ? { holders: patch.holders } : {}),
        ...(patch.xHandle !== undefined ? { xHandle: patch.xHandle } : {}),
        ...(patch.iconUrl !== undefined ? { iconUrl: patch.iconUrl } : {}),
      });
    } catch (error) {
      log.warn('[api] monitor gmgn alert refresh failed', { chain, ca: targetCa, error });
      const status = error instanceof HttpError && (error.status === 429 || error.status === 503)
        ? error.status
        : 502;
      res.status(status).json({ error: 'gmgn_refresh_failed' });
    }
  });

  app.post('/api/fomo-users/import', (req, res) => {
    const rows = parseFomoImportRows(req.body);
    if (!rows) {
      res.status(400).json({ error: 'body must be { rows: [...] }' });
      return;
    }
    const existing = new Map(listFomoUsers().map((user) => [user.id, { handle: user.handle, user_id: user.user_id }]));
    const result = importFomoUsers(rows);
    for (const user of listFomoUsers()) {
      const previous = existing.get(user.id);
      if (!previous || previous.handle !== user.handle || previous.user_id !== user.user_id) enqueueFomoDiscovery(user);
    }
    res.json(result);
  });

  app.get('/api/fomo/follow-sync', (_req, res) => {
    res.json(getFomoFollowSync(config.fomoAlitaUserId) ?? null);
  });

  app.post('/api/fomo/follow-sync', async (_req, res) => {
    const result = await runAlitaFollowSync();
    res.status(result.ok ? 200 : 502).json(result);
  });
  app.get('/api/tracked-cas/search', (req, res) => {
    const query = req.query.q;
    if (typeof query !== 'string' || query.length > 128) {
      res.status(400).json({ error: 'q must be a single string of at most 128 characters' });
      return;
    }
    const rows = searchTrackedCas(query);
    res.json(rows.map((row) => ({
      ...row,
      iconUrl: `/api/token-avatar/${row.chain}/${encodeURIComponent(row.address)}`,
    })));
  });
  app.get('/api/tracked-cas', (_req, res) => {
    res.json(listTrackedCas().map(toTrackedCa));
  });

  app.post('/api/tracked-cas', (req, res) => {
    const parsed = parseTrackedCaBody(req.body);
    if (isParseError(parsed)) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const r = enqueueTrackedCa({
      address: parsed.address,
      chain: parsed.chain,
      note: parsed.note,
      ...(parsed.entryUsd !== undefined ? { entryUsd: parsed.entryUsd } : {}),
    });
    if (r.kind === 'inserted') {
      res.status(201).json(toTrackedCa(r.row));
      return;
    }
    if (r.kind === 'backfilled') {
      res.status(200).json(toTrackedCa(r.row));
      return;
    }
    if (r.kind === 'exists') {
      res.status(409).json({ error: 'CA already tracked on this chain' });
      return;
    }
    if (r.kind === 'chain-disabled') {
      res.json({ skipped: 'chain-disabled' });
      return;
    }
    res.status(200).json({ skipped: isPassTier(parsed.address, parsed.chain) ? 'pass-tier' : 'below-min-usd' });
  });

  app.delete('/api/tracked-cas/:id', (req, res) => {
    deleteTrackedCa(req.params.id);
    res.status(204).end();
  });

  app.post('/api/monitor/alerts/refresh-gmgn', async (req, res) => {
    const body: unknown = req.body;
    const rawChain = typeof body === 'object' && body !== null && !Array.isArray(body)
      ? Reflect.get(body, 'chain')
      : undefined;
    const rawCa = typeof body === 'object' && body !== null && !Array.isArray(body)
      ? Reflect.get(body, 'ca')
      : undefined;
    if (typeof rawChain !== 'string' || !isChain(rawChain) ||
        typeof rawCa !== 'string' || rawCa.trim().length < 1 || rawCa.trim().length > 128) {
      res.status(400).json({ error: 'valid chain and ca are required' });
      return;
    }
    if (!gmgnRefresh) {
      res.status(503).json({ error: 'gmgn_unavailable' });
      return;
    }
    const chain = rawChain;
    const targetCa = canonicalCa(rawCa.trim(), chain);
    try {
      const patch = await gmgnRefresh(targetCa, chain);
      const sampledAt = Date.now();
      const price = typeof patch.price === 'number' && Number.isFinite(patch.price) && patch.price > 0
        ? patch.price
        : undefined;
      updateTokenMetrics(targetCa, chain, {
        ...(price !== undefined ? { price } : {}),
        ...(patch.symbol !== undefined ? { symbol: patch.symbol } : {}),
        ...(patch.liquidity !== undefined ? { liquidity: patch.liquidity } : {}),
        ...(patch.holders !== undefined ? { holders: patch.holders } : {}),
        ...(patch.supply !== undefined ? { supply: patch.supply } : {}),
        ...(patch.xHandle !== undefined ? { xHandle: patch.xHandle } : {}),
        ...(patch.deployedAt !== undefined ? { deployedAt: patch.deployedAt } : {}),
        ...(patch.iconUrl !== undefined ? { iconUrl: patch.iconUrl } : {}),
        ...(patch.volume24h !== undefined ? { volume24h: patch.volume24h } : {}),
        ...(patch.buyVol24h !== undefined ? { buyVol24h: patch.buyVol24h } : {}),
        ...(patch.sellVol24h !== undefined ? { sellVol24h: patch.sellVol24h } : {}),
        ...(patch.volume1h !== undefined ? { volume1h: patch.volume1h } : {}),
      }, sampledAt);
      if (price !== undefined || patch.supply !== undefined) {
        recomputeMarketCap(targetCa, chain, sampledAt);
      }
      const state = getTokenState(targetCa, chain);
      const marketCap = patch.marketCap !== undefined
        ? patch.marketCap
        : (typeof state?.market_cap === 'number' && Number.isFinite(state.market_cap) && state.market_cap > 0
          ? state.market_cap
          : undefined);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        refreshedAt: sampledAt,
        ...(patch.symbol !== undefined ? { symbol: patch.symbol } : {}),
        ...(marketCap !== undefined ? { marketCap } : {}),
        ...(patch.holders !== undefined ? { holders: patch.holders } : {}),
        ...(patch.xHandle !== undefined ? { xHandle: patch.xHandle } : {}),
        ...(patch.iconUrl !== undefined ? { iconUrl: patch.iconUrl } : {}),
      });
    } catch (error) {
      log.warn('[api] monitor gmgn alert refresh failed', { chain, ca: targetCa, error });
      const status = error instanceof HttpError && (error.status === 429 || error.status === 503)
        ? error.status
        : 502;
      res.status(status).json({ error: 'gmgn_refresh_failed' });
    }
  });

  app.put('/api/tokens/:chain/:ca/description', (req, res) => {
    const { chain, ca } = req.params;
    if (!isChain(chain) || ca.length < 1 || ca.length > 128) {
      res.status(400).json({ error: 'invalid token identity' });
      return;
    }
    const parsed = parseTokenDescription(req.body);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const author = req.principal?.email ?? (req.principal?.role === 'service' ? 'service' : '');
    res.json({ data: setTokenDescription(ca, chain, parsed.summary, parsed.details, author) });
  });

  app.get('/api/tokens/:chain/:ca/description/history', (req, res) => {
    const { chain, ca } = req.params;
    if (!isChain(chain) || ca.length < 1 || ca.length > 128) {
      res.status(400).json({ error: 'invalid token identity' });
      return;
    }
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 50));
    res.json({ data: getTokenDescriptionHistory(ca, chain, limit) });
  });

  // User note updates are admin-only and chain-scoped; unknown tracked CA → 404.
  app.put('/api/tokens/:chain/:ca/note', (req, res) => {
    if (!isChain(req.params.chain)) {
      res.status(400).json({ error: 'invalid chain' });
      return;
    }
    const body = req.body as unknown;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      res.status(400).json({ error: 'body must be a JSON object' });
      return;
    }
    const b = body as Record<string, unknown>;
    if (Object.keys(b).some((key) => key !== 'note') || typeof b.note !== 'string' || b.note.length > 1_300_000) {
      res.status(400).json({ error: 'note must be a string up to 1300000 characters' });
      return;
    }
    const row = setTrackedCaNote(req.params.ca, req.params.chain, b.note);
    if (!row) {
      res.status(404).json({ error: 'tracked CA not found' });
      return;
    }
    res.json({ ca: row.address, chain: row.chain, note: row.user_note });
  });

  // User vision note updates are admin-only and chain-scoped; unknown tracked CA → 404.
  app.put('/api/tokens/:chain/:ca/vision-note', (req, res) => {
    if (!isChain(req.params.chain)) {
      res.status(400).json({ error: 'invalid chain' });
      return;
    }
    const body = req.body as unknown;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      res.status(400).json({ error: 'body must be a JSON object' });
      return;
    }
    const b = body as Record<string, unknown>;
    if (Object.keys(b).some((key) => key !== 'note') || typeof b.note !== 'string' || b.note.length > 1_300_000) {
      res.status(400).json({ error: 'note must be a string up to 1300000 characters' });
      return;
    }
    const row = setTrackedCaVisionNote(req.params.ca, req.params.chain, b.note);
    if (!row) {
      res.status(404).json({ error: 'tracked CA not found' });
      return;
    }
    res.json({ ca: row.address, chain: row.chain, visionNote: row.vision_note });
  });

  // User-set tier for a tracked CA (dashboard Tier column). Absent/null tier clears it.
  app.put('/api/tier', (req, res) => {
    const parsed = parseTierBody(req.body);
    if (isParseError(parsed)) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (isPassTier(parsed.ca, parsed.chain)) {
      if (parsed.tier !== 'P') {
        res.status(409).json({ error: 'CA is permanently blocked as Pass and cannot be re-tiered or cleared' });
        return;
      }
    } else if (!findTrackedCa(parsed.ca, parsed.chain, true) && !getTier(parsed.ca, parsed.chain)) {
      res.status(404).json({ error: 'CA not tracked' });
      return;
    }
    if (parsed.tier === null) {
      deleteTier(parsed.ca, parsed.chain);
    } else {
      setTier(parsed.ca, parsed.chain, parsed.tier);
    }
    res.json({ ca: canonicalCa(parsed.ca, parsed.chain), chain: parsed.chain, tier: parsed.tier });
  });

  // Native watchers use one idempotent trade ingest; a newly inserted BUY also
  // handles CA admission. Manual CA additions use the separate admin-only route.
  app.post('/api/wallet-watch/trades', async (req, res) => {
    const parsed = parseWatchTradeBody(req.body);
    if (isParseError(parsed)) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (parsed.provenance !== 'historical' && parsed.ts < getTrackingSinceMs()) {
      res.json({ inserted: 0, skipped: 'pre-deploy' });
      return;
    }
    const recentTrade = parsed.ts > Date.now() - CA_INFLOW_WINDOW_MS;
    if (isPassTier(parsed.ca, parsed.chain)) {
      res.json({ inserted: 0, skipped: 'pass-tier' });
      return;
    }
    const wallet = findWalletByAddress(parsed.wallet, parsed.chain);
    if (!wallet || wallet.tracking_active === 0) {
      // The watcher may still have this address cached after leaderboard sync.
      res.status(404).json({ error: 'wallet not tracked' });
      return;
    }
    const valuation = resolveWalletTradeValue(parsed);
    if (
      valuation.amountUsd === null &&
      valuation.price === null &&
      parsed.tokenAmount &&
      parsed.tokenAmount > 0 &&
      parsed.provenance !== 'historical'
    ) {
      const live = await lookupLiveFallbackPrice(parsed.ca, wallet.chain, parsed.ts);
      if (live) {
        const value = parsed.tokenAmount * live.price;
        if (Number.isFinite(value) && value > 0) {
          valuation.price = live.price;
          valuation.amountUsd = value;
          valuation.valuationSource = 'cache';
          valuation.priceAt = live.at;
        }
      }
    }
    const inserted =
      parsed.side === 'transfer'
        ? 0
        : insertTrades(
            wallet.id,
            [
              {
                tx: parsed.tx,
                ts: parsed.ts,
                side: parsed.side,
                ca: parsed.ca,
                chain: wallet.chain,
                amountUsd: valuation.amountUsd,
                price: valuation.price,
                tokenAmount: parsed.tokenAmount ?? null,
                valuationSource: valuation.valuationSource,
                priceAt: valuation.priceAt,
              },
            ],
            'watch',
          );
    if (parsed.provenance !== 'historical' && parsed.side === 'buy' && inserted > 0 &&
        valuation.amountUsd !== null && valuation.amountUsd > 0) {
      appendAlertMetricObservation(getDb(), parsed.ca, parsed.chain, 'trackerBuy', valuation.amountUsd, parsed.ts, {
        name: wallet.name,
        address: wallet.address,
      });
    }
    if (parsed.provenance !== 'historical' && parsed.side === 'sell' && inserted > 0 &&
        valuation.amountUsd !== null && valuation.amountUsd > 0) {
      appendAlertMetricObservation(getDb(), parsed.ca, parsed.chain, 'trackerSell', valuation.amountUsd, parsed.ts, {
        name: wallet.name,
        address: wallet.address,
      });
    }
    if (parsed.provenance !== 'historical' && parsed.side === 'buy' && inserted > 0) {
      enqueueTrackedCa({
        address: parsed.ca,
        chain: parsed.chain,
        note: 'wallet-trade',
        buyTs: parsed.ts,
        provenance: parsed.provenance,
        ...(valuation.amountUsd !== null && valuation.amountUsd > 0 ? { entryUsd: valuation.amountUsd } : {}),
      });
    }
    // Transfers refresh balances for already-active CAs but cannot admit them.
    if (parsed.provenance !== 'historical' && recentTrade && findTrackedCa(parsed.ca, parsed.chain) &&
        (parsed.side === 'transfer' || inserted > 0)) {
      kickWalletRow(wallet, parsed.ca);
    }
    res.json({ inserted });
  });

  // FOMO alert ingest (daemon → POST /api/fomo-watch/trades). ONE trade per
  // request — survivors are posted individually. Reposting is a no-op:
  // UNIQUE(event_id) via insertFomoTrade's ON CONFLICT DO NOTHING. A BUY DOES
  // enqueue the CA for tracking (insertTrackedCa + kickCAs) so the poller picks
  // it up; that is tracked-CA state, NOT wallet state. No FOMO path may touch
  // wallet state — no wallet_trades / insertTrades / kickWalletRow here, ever.
  app.post('/api/fomo-watch/trades', (req, res) => {
    const parsed = parseFomoWatchTradeBody(req.body);
    if (isParseError(parsed)) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (parsed.ts > Date.now()) {
      res.status(400).json({ error: 'ts cannot be in the future' });
      return;
    }
    if (parsed.provenance !== 'historical' && parsed.ts < getTrackingSinceMs()) {
      res.json({ inserted: 0, skipped: 'pre-deploy' });
      return;
    }
    const recentTrade = parsed.ts > Date.now() - CA_INFLOW_WINDOW_MS;
    // A FOMO user is NOT a wallet — resolve through the fomo_users accessors
    // only: userId (stable) first, handle (the 102/102-present fallback).
    const user =
      (parsed.userId !== undefined ? findFomoUserByUserId(parsed.userId) : undefined) ??
      (parsed.trader !== undefined ? findFomoUserByHandle(parsed.trader) : undefined);
    if (!user) {
      // Inserting would violate the fomo_users FK (mirrors the wallet 404).
      // The 404 is the daemon's "refresh my watch list" cue — not a blind retry.
      res.status(404).json({ error: 'fomo user not tracked' });
      return;
    }
    const created = insertFomoTrade({
      fomo_user_id: user.id,
      event_id: parsed.eventId,
      ca: parsed.ca,
      chain: parsed.chain,
      type: parsed.type,
      usd_value: parsed.usdValue ?? null,
      trade_usd: parsed.tradeUsd ?? null,
      price: parsed.price ?? null,
      token: parsed.token ?? null,
      ts: parsed.ts,
    });
    if (created && parsed.provenance !== 'historical' && parsed.type === 'buy' &&
        parsed.tradeUsd !== undefined && parsed.tradeUsd > 0) {
      appendAlertMetricObservation(getDb(), parsed.ca, parsed.chain, 'trackerBuy', parsed.tradeUsd, parsed.ts, {
        name: user.handle,
      }, 'fomo');
    }
    if (created && parsed.provenance !== 'historical' && parsed.type === 'sell' &&
        parsed.tradeUsd !== undefined && parsed.tradeUsd > 0) {
      appendAlertMetricObservation(getDb(), parsed.ca, parsed.chain, 'trackerSell', parsed.tradeUsd, parsed.ts, {
        name: user.handle,
      }, 'fomo');
    }
    // A watched user's BUY pulls the CA into the tracked queue EXACTLY like a
    // wallet-watch buy (user 2026-09-30): same enqueueTrackedCa gate, the buy's
    // usdValue is the entry size, so a KNOWN sub-minUsd buy is skipped and an
    // unpriced buy fails open. Only for a genuinely NEW trade row, so a replayed
    // alert stays a strict no-op. Still no wallet state here.
    if (created && parsed.provenance !== 'historical' && parsed.type === 'buy') {
      enqueueTrackedCa({
        address: parsed.ca,
        chain: parsed.chain,
        note: 'fomo',
        buyTs: parsed.ts,
        provenance: parsed.provenance,
        ...(parsed.usdValue !== undefined ? { entryUsd: parsed.usdValue } : {}),
      });
    }
    // Resolve the alert's wallet + measure its holding off the response path
    // (fire-and-forget; a missing/unresolvable txHash is a silent no-op). This
    // touches only the fomo_* tables — still no wallet state here.
    if (created && parsed.provenance !== 'historical' && recentTrade &&
        findTrackedCa(parsed.ca, parsed.chain) && parsed.txHash !== undefined) {
      kickFomoHoldings(user.id, parsed.chain, parsed.ca, parsed.txHash);
    }
    if (created) {
      const fomoApiUserId = user.user_id ?? parsed.userId;
      if (parsed.userId !== undefined && user.user_id === null) {
        updateFomoUser(user.id, { user_id: parsed.userId });
      }
      if (parsed.provenance !== 'historical' && recentTrade && findTrackedCa(parsed.ca, parsed.chain)) {
        kickFomoPositions(user.id, user.handle, parsed.eventId, fomoApiUserId);
      }
    }
    res.json({ inserted: created ? 1 : 0 });
  });

  // CA detail is assembled from cached token state and the latest holder snapshot.
  app.get('/api/tokens/:chain/:ca/signal', (req, res) => {
    const { chain, ca } = req.params;
    if (!(CHAINS as readonly string[]).includes(chain)) {
      res.status(400).json({ error: `invalid chain "${chain}"` });
      return;
    }
    if (chain === 'sol' ? !isSolanaAddress(ca) : !EVM_ADDRESS.test(ca)) {
      res.status(400).json({ error: 'invalid CA address' });
      return;
    }
    const signal = assembleTrackedCaSignal(ca, chain as Chain);
    if (!signal) {
      res.status(404).json({ error: 'tracked CA not found' });
      return;
    }
    res.json(signal);
  });

  app.get('/api/tokens/:chain/:ca/detail', (req, res) => {
    const { chain, ca } = req.params;
    if (!(CHAINS as readonly string[]).includes(chain)) {
      res.status(400).json({ error: `invalid chain "${chain}"` });
      return;
    }
    const detail = buildTokenDetail(ca, chain as Chain, 'gmgn');
    if (!detail) {
      res.status(404).json({ error: 'token not tracked (waiting for first poll)' });
      return;
    }
    res.json(detail);
  });

  // Serve cached chart data only; opening a dashboard detail must not trigger upstream crawling.
  app.get('/api/tokens/:chain/:ca/balance-chart', (req, res) => {
    const { chain, ca } = req.params;
    const window = ['day', 'week', 'month'].includes(String(req.query.window))
      ? (req.query.window as 'day' | 'week' | 'month')
      : 'day';
    if (!(CHAINS as readonly string[]).includes(chain)) {
      res.status(400).json({ error: `invalid chain "${chain}"` });
      return;
    }
    balanceSeries(ca, chain as Chain, window, { allowRefresh: false })
      .then((series) => res.json(series))
      .catch((error: unknown) => {
        res.status(502).json({ error: String(error).slice(0, 200) });
      });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof SyntaxError && 'type' in err && err.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'body must be valid JSON' });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    log.error('[api] unhandled', err);
    res.status(500).json({ error: message });
  });

  return Object.assign(app, { missingDashboardSolFw: dashboard.missingDashboardSolFw });
}
