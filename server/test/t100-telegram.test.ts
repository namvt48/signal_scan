import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../src/api.js';
import { getDb, open } from '../src/db.js';
import { updateTokenAnalytics } from '../src/ingest.js';
import { MonitorAlerts } from '../src/monitor/alerts.js';
import { readMonitorConfig } from '../src/monitor/config.js';
import { MonitorStore } from '../src/monitor/store.js';
import { TelegramBot } from '../src/monitor/telegram.js';
import { exportAlerts } from '../src/public-export.js';
import { t100Mdd } from '../src/snapshot.js';
import { historicalT100Drift, previousT100Series } from '../src/t100-evidence.js';
import { updateTelegramAlertRules } from '../src/telegram-alert-settings.js';
import { createTestAuth } from './auth-testkit.js';

const day = 86_400_000;
const start = Date.UTC(2026, 0, 1);
const original = [100, 100, 100, 100];
const revised = [200, 180, 160, 100];

function sample(ca: string, amounts: number[], round: number, firstBucket = 0): void {
  const receivedAt = start + (10 + round) * day;
  const series = amounts.map((total, i) => ({ t: new Date(start + (firstBucket + i) * day).toISOString(), total }));
  const drawdown = t100Mdd(series)!;
  const previous = previousT100Series(getDb(), ca, 'sol') ?? [];
  updateTokenAnalytics(ca, 'sol', { t100Multiple: drawdown.multiple, t100Pct: drawdown.pct }, receivedAt, {
    id: `${ca}-${round}`, endpoint: '/api/v1/tgm/flows', label: 'top_100_holders',
    from: series[0]!.t, to: new Date(receivedAt).toISOString(), receivedAt,
    collectorBuild: 'test', apiChain: 'solana', bucketCount: series.length, deployDayFloor: null,
    series: series.map(({ t, total }) => ({ date: t, token_amount: total })),
    drawdown, drift: historicalT100Drift(previous, series),
  });
}

function seedMarket(path: string): void {
  open(path);
  try {
    const market = getDb();
    const seed = market.prepare("INSERT INTO token_state (ca, chain, symbol, market_cap, holders) VALUES (?, 'sol', ?, ?, ?)");
    for (const ca of ['REVISED', 'CLEAN', 'SHORT', 'FIRST', 'BOUNDARY', 'SUB', 'SMALL', 'LOWMC', 'LOWHOLDERS', 'LEGACY']) {
      seed.run(ca, ca, ca === 'LOWMC' ? 9_999 : 25_000, ca === 'LOWHOLDERS' ? 999 : 1_000);
      if (ca !== 'LEGACY') sample(ca, ca === 'FIRST' ? revised : original, 1);
    }
    // A prior release recorded and suppressed the 1 -> 2 revision. Do not replay it on upgrade.
    market.prepare("INSERT INTO t100_alert_gate VALUES ('LEGACY', 'sol', 'review')").run();
    market.prepare("INSERT INTO t100_first_observations VALUES ('LEGACY', 'sol', 1, ?)").run(start);
    market.prepare("UPDATE token_state SET t100_history_json = ? WHERE ca = 'LEGACY'")
      .run(JSON.stringify([{ t: start, value: 1 }, { t: start + day, value: 2 }]));
    for (const ca of ['REVISED', 'LOWMC', 'LOWHOLDERS', 'LEGACY']) sample(ca, revised, 2);
    sample('CLEAN', [...original, 50], 2);
    sample('SHORT', [100, 100, 50], 2, 2);
    sample('SMALL', [111, 90, 100, 100], 2); // Two sub-20% rewrites still push the multiple over the threshold.
    sample('SUB', [110, 110, 110, 100], 2);
    sample('BOUNDARY', [120, 120, 120, 100], 2);
    sample('REVISED', revised, 3); // Still above the first multiple, but no new increase.
    sample('LEGACY', [...revised, 80], 3);
    // Shared imports happen after capture: later state must neither unfilter nor suppress a sample.
    market.prepare("UPDATE token_state SET market_cap = 25_000, holders = 1_000 WHERE ca IN ('LOWMC', 'LOWHOLDERS')").run();
    market.prepare("UPDATE token_state SET market_cap = 0, holders = 1 WHERE ca = 'REVISED'").run();
  } finally {
    getDb().close();
  }
}

async function deliverWithRestart(baseUrl: string, token: string, storePath: string): Promise<string[]> {
  let rejected: string | undefined;
  const sent: string[] = [];
  const bot = new TelegramBot('local-test', 'local-chat', async (_url, init) => {
    assert.ok(init?.body instanceof FormData);
    const caption = String(init.body.get('caption'));
    if (caption.startsWith('$REVISED\n') && rejected === undefined) {
      rejected = caption;
      return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 45 } }, { status: 429 });
    }
    sent.push(caption);
    return Response.json({ ok: true });
  }, async () => Uint8Array.of(1));
  const config = readMonitorConfig({ MONITOR_API_TOKEN: token, MONITOR_API_A_URL: baseUrl });
  const now = Date.now();
  for (const at of [now, now + 60_000, now + 60_001]) {
    const store = new MonitorStore(storePath);
    try {
      await new MonitorAlerts(store, config, bot, fetch, () => at).tick();
    } finally {
      store.close();
    }
  }
  assert.ok(rejected && sent.includes(rejected), 'the rejected caption must survive restart and feed acknowledgement');
  return sent;
}

test('real T100 samples cross the shared feed and outbox with capture-time filters and honest history labels', async () => {
  const dir = mkdtempSync(join(tmpdir(), 't100-telegram-'));
  const marketPath = join(dir, 'market.db');
  let server: Server | undefined;
  try {
    seedMarket(marketPath);
    open(join(dir, 'api.db'), marketPath);
    updateTelegramAlertRules({ minMcK: 10, minHolders: 1_000, t100GrowthPct: 20 });
    const auth = await createTestAuth();
    const token = 'monitor-test-token';
    auth.deps.monitorToken = token;
    server = createApp('t100-telegram-test', auth.deps).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const page = await fetch(`${baseUrl}/api/monitor/alerts`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(page.status, 200);
    await page.arrayBuffer();
    assert.equal(getDb().prepare("SELECT recorded_at FROM t100_first_observations WHERE ca = 'REVISED'").pluck().get(), start + 11 * day);
    const publicAlerts = exportAlerts(0, 100).data;
    assert.equal(publicAlerts.find(row => row.ca === 'REVISED')?.snapshot.t100HistoryWarning, 'revised');
    assert.equal(publicAlerts.find(row => row.ca === 'SHORT')?.snapshot.t100HistoryWarning, 'unverified');
    assert.equal(publicAlerts.find(row => row.ca === 'CLEAN')?.snapshot.t100HistoryWarning, undefined);

    const messages = await deliverWithRestart(baseUrl, token, join(dir, 'monitor.db'));
    assert.deepEqual(messages.map(text => text.split('\n')[0]).sort(), ['$CLEAN', '$LEGACY', '$REVISED', '$SHORT', '$SMALL']);
    const message = (ticker: string) => messages.find(text => text.startsWith(`$${ticker}\n`))!;
    assert.match(message('REVISED'), /1 → 2/);
    assert.match(message('REVISED'), /Nansen revised historical balances.*not a confirmed live move/i);
    assert.match(message('SHORT'), /historical comparison unverified.*not a confirmed live move/i);
    assert.match(message('SMALL'), /Nansen revised historical balances/i);
    assert.match(message('LEGACY'), /1 → 2\.5/);
    assert.match(message('LEGACY'), /historical comparison unverified/i);
    assert.match(message('CLEAN'), /Top100 increase: 1 → 2/);
    assert.doesNotMatch(message('CLEAN'), /revised|unverified/i);
  } finally {
    if (server) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
    if (getDb().open) getDb().close();
    rmSync(dir, { recursive: true, force: true });
  }
});
