import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readMonitorConfig } from '../src/monitor/config.js';
import { ResourceAlerts } from '../src/monitor/resource-alerts.js';
import { MonitorStore } from '../src/monitor/store.js';
import type { MetricSample } from '../src/monitor/types.js';

const epoch = Date.parse('2026-10-30T00:00:00.000Z');

function makeConfig(overrides: Record<string, string> = {}) {
  return {
    ...readMonitorConfig({ MONITOR_API_TOKEN: 'monitor-token', TELEGRAM_BOT_TOKEN: 'bot-token', ...overrides }),
    telegramResourceChatId: overrides.TELEGRAM_RESOURCE_CHAT_ID ?? 'resource-chat',
  };
}

function sample(remaining: number | null, overrides: Partial<MetricSample> = {}): MetricSample {
  return {
    provider: 'Nansen', key: 'account-balance', label: 'Nansen account', unit: 'credits',
    used: null, remaining, limit: null, threshold: null, status: 'ok', source: 'gateway',
    updatedAt: new Date(epoch).toISOString(), ...overrides,
  };
}

async function withStore(run: (store: MonitorStore, setCredits: (rows: MetricSample[]) => void) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'resource-alerts-'));
  const path = join(dir, 'monitor.sqlite3');
  const store = new MonitorStore(path);
  const setCredits = (rows: MetricSample[]) => store.recordMetrics(rows, epoch);
  try {
    await run(store, setCredits);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function runner(store: MonitorStore, send: (message: string) => Promise<void>, overrides: Record<string, string> = {}, now = () => epoch) {
  const messages: string[] = [];
  const bot = { sendResourceAlert: async (message: string) => { messages.push(message); await send(message); } };
  return { alerts: new ResourceAlerts(store, makeConfig(overrides), bot, now), messages };
}

test('resource alerts follow low/exhausted transitions, persist across restart, and rearm only above threshold', async () => {
  await withStore(async (store, setCredits) => {
    const messages: string[] = [];
    const makeRunner = () => new ResourceAlerts(store, makeConfig(), { sendResourceAlert: async (text) => { messages.push(text); } }, () => epoch);
    for (const amount of [1001, 1000, 1, 0, 0]) {
      setCredits([sample(amount)]);
      await makeRunner().tick();
    }
    assert.equal(messages.length, 2);
    assert.match(messages[0], /Credits sắp hết/);
    assert.match(messages[0], /1000 credits/);
    assert.match(messages[1], /Đã hết credits/);
    setCredits([sample(1000)]);
    await makeRunner().tick();
    assert.equal(messages.length, 2, 'partial refill does not rearm');
    setCredits([sample(1001)]);
    await makeRunner().tick();
    setCredits([sample(999)]);
    await makeRunner().tick();
    assert.equal(messages.length, 3);
    assert.equal(store.notificationState('resource-alert:resource-chat:Nansen:account-balance')?.state, 'low');
  });
});

test('first observation at zero sends exhausted only', async () => {
  await withStore(async (store, setCredits) => {
    setCredits([sample(0)]);
    const { alerts, messages } = runner(store, async () => {});
    await alerts.tick();
    assert.equal(messages.length, 1);
    assert.match(messages[0], /Đã hết credits/);
    assert.doesNotMatch(messages[0], /Ngưỡng cảnh báo/);
  });
});


test('failed sends retain the last acknowledged severity and retry after Telegram delay', async () => {
  await withStore(async (store, setCredits) => {
    let now = epoch;
    setCredits([sample(900)]);
    let attempts = 0;
    const bot = { sendResourceAlert: async () => {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error('temporary failure'), { retryDelayMs: 5000 });
    } };
    const alerts = new ResourceAlerts(store, makeConfig(), bot, () => now);
    await alerts.tick();
    assert.equal(store.notificationState('resource-alert:resource-chat:Nansen:account-balance')?.state, 'healthy');
    assert.match(store.notificationState('resource-alert:resource-chat:Nansen:account-balance')?.error ?? '', /temporary failure/);
    await alerts.tick();
    assert.equal(attempts, 1);
    now += 5000;
    await alerts.tick();
    assert.equal(attempts, 2);
    assert.equal(store.notificationState('resource-alert:resource-chat:Nansen:account-balance')?.state, 'low');
  });
});

test('invalid, stale, future and unknown samples are ignored without resetting notification state', async () => {
  await withStore(async (store, setCredits) => {
    setCredits([sample(10)]);
    const { alerts, messages } = runner(store, async () => {});
    await alerts.tick();
    for (const row of [
      sample(null), sample(Number.NaN), sample(-1), sample(2000, { status: 'unknown' }),
      sample(2000, { status: 'stale' }), sample(2000, { updatedAt: 'not-a-date' }),
      sample(2000, { updatedAt: new Date(epoch + 1).toISOString() }),
    ]) {
      setCredits([row]);
      await alerts.tick();
    }
    assert.equal(messages.length, 1);
    assert.equal(store.notificationState('resource-alert:resource-chat:Nansen:account-balance')?.state, 'low');
  });
});

test('internal shared daily budget is never alerted and missing Telegram configuration disables delivery', async () => {
  await withStore(async (store, setCredits) => {
    setCredits([sample(0, { key: 'shared-daily' })]);
    let sends = 0;
    const disabled = runner(store, async () => { sends++; }, { TELEGRAM_BOT_TOKEN: '', TELEGRAM_RESOURCE_CHAT_ID: '' });
    await disabled.alerts.tick();
    setCredits([sample(0)]);
    const missingChat = runner(store, async () => { sends++; }, { TELEGRAM_RESOURCE_CHAT_ID: '' });
    await missingChat.alerts.tick();
    assert.equal(sends, 0);
  });
});

test('overlapping ticks do not overlap sends', async () => {
  await withStore(async (store, setCredits) => {
    setCredits([sample(0)]);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let sends = 0;
    const { alerts } = runner(store, async () => { sends++; entered(); await blocked; });
    const first = alerts.tick();
    await started;
    await alerts.tick();
    assert.equal(sends, 1);
    release();
    await first;
  });
});
test('acknowledged severity survives closing and reopening the SQLite store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'resource-alerts-restart-'));
  const path = join(dir, 'monitor.sqlite3');
  let store = new MonitorStore(path);
  try {
    store.recordMetrics([sample(1000)], epoch);
    const first = new ResourceAlerts(store, makeConfig(), { sendResourceAlert: async () => {} }, () => epoch);
    await first.tick();
    store.close();

    store = new MonitorStore(path);
    store.recordMetrics([sample(500)], epoch + 1);
    let sends = 0;
    const restarted = new ResourceAlerts(
      store,
      makeConfig(),
      { sendResourceAlert: async () => { sends++; } },
      () => epoch + 1,
    );
    await restarted.tick();
    assert.equal(sends, 0);
    assert.equal(store.notificationState('resource-alert:resource-chat:Nansen:account-balance')?.state, 'low');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
