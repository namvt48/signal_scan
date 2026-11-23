import { getDb, insertWallet, type WalletRow } from './db.js';
import { listTrackedCasSinceDeploy } from './settings.js';
import { log } from './log.js';
import { isSolanaAddress } from './shared/chain.js';
import { refreshSolWalletHoldings, type SolWalletRefreshResult } from './sol-wallet-refresh.js';
import { enqueueAllFomoDiscoveries } from './fomo-balance-discovery.js';

const LEADERBOARD_URL = 'https://smartmoney-web-ashy.vercel.app/api/leaderboard';
export interface LeaderboardWallet { address: string; name: string }
export interface SolWalletSyncResult extends SolWalletRefreshResult { added: number; removed: number; total: number }

export function parseLeaderboardWallets(input: unknown): LeaderboardWallet[] {
  if (!input || typeof input !== 'object' || !('wallets' in input) || !('count' in input) || !('total' in input)) {
    throw new Error('leaderboard response is missing wallets/count/total');
  }
  const { wallets, count, total } = input;
  // A partial or empty response must never hide tracked wallets.
  if (!Array.isArray(wallets) || wallets.length === 0 || count !== wallets.length || total !== count) {
    throw new Error('leaderboard wallet list is empty or incomplete');
  }
  const seen = new Set<string>();
  const parsed: LeaderboardWallet[] = [];
  for (const [index, row] of (wallets as unknown[]).entries()) {
    if (!row || typeof row !== 'object' || !('address' in row) ||
        typeof row.address !== 'string' || !isSolanaAddress(row.address)) {
      throw new Error(`leaderboard wallet ${index + 1} is not a valid Solana address`);
    }
    const label = 'label' in row ? row.label : null;
    const tag = 'tag' in row ? row.tag : null;
    if ((label != null && typeof label !== 'string') || (tag != null && typeof tag !== 'string')) {
      throw new Error(`leaderboard wallet ${index + 1} has an invalid label or tag`);
    }
    if (seen.has(row.address)) continue;
    seen.add(row.address);
    const cleanLabel = label?.trim();
    const cleanTag = tag?.trim();
    const name = cleanLabel && cleanTag ? `${cleanLabel} - ${cleanTag}` : cleanLabel || cleanTag || `W${index + 1}`;
    parsed.push({ address: row.address, name });
  }
  return parsed;
}

export async function fetchLeaderboardWallets(fetcher: typeof fetch = fetch): Promise<LeaderboardWallet[]> {
  const response = await fetcher(LEADERBOARD_URL, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`leaderboard returned HTTP ${response.status}`);
  return parseLeaderboardWallets(await response.json() as unknown);
}

export function reconcileSolWallets(target: readonly LeaderboardWallet[]): { added: number; removed: number; total: number } {
  if (target.length === 0 || target.some((wallet) => !isSolanaAddress(wallet.address))) {
    throw new Error('refusing an empty or invalid leaderboard wallet snapshot');
  }
  const db = getDb();
  return db.transaction(() => {
    const hide = db.prepare('UPDATE wallets SET tracking_active = 0 WHERE id = ? AND tracking_active = 1');
    const activate = db.prepare('UPDATE wallets SET name = ?, tracking_active = 1 WHERE id = ? AND (name <> ? OR tracking_active = 0)');
    const existing = db.prepare("SELECT id, address, tracking_active FROM wallets WHERE chain = 'sol'").all() as Pick<WalletRow, 'id' | 'address' | 'tracking_active'>[];
    const byAddress = new Map(existing.map((wallet) => [wallet.address, wallet]));
    const desired = new Set(target.map((wallet) => wallet.address));
    let added = 0;
    let removed = 0;
    for (const wallet of existing) {
      if (desired.has(wallet.address)) continue;
      removed += hide.run(wallet.id).changes;
    }
    for (const item of target) {
      const prior = byAddress.get(item.address);
      if (prior) {
        activate.run(item.name, prior.id, item.name);
        // Added to the active watchlist, not necessarily inserted into SQLite.
        if (prior.tracking_active === 0) added++;
        continue;
      }
      insertWallet({ address: item.address, name: item.name, tags: [], chain: 'sol', source: 'leaderboard' });
      added++;
    }
    return { added, removed, total: target.length };
  })();
}

let running = false;
export function solWalletSyncInProgress(): boolean { return running; }

export async function runSolWalletSync(options: {
  fetchSnapshot?: () => Promise<LeaderboardWallet[]>;
  refresh?: () => Promise<SolWalletRefreshResult>;
} = {}): Promise<SolWalletSyncResult> {
  if (running) throw new Error('SOL wallet synchronization already running');
  running = true;
  try {
    const target = await (options.fetchSnapshot ?? fetchLeaderboardWallets)();
    const delta = reconcileSolWallets(target);
    log.info(`[sol-wallet-sync] reconciled added=${delta.added} removed=${delta.removed} total=${delta.total}`);
    if (delta.added > 0 || delta.removed > 0) enqueueAllFomoDiscoveries();
    const refreshFn = options.refresh ?? (() => refreshSolWalletHoldings(listTrackedCasSinceDeploy()));
    const refresh = await refreshFn();
    return { ...delta, ...refresh };
  } catch (error) {
    log.error('[sol-wallet-sync] failed', error);
    throw error;
  } finally {
    running = false;
  }
}
