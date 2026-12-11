import type Database from 'better-sqlite3';
import { config } from '../config.js';
import { getDb } from '../db.js';

// Alchemy EVM method CU (not Throughput CU). https://www.alchemy.com/docs/reference/compute-unit-costs
export function fwMethodCu(method: string): number {
  switch (method) {
    case 'eth_chainId': return 0;
    case 'eth_call': return 26;
    case 'alchemy_getAssetTransfers': return 120;
    case 'eth_getBlockByNumber': case 'eth_getTransactionByHash':
    case 'eth_getTransactionCount': case 'eth_getCode': return 20;
    default: throw new Error('Unknown FW Alchemy method cost');
  }
}

export class FwAlchemyBudgetExceeded extends Error {
  constructor() { super('EVM FW Alchemy UTC daily budget exhausted'); }
}

const statements = new WeakMap<Database.Database, Database.Statement>();
/** Charge each physical HTTP attempt, including failures/retries, against the one shared producer budget. */
export function reserveFwAlchemyCu(method: string, at = Date.now()): void {
  const limit = config.evmFwAlchemyDailyCu;
  if (limit === null) return;
  const cost = fwMethodCu(method);
  if (limit === 0 || cost > limit) throw new FwAlchemyBudgetExceeded();
  if (!cost) return;
  const db = getDb();
  let stmt = statements.get(db);
  if (!stmt) {
    stmt = db.prepare(`INSERT INTO evm_fw_alchemy_budget(day_utc, used_cu) VALUES (?, ?)
      ON CONFLICT(day_utc) DO UPDATE SET used_cu=used_cu+excluded.used_cu WHERE used_cu+excluded.used_cu<=?`);
    statements.set(db, stmt);
  }
  if (!stmt.run(new Date(at).toISOString().slice(0, 10), cost, limit).changes) throw new FwAlchemyBudgetExceeded();
}
