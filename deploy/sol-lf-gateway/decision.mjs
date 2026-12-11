// Execute with node --input-type=module on stdin in the built image's /app.
// No gateway, production mounts, network, or credentials. Only the final transport is replaced.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleNansenCredit, handleNansenDoor } from './dist/gateway/nansen.js';
import { config } from './dist/config.js';
import { getDb, getSetting, getTokenState, open, saveMetricPollResponse } from './dist/db.js';
import { updateTokenAnalytics, upsertTokenInfo } from './dist/ingest.js';
import { restoreLegacySolLf } from './dist/market-data-migration.js';
import { setupDeadlines } from './dist/setup-cadence.js';
import { loadSetupCache } from './dist/setup-cache.js';

loadSetupCache(join(mkdtempSync(join(tmpdir(), 'sol-lf-')), 'cache.json'));
let admitted = 0;
const transport = { runLimiter: (_api, _opts, fn) => fn(), fetchUpstream: async () => {
  admitted++; return { status: 200, body: '{"data":[]}', headers: new Headers() };
} };
const check = async (chain, label, allowed) => {
  const before = admitted;
  const result = await handleNansenCredit({ endpoint: '/api/v1/tgm/flows', body: { chain, label } }, 'a', transport);
  assert.equal(result.status, allowed ? 200 : 403);
  assert.equal(admitted - before, Number(allowed));
  if (!allowed) assert.equal(result.payload.error, 'nansen_lf_disabled');
};
const now = Date.now();
const target = { address: 'gate', added_at: new Date(now - 1000).toISOString(), deployedAt: now - 2000, hasState: 1 };
for (const pause of [false, true]) {
  config.nansenLfPaused = pause;
  for (const [chain, slug] of [['sol', 'solana'], ['eth', 'ethereum'], ['base', 'base'], ['bsc', 'bnb'], ['robinhood', 'robinhood']]) {
    const allowed = !pause && chain !== 'sol';
    const { lf, series } = setupDeadlines({ ...target, chain }, now);
    assert.equal(lf <= now, allowed);
    assert.ok(series <= now);
    await check(slug, 'exchange', allowed);
    await check(slug, 'top_100_holders', true);
  }
  let fw = 0;
  const fresh = await handleNansenDoor({ endpoint: 'tgm-holders-gini-stats', body: {} }, {
    freshWalletPostJson: async () => { fw++; return { status: 200, json: {} }; },
  });
  assert.equal(fresh.payload.status, 200);
  assert.equal(fw, 1);
}
open(':memory:');
const db = getDb();
const seed = db.prepare("INSERT INTO token_state (ca, chain, genesis_bal, sol_lf_json) VALUES (?, 'sol', ?, ?)");
seed.run('known', 0, null); seed.run('proof', 23, '{"proof":1}');
for (const ca of ['known', 'proof', 'metric']) saveMetricPollResponse(ca, 'sol', 'lf', 10, 10, { total: 17 });
const entries = ['known', 'proof', 'metric', 'file'].map(ca => ({ ca, chain:'sol', genesis_bal:2 }));
for (let i = 0; i < 2; ++i) restoreLegacySolLf(entries);
assert.equal(getSetting('solLfCacheReadyV1'), '1');
for (const [ca, value, proof] of [['known',0,null], ['proof',23,'{"proof":1}'], ['metric',17,null], ['file',2,null]]) {
  upsertTokenInfo({ ca, chain: 'sol', price: 0, liquidity: 0, supply: 0, holders: 0, genesisBal: 88 });
  updateTokenAnalytics(ca, 'sol', { t100Pct: 2, genesisBal: 99 });
  const state = getTokenState(ca, 'sol');
  assert.equal(state.genesis_bal, value); assert.equal(state.sol_lf_json, proof); assert.equal(state.t100_pct, 2);
}
console.log('PASS: compiled dispatch + scheduler, global pause both states × 5 chains; T100/FW unchanged; owner readiness, LF precedence, zero and evidence survive both upserts');
