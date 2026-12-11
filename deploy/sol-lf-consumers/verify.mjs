import assert from 'node:assert/strict';

// Both the repository test and pinned-image build run this against real assembler/DTO code.
export async function verify(load) {
  const { open, getDb, getTokenState, insertTrackedCa } = await load('db');
  const { nansenScore, assembleSignals } = await load('signals');
  const { exportTrackedToken, exportTrackedFomoToken } = await load('public-export');
  const { selectPeriodicScanSignals } = await load('periodic-scan');
  const { thresholdDefaults, updateThresholds } = await load('settings');
  open(':memory:');
  const db = getDb();
  // The gateway migrates the real shared table. Old reader images never own that migration.
  if (!db.pragma('table_info(token_state)').some(c => c.name === 'sol_lf_json')) {
    db.exec('ALTER TABLE token_state ADD COLUMN sol_lf_json TEXT');
  }
  const th = { ...thresholdDefaults(), minUsd: 0, minMc: 0, lfMin: 1e6, lfMax: 300e6 };
  updateThresholds(th);
  const now = Date.now();
  for (const [ca, chain, lf, partial, expectedPass] of [
    ['partial280', 'sol', 280e6, true, false], ['partial320', 'sol', 320e6, true, false],
    ['legacy280', 'sol', 280e6, false, true], ['0x01', 'base', 280e6, false, true],
  ]) {
    const proof = partial ? { chain, mint: ca, totalUnits: String(lf), cutoffExclusiveUTCSeconds: 123,
      coverage: 'partial', status: 'verified_subtotal', pending: [] } : undefined;
    insertTrackedCa({ address: ca, chain, note: 'offline-score-check', entryUsd: 1000 });
    db.prepare(`INSERT INTO token_state(ca,chain,symbol,supply,price,volume24h,t100_multiple,
      nansen_fresh_pct,fresh_updated_at,genesis_bal,sol_lf_json) VALUES (?,?, 'CHECK',1e9,1,1,0.5,0,?,?,?)`)
      .run(ca, chain, now, lf, proof ? JSON.stringify(proof) : null);
    const score = nansenScore(getTokenState(ca, chain), th, now);
    assert.deepEqual([score.lf, score.lfPass, score.score, score.complete],
      [lf, expectedPass, Number(expectedPass), !partial], ca + ': zero-score rejection gate');
    const sig = assembleSignals(now, false).find(s => s.ca === ca);
    assert.ok(sig, ca + ': normal dashboard signal');
    const projection = p => [p.lf, p.pass.lf, p.score, p.lfDetails];
    const expected = [lf, expectedPass, Number(expectedPass), proof];
    assert.deepEqual(projection(sig.nansen), expected, ca + ': dashboard');
    for (const project of [exportTrackedToken, exportTrackedFomoToken]) {
      assert.deepEqual(projection(project(chain, ca, now).metrics), expected, ca + ': ' + project.name);
    }
    // Both amounts would pass this independent periodic-scan ceiling if provenance were lost.
    const forScan = { ...sig, dataUpdatedAt: { volume24h: now } };
    assert.equal(selectPeriodicScanSignals([forScan], { enabled: true, maxVolume24hUsd: 10,
      maxLowFloatTokens: 400e6 }).length, partial ? 0 : 1, ca + ': periodic report');
  }
}
