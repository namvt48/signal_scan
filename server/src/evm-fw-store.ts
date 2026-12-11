import { getDb, type MetricPollCacheRow } from './db.js';
import { isPublishedPoint, type PublishedFwPoint } from './evm-fw-policy.js';
import type { EvmChain as EvmFwChain } from './shared/chain.js';

export type AgeProof = { address: string; tx_hash: string; tx_sec: number; proven_at_block: number; exact: 0 | 1 };

export function cachedAgeProofs(chain: EvmFwChain, addresses: string[]): Map<string, AgeProof> {
  const result = new Map<string, AgeProof>();
  for (let i = 0; i < addresses.length; i += 500) {
    const chunk = addresses.slice(i, i + 500);
    const slots = chunk.map(() => '?').join(',');
    const rows = getDb().prepare(`SELECT address, tx_hash, tx_sec, proven_at_block, exact FROM evm_fw_wallet_age
      WHERE chain = ? AND address IN (${slots})`).all(chain, ...chunk) as AgeProof[];
    for (const row of rows) result.set(row.address, row);
  }
  return result;
}

/** Only a canonical signed transaction is durable; absence, RPC failure and inferred ages are not. */
export function saveAgeProofs(chain: EvmFwChain, proofs: AgeProof[]): void {
  if (!proofs.length) return;
  const db = getDb();
  const put = db.prepare(`INSERT INTO evm_fw_wallet_age(chain,address,tx_hash,tx_sec,proven_at_block,exact) VALUES(?,?,?,?,?,?)
    ON CONFLICT(chain,address) DO UPDATE SET tx_hash=excluded.tx_hash, tx_sec=excluded.tx_sec,
      proven_at_block=excluded.proven_at_block, exact=excluded.exact
    WHERE evm_fw_wallet_age.exact=0 AND (excluded.exact=1 OR excluded.tx_sec < evm_fw_wallet_age.tx_sec)`);
  db.transaction(() => { for (const p of proofs) put.run(chain, p.address, p.tx_hash, p.tx_sec, p.proven_at_block, p.exact); })();
}

export function previousScan(row: MetricPollCacheRow | undefined): { history: PublishedFwPoint[]; blockNumber?: number; blockHash?: string } {
  const empty = { history: [] };
  if (!row?.response_json) return empty;
  try {
    const payload = JSON.parse(row.response_json);
    return {
      history: Array.isArray(payload?.history) ? payload.history.filter(isPublishedPoint).slice(-336) : [],
      blockNumber: payload?.publishable === true && Number.isSafeInteger(payload.blockNumber) ? payload.blockNumber : undefined,
      blockHash: payload?.publishable === true && typeof payload.blockHash === 'string' ? payload.blockHash : undefined,
    };
  } catch { return empty; }
}
