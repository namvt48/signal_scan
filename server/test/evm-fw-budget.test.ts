import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { config } from '../src/config.js';
import { getDb, open } from '../src/db.js';
import { FwAlchemyBudgetExceeded, reserveFwAlchemyCu } from '../src/providers/evm-fw-budget.js';

test('all FW Alchemy reads share an atomic UTC budget that survives a restart; rejected attempts do not consume it', t => {
  const original = config.evmFwAlchemyDailyCu;
  const dir = mkdtempSync(join(tmpdir(), 'fw-cu-'));
  const path = join(dir, 'market.db');
  t.after(() => { config.evmFwAlchemyDailyCu = original; getDb().close(); rmSync(dir, { recursive: true }); });
  config.evmFwAlchemyDailyCu = 146;
  open(path);
  const day = Date.parse('2026-03-01T23:59:59Z');
  reserveFwAlchemyCu('alchemy_getAssetTransfers', day);
  getDb().close(); open(path);
  assert.throws(() => reserveFwAlchemyCu('alchemy_getAssetTransfers', day), FwAlchemyBudgetExceeded);
  reserveFwAlchemyCu('eth_call', day);
  assert.throws(() => reserveFwAlchemyCu('eth_getCode', day), FwAlchemyBudgetExceeded);
  reserveFwAlchemyCu('eth_getCode', day + 1000);
  assert.deepEqual(getDb().prepare('SELECT day_utc, used_cu FROM evm_fw_alchemy_budget ORDER BY day_utc').all(), [
    { day_utc: '2026-03-01', used_cu: 146 }, { day_utc: '2026-03-02', used_cu: 20 },
  ]);
  config.evmFwAlchemyDailyCu = 0;
  assert.throws(() => reserveFwAlchemyCu('eth_chainId', day), FwAlchemyBudgetExceeded);
});
