import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setImmediate as yieldImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createGatewayApp } from '../src/gateway/app.js';
import { NansenAccountPoller } from '../src/gateway/nansen-account.js';
import { readMonitorConfig } from '../src/monitor/config.js';
import { MonitorCollector } from '../src/monitor/collector.js';
import { ResourceAlerts } from '../src/monitor/resource-alerts.js';
import { MonitorStore } from '../src/monitor/store.js';
import { TelegramBot, TelegramSendError } from '../src/monitor/telegram.js';
import type { MetricSample } from '../src/monitor/types.js';

const now = Date.UTC(2026, 9, 30, 10);

test('collector keeps actual Nansen balance separate from daily budget and invalidates failed reads', async () => {
  const config = readMonitorConfig({ MONITOR_API_TOKEN: 'test-monitor', MONITOR_GATEWAY_URL: 'http://gateway-test' });
  const store = new MonitorStore(':memory:');
  let account: unknown = { remaining: 1000, checkedAt: new Date(now).toISOString(), error: null };
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    const body = url.endsWith('/monitor/metrics')
      ? { credits: { budget: 100, used: { a: 100, b: 0 } }, nansenAccount: account, gmgnKeys: [] }
      : url.endsWith('/api/monitor/metrics') ? { rpcUsage: [] } : { ok: true };
    return Response.json(body);
  };
  const collector = new MonitorCollector(store, config, fetcher, () => now);
  try {
    await collector.collect();
    const credits = store.snapshot(now).credits;
    assert.equal(credits.find((row) => row.key === 'shared-daily')?.remaining, 0);
    const balance = credits.find((row) => row.key === 'account-balance');
    assert.equal(balance?.remaining, 1000);
    assert.equal(balance?.used, null);
    assert.equal(balance?.status, 'low');
    assert.equal(balance?.updatedAt, new Date(now).toISOString());

    for (const invalid of [
      { remaining: 0, checkedAt: new Date(now).toISOString(), error: 'http_503' },
      { remaining: 0, checkedAt: 'invalid-date', error: null },
      { remaining: null, checkedAt: null, error: 'invalid_response' },
      { remaining: '0', checkedAt: new Date(now).toISOString(), error: null },
      { remaining: 0, checkedAt: new Date(now - 600_000).toISOString(), error: null },
      undefined,
    ]) {
      account = invalid;
      await collector.collect();
      const unavailable = store.snapshot(now).credits.find((row) => row.key === 'account-balance');
      assert.equal(unavailable?.remaining, null);
      assert.equal(unavailable?.status, 'unknown');
    }
    account = { remaining: 0, checkedAt: new Date(now).toISOString(), error: null };
    await collector.collect();
    assert.equal(store.snapshot(now).credits.find((row) => row.key === 'account-balance')?.status, 'exhausted');
  } finally {
    store.close();
  }
});

test('resource notifications route to dedicated channel without trading topic and accept resource-only configuration', async () => {
  const payloads: unknown[] = [];
  const bot = new TelegramBot('test-bot', '', async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body)) as unknown);
    return Response.json({ ok: true, result: { message_id: 1 } });
  }, undefined, { alerts: 99 }, 'periodic-channel', 'resource-channel');
  await bot.sendResourceAlert('Nansen còn 1.000 credits');
  assert.deepEqual(payloads, [{
    chat_id: 'resource-channel', text: 'Nansen còn 1.000 credits', disable_web_page_preview: true,
  }]);
  await assert.rejects(new TelegramBot('test-bot', 'trading-channel').sendResourceAlert('Nansen'), TelegramSendError);
});

test('resource channel configuration requires a bot and does not fall back to trading channel', () => {
  const base = { MONITOR_API_TOKEN: 'test-monitor' };
  assert.equal(readMonitorConfig({ ...base, TELEGRAM_CHAT_ID: 'trading' }).telegramResourceChatId, '');
  assert.equal(readMonitorConfig({ ...base, TELEGRAM_RESOURCE_CHAT_ID: ' resources ', TELEGRAM_BOT_TOKEN: 'bot' }).telegramResourceChatId, 'resources');
  assert.throws(() => readMonitorConfig({ ...base, TELEGRAM_RESOURCE_CHAT_ID: 'resources' }), /TELEGRAM_BOT_TOKEN/);
});
test('local HTTP alert flow accepts a real Nansen poller timestamp advanced during upstream fetch', async () => {
  let remaining = 1000;
  let clock = Date.now();
  const accountPoller = new NansenAccountPoller(
    'smoke-nansen-key',
    async () => {
      await yieldImmediate();
      clock += 1_000;
      return Response.json({ credits_remaining: remaining });
    },
    () => clock,
    0,
  );
  const gateway = createServer(createGatewayApp({
    monitorToken: 'smoke-monitor-token',
    nansenAccount: accountPoller,
  }));
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const address = gateway.address();
  if (address === null || typeof address === 'string') throw new Error('gateway test server has no TCP address');
  const gatewayUrl = `http://127.0.0.1:${address.port}`;
  const config = readMonitorConfig({
    MONITOR_API_TOKEN: 'smoke-monitor-token',
    MONITOR_GATEWAY_URL: gatewayUrl,
    TELEGRAM_BOT_TOKEN: 'smoke-bot-token',
    TELEGRAM_RESOURCE_CHAT_ID: 'resource-channel',
    MONITOR_SAMPLE_INTERVAL_MS: '5000',
  });
  const store = new MonitorStore(':memory:');
  const telegramPayloads: unknown[] = [];
  const bot = new TelegramBot(
    config.telegramBotToken,
    '',
    async (_url, init) => {
      telegramPayloads.push(JSON.parse(String(init?.body)) as unknown);
      return Response.json({ ok: true, result: { message_id: telegramPayloads.length } });
    },
    undefined,
    {},
    '',
    config.telegramResourceChatId,
  );
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith(`${gatewayUrl}/`)) return fetch(url, init);
    const body = url.endsWith('/api/monitor/metrics') ? { rpcUsage: [] } : { ok: true };
    return Response.json(body);
  };
  const collector = new MonitorCollector(store, config, fetcher, () => clock);
  const alerts = new ResourceAlerts(store, config, bot, () => clock);
  try {
    await collector.collect();
    await alerts.tick();
    remaining = 0;
    await collector.collect();
    await alerts.tick();
    await alerts.tick();
    remaining = 750;
    await collector.collect();
    await alerts.tick();
    await collector.collect();
    await alerts.tick();
    assert.equal(telegramPayloads.length, 3);
    assert.deepEqual(telegramPayloads.map((payload) =>
      typeof payload === 'object' && payload !== null && 'chat_id' in payload ? payload.chat_id : null,
    ), ['resource-channel', 'resource-channel', 'resource-channel']);
    assert.match(JSON.stringify(telegramPayloads[0]), /1000 credits/);
    assert.match(JSON.stringify(telegramPayloads[1]), /Đã hết credits/);
    assert.match(JSON.stringify(telegramPayloads[2]), /Nansen.*nạp thêm: \+750 credits/);
    assert.match(JSON.stringify(telegramPayloads[2]), /Số dư mới: 750 credits/);
    assert.equal(store.snapshot(clock).credits.find((row) => row.key === 'account-balance')?.remaining, 750);
  } finally {
    store.close();
    const closed = once(gateway, 'close');
    gateway.close();
    gateway.closeAllConnections();
    await closed;
  }
});
