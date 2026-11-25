import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MonitorStore } from '../src/monitor/store.js';
import { NansenDailyReport, formatDailyReport } from '../src/monitor/nansen-daily-report.js';
import type { MonitorConfig } from '../src/monitor/config.js';
import type { MetricSample } from '../src/monitor/types.js';

function baseConfig(overrides: Partial<MonitorConfig> = {}): MonitorConfig {
  return {
    port: 3000,
    metricsUrl: 'http://localhost:3000/monitor/metrics',
    sampleIntervalMs: 60_000,
    retentionDays: 14,
    dbPath: ':memory:',
    telegramBotToken: 'test-token',
    telegramChatId: 'alerts-chat',
    telegramPeriodicChatId: 'periodic-chat',
    telegramResourceChatId: '-1004208519739',
    sharkScanUrl: 'https://example.com/shark',
    solPriceUrl: 'https://example.com/sol',
    timezone: 'Asia/Ho_Chi_Minh',
    alertMinConfidence: 0.5,
    alertMinMarketCapUsd: 10_000,
    alertMinLiquidityUsd: 1_000,
    alertMinVolume24hUsd: 5_000,
    alertMinSwaps24h: 10,
    nansenDailyReportUtcHour: 0,
    ...overrides,
  };
}

async function withStore<T>(fn: (store: MonitorStore, dbPath: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'nansen-daily-report-test-'));
  const dbPath = join(dir, 'monitor.db');
  const store = new MonitorStore(dbPath, 14);
  try {
    return await fn(store, dbPath);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function sample(remaining: number | null, timestamp: number, overrides: Partial<MetricSample> = {}): MetricSample {
  return {
    provider: 'Nansen',
    key: 'account-balance',
    label: 'Nansen account',
    unit: 'credits',
    used: null,
    remaining,
    limit: null,
    threshold: null,
    status: 'ok',
    source: 'gateway',
    updatedAt: new Date(timestamp).toISOString(),
    ...overrides,
  };
}

function insertSample(store: MonitorStore, remaining: number | null, timestamp: number): void {
  store.recordMetrics([sample(remaining, timestamp)], timestamp);
}

test('formatDailyReport formats properly with normal, low, and zero balance', () => {
  const normalText = formatDailyReport({
    balance: 24173,
    consumedYesterday: 2487,
    yesterdayDateStr: '2026-11-12',
    checkedAt: '2026-11-13T00:01:00.000Z',
    timezone: 'Asia/Ho_Chi_Minh',
    warnThreshold: 1000,
  });
  assert.match(normalText, /📊 Báo cáo Nansen Credit \(00:00 UTC\)/);
  assert.match(normalText, /• Còn lại: 24,173 credits/);
  assert.match(normalText, /• Tiêu thụ hôm qua \(12\/11\/2026 UTC\): 2,487 credits/);
  assert.doesNotMatch(normalText, /Cảnh báo/);

  const lowText = formatDailyReport({
    balance: 850,
    consumedYesterday: 1200,
    yesterdayDateStr: '2026-11-12',
    checkedAt: '2026-11-13T00:01:00.000Z',
    timezone: 'Asia/Ho_Chi_Minh',
    warnThreshold: 1000,
  });
  assert.match(lowText, /• Còn lại: 850 credits/);
  assert.match(lowText, /⚠️ Cảnh báo: Credits còn lại dưới ngưỡng cảnh báo \(1,000 credits\)/);

  const zeroText = formatDailyReport({
    balance: 0,
    consumedYesterday: 1200,
    yesterdayDateStr: '2026-11-12',
    checkedAt: '2026-11-13T00:01:00.000Z',
    timezone: 'Asia/Ho_Chi_Minh',
    warnThreshold: 1000,
  });
  assert.match(zeroText, /• Còn lại: 0 credits/);
  assert.match(zeroText, /⚠️ Cảnh báo: Tài khoản Nansen đã hết credits!/);
});

test('triggers at 00:00 UTC, calculates yesterday usage, and sends only once per day', async () => {
  await withStore(async (store, dbPath) => {
    // 2026-11-12 00:00:00 UTC: balance 26660
    // 2026-11-12 23:59:00 UTC: balance 24173 (usage = 2487)
    // 2026-11-13 00:05:00 UTC: now, balance 24173
    const t0 = Date.parse('2026-11-12T00:00:00.000Z');
    const t1 = Date.parse('2026-11-12T23:59:00.000Z');
    const tNow = Date.parse('2026-11-13T00:05:00.000Z');

    insertSample(store, 26660, t0);
    insertSample(store, 24173, t1);
    insertSample(store, 24173, tNow);

    const sent: string[] = [];
    const bot = {
      sendResourceAlert: async (text: string) => {
        sent.push(text);
      },
    };

    let currentTime = tNow;
    const report = new NansenDailyReport(store, baseConfig(), bot, () => currentTime);

    // First tick at 00:05 UTC -> should send report
    await report.tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /24,173 credits/);
    assert.match(sent[0]!, /2,487 credits/);

    // Second tick at 00:10 UTC -> should not send again (already sent today)
    currentTime = Date.parse('2026-11-13T00:10:00.000Z');
    await report.tick();
    assert.equal(sent.length, 1);

    // State persists across store reload
    store.close();
    const reopenedStore = new MonitorStore(dbPath, 14);
    try {
      const reopenedReport = new NansenDailyReport(reopenedStore, baseConfig(), bot, () => currentTime);
      await reopenedReport.tick();
      assert.equal(sent.length, 1);
    } finally {
      reopenedStore.close();
    }
  });
});

test('does not send if current hour is not targetUtcHour', async () => {
  await withStore(async (store) => {
    // 2026-11-13 01:05:00 UTC (hour 1)
    const tNow = Date.parse('2026-11-13T01:05:00.000Z');
    insertSample(store, 24173, tNow);

    const sent: string[] = [];
    const bot = {
      sendResourceAlert: async (text: string) => {
        sent.push(text);
      },
    };

    const report = new NansenDailyReport(store, baseConfig({ nansenDailyReportUtcHour: 0 }), bot, () => tNow);
    await report.tick();
    assert.equal(sent.length, 0);
  });
});

test('retries on Telegram failure after retry delay', async () => {
  await withStore(async (store) => {
    const tNow = Date.parse('2026-11-13T00:05:00.000Z');
    insertSample(store, 24173, tNow);

    let attempts = 0;
    const sent: string[] = [];
    const bot = {
      sendResourceAlert: async (text: string) => {
        attempts++;
        if (attempts === 1) {
          const err = new Error('Telegram rate limit') as Error & { retryDelayMs?: number };
          err.retryDelayMs = 5000;
          throw err;
        }
        sent.push(text);
      },
    };

    let currentTime = tNow;
    const report = new NansenDailyReport(store, baseConfig(), bot, () => currentTime);

    // Attempt 1: fails
    await report.tick();
    assert.equal(attempts, 1);
    assert.equal(sent.length, 0);

    // Attempt 2: within retryDelayMs (3 seconds later) -> should skip
    currentTime = tNow + 3000;
    await report.tick();
    assert.equal(attempts, 1);
    assert.equal(sent.length, 0);

    // Attempt 3: after retryDelayMs (6 seconds later) -> succeeds
    currentTime = tNow + 6000;
    await report.tick();
    assert.equal(attempts, 2);
    assert.equal(sent.length, 1);
  });
});
