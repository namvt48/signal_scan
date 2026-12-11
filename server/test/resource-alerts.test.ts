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

function sample(remaining: number | null, checkedAt = epoch, overrides: Partial<MetricSample> = {}): MetricSample {
  return {
    provider: 'Nansen', key: 'account-balance', label: 'Nansen account', unit: 'credits',
    used: null, remaining, limit: null, threshold: null, status: 'ok', source: 'gateway',
    updatedAt: new Date(checkedAt).toISOString(), ...overrides,
  };
}

async function withStore(run: (store: MonitorStore, setCredits: (rows: MetricSample[], recordedAt?: number) => void) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'resource-alerts-'));
  const path = join(dir, 'monitor.sqlite3');
  const store = new MonitorStore(path);
  const setCredits = (rows: MetricSample[], recordedAt = epoch) => store.recordMetrics(rows, recordedAt);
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

function assertTopUp(message: string, added: number, total: number): void {
  assert.match(message, /Nansen.*nạp thêm/i);
  assert.ok(message.includes(`+${added} credits`), message);
  assert.ok(message.includes(`Số dư mới: ${total} credits`), message);
}

test('low and exhausted alerts rearm only above threshold; partial and full refills also report the amount added', async () => {
  await withStore(async (store, setCredits) => {
    let now = epoch;
    const { alerts, messages } = runner(store, async () => {}, {}, () => now);
    const observe = async (amount: number) => {
      now++;
      setCredits([sample(amount, now)], now);
      await alerts.tick();
    };
    for (const amount of [1001, 1000, 1, 0, 0]) await observe(amount);
    assert.equal(messages.length, 2);
    assert.match(messages[0], /Credits sắp hết/);
    assert.match(messages[0], /1000 credits/);
    assert.match(messages[1], /Đã hết credits/);
    await observe(1000);
    assert.equal(messages.length, 3, 'partial refill does not rearm the low warning');
    assertTopUp(messages[2], 1000, 1000);
    await observe(1001);
    assertTopUp(messages[3], 1, 1001);
    await observe(999);
    assert.equal(messages.length, 5);
    assert.match(messages[4], /Credits sắp hết/);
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

test('top-ups survive delivery backoff, intervening spending, further refills and a runner restart', async () => {
  await withStore(async (store, setCredits) => {
    let now = epoch;
    const attempts: string[] = [];
    const bot = { sendResourceAlert: async (text: string) => {
      attempts.push(text);
      if (attempts.length === 1) throw Object.assign(new Error('rate limited'), { retryDelayMs: 5000 });
    } };
    const restart = () => new ResourceAlerts(store, makeConfig(), bot, () => now);
    let alerts = restart();
    const observe = async (amount: number) => {
      now++;
      setCredits([sample(amount, now)], now);
      await alerts.tick();
    };

    await observe(2000);
    assert.deepEqual(attempts, [], 'first healthy observation only seeds the baseline');
    await observe(2600);
    const retryAt = now + 5000;
    assertTopUp(attempts[0], 600, 2600);
    await observe(2100);
    await observe(2300);
    alerts = restart();
    now = retryAt - 1;
    setCredits([sample(null, now, { status: 'unknown' })], now);
    await alerts.tick();
    assert.equal(attempts.length, 1);

    now = retryAt;
    await alerts.tick();
    assert.equal(attempts.length, 3);
    assert.equal(attempts[1], attempts[0], 'retry describes the original observation');
    assertTopUp(attempts[2], 200, 2300);
    await observe(2300);
    await alerts.tick();
    assert.equal(attempts.length, 3, 'fresh identical balances and replayed polls do not repeat a delivery');
    await observe(2100);
    await observe(2300);
    assert.equal(attempts.length, 4, 'a later refill to the same total is a distinct event');
    assertTopUp(attempts[3], 200, 2300);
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

test('stale, invalid, future, older and conflicting polls change neither the baseline nor the acknowledged severity', async () => {
  await withStore(async (store, setCredits) => {
    let now = epoch;
    setCredits([sample(10, now)], now);
    const { alerts, messages } = runner(store, async () => {}, {}, () => now);
    await alerts.tick();
    now += 10;
    setCredits([sample(10, now)], now);
    await alerts.tick();
    for (const row of [sample(0, now - 1), sample(0, now)]) {
      setCredits([row], now);
      await alerts.tick();
    }
    const maxAgeMs = makeConfig().sampleIntervalMs * 3;
    now += maxAgeMs + 10;
    for (const row of [
      sample(null, now), sample(Number.NaN, now), sample(-1, now), sample(10.5, now),
      sample(2000, now, { status: 'unknown' }), sample(2000, now, { status: 'stale' }),
      sample(2000, now, { updatedAt: 'not-a-date' }), sample(2000, now + 1),
      sample(0, now - maxAgeMs - 1),
    ]) {
      setCredits([row], now);
      await alerts.tick();
    }
    assert.equal(messages.length, 1);
    assert.equal(store.notificationState('resource-alert:resource-chat:Nansen:account-balance')?.state, 'low');
    setCredits([sample(160, now)], now);
    await alerts.tick();
    assert.equal(messages.length, 2);
    assertTopUp(messages[1], 150, 160);
  });
});

test('internal shared daily budget is never alerted and missing Telegram configuration disables delivery', async () => {
  await withStore(async (store, setCredits) => {
    let now = epoch;
    const enabled = runner(store, async () => {}, {}, () => now);
    setCredits([sample(0, epoch, { key: 'shared-daily' })]);
    await enabled.alerts.tick();
    now++;
    setCredits([sample(5000, now, { key: 'shared-daily' })], now);
    await enabled.alerts.tick();
    assert.deepEqual(enabled.messages, []);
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
test('the latest balance and acknowledged severity survive closing and reopening the SQLite store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'resource-alerts-restart-'));
  const path = join(dir, 'monitor.sqlite3');
  let store = new MonitorStore(path);
  try {
    let now = epoch;
    store.recordMetrics([sample(1000, now)], now);
    const first = new ResourceAlerts(store, makeConfig(), { sendResourceAlert: async () => {} }, () => now);
    await first.tick();
    now++;
    store.recordMetrics([sample(500, now)], now);
    await first.tick();
    store.close();

    store = new MonitorStore(path);
    now++;
    store.recordMetrics([sample(750, now)], now);
    const { alerts: restarted, messages } = runner(store, async () => {}, {}, () => now);
    await restarted.tick();
    await restarted.tick();
    assert.equal(messages.length, 1);
    assertTopUp(messages[0], 250, 750);
    assert.equal(store.notificationState('resource-alert:resource-chat:Nansen:account-balance')?.state, 'low');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
