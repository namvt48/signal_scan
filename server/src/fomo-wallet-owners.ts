import { getDb } from './db.js';
import type { Chain } from './shared/chain.js';

export type FomoWalletOwnerLookup = (chain: Chain, address: string) => string | undefined;

/** One lookup per signal read; links never join the trade or balance aggregates. */
export function snapshotFomoWalletOwners(): FomoWalletOwnerLookup {
  let owners: Map<string, string> | undefined;
  return (chain, address) => {
    if (!owners) {
      const rows = getDb().prepare(`
        WITH claims(chain, address, owner) AS (
          SELECT w.chain, w.address, l.fomo_user_id FROM fomo_user_wallets l
            JOIN wallets w ON w.address = l.address AND w.chain = l.chain AND w.tracking_active = 1
          UNION ALL
          SELECT w.chain, w.address, u.id FROM fomo_users u JOIN wallets w
            ON w.address = trim(u.wallet_solana) AND w.chain = 'sol' AND w.tracking_active = 1
          UNION ALL
          SELECT w.chain, w.address, u.id FROM fomo_users u JOIN wallets w
            ON w.address = lower(trim(u.wallet_evm)) AND w.chain <> 'sol' AND w.tracking_active = 1
        ), resolved AS (
          SELECT chain, address, min(owner) AS owner FROM claims GROUP BY chain, address
          HAVING min(owner) = max(owner)
        ) SELECT r.chain, r.address, u.handle FROM resolved r JOIN fomo_users u ON u.id = r.owner
      `).iterate() as Iterable<{ chain: string; address: string; handle: string }>;
      owners = new Map();
      for (const row of rows) owners.set(`${row.chain}:${row.address}`, row.handle);
    }
    return owners.get(`${chain}:${address}`);
  };
}
