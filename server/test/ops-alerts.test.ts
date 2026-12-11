import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MonitorCollector } from '../src/monitor/collector.js';
import { readMonitorConfig } from '../src/monitor/config.js';
import { OpsAlerts } from '../src/monitor/ops-alerts.js';
import { MonitorStore } from '../src/monitor/store.js';
import type { FomoProdHealthStatus, ServiceSample, SolanaRpcEndpointStatus } from '../src/monitor/types.js';
import type { RpcKeyInventory } from '../src/monitor/rpc-key-inventory.js';
import type { RpcKeyEntry } from '../src/shared/rpc-key.js';

function withTempStore(fn: (store: MonitorStore) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'ops-alerts-'));
  const store = new MonitorStore(join(dir, 'monitor.sqlite3'));
  return Promise.resolve(fn(store)).finally(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
}

function testConfig() {
  return readMonitorConfig({
    MONITOR_API_TOKEN: 'test-token',
    TELEGRAM_BOT_TOKEN: 'bot-token',
    TELEGRAM_OPS_CHAT_ID: '-100999888',
  });
}

function endpoint(overrides: Partial<SolanaRpcEndpointStatus> & { endpointId: string; endpointIndex: number }): SolanaRpcEndpointStatus {
  return {
    requests: 10,
    successes: 10,
    failures: 0,
    creditExhausted: 0,
    retiredUntil: null,
    retiredReason: null,
    updatedAt: null,
    ...overrides,
  };
}

function rpcKey(keyId: string, endpointIndex = 1, vendor: RpcKeyEntry['vendor'] = 'Helius', chain: RpcKeyEntry['chain'] = 'sol'): RpcKeyEntry {
  return { keyId, endpointId: keyId, endpointIndex, vendor, chain };
}

function service(id: string, status: ServiceSample['status'], detail = 'OK'): ServiceSample {
  return {
    id,
    name: id === 'fomo-prod' ? 'FOMO prod bridge' : 'FOMO watcher',
    scope: 'FOMO',
    status,
    checkedAt: new Date(1_700_000_000_000).toISOString(),
    latencyMs: 5,
    detail,
  };
}

test('key additions, exhaustion and dead-key alerts remain independent of short FOMO outages and failovers', async () => {
  await withTempStore(async (store) => {
    let now = 1_700_000_000_000;
    const sent: string[] = [];
    const alerts = new OpsAlerts(
      store,
      testConfig(),
      { sendOpsAlert: async (text) => { sent.push(text); } },
      () => now,
    );

    const key1 = 'a'.repeat(64);
    const key2 = 'b'.repeat(64);

    // Tick 1: initial baseline (seeded silently)
    store.recordServices([service('fomo-prod', 'healthy'), service('fomo-watch', 'healthy')], now);
    store.setOpsTelemetry([endpoint({ endpointId: key1, endpointIndex: 1 })], {
      ok: true,
      failoverCount: 0,
      lastFailoverAt: null,
      lastFailoverReason: null,
      backupConfigured: true,
      checkedAt: Math.floor(now / 1000),
    }, now, [{ source: 'api-a', keys: [rpcKey(key1)] }]);
    await alerts.tick();
    assert.equal(sent.length, 0);

    // Tick 2: add key2, key1 credit exhausted, fomo-prod dies, backup failover
    now += 60_000;
    store.recordServices([service('fomo-prod', 'down', 'Probe failed: Error'), service('fomo-watch', 'healthy')], now);
    store.setOpsTelemetry([
      endpoint({
        endpointId: key1,
        endpointIndex: 1,
        creditExhausted: 1,
        retiredUntil: now + 300_000,
        retiredReason: 'credit_exhausted',
      }),
      endpoint({ endpointId: key2, endpointIndex: 2 }),
    ], {
      ok: true,
      failoverCount: 1,
      lastFailoverAt: Math.floor(now / 1000),
      lastFailoverReason: 'http_401',
      backupConfigured: false,
      checkedAt: Math.floor(now / 1000),
    }, now, [{ source: 'api-a', keys: [rpcKey(key1), rpcKey(key2, 2)] }]);
    await alerts.tick();
    assert.equal(sent.length, 2);
    assert.ok(sent.some((m) => m.includes('Đã thêm key RPC') && m.includes('Helius · Solana RPC #2')));
    assert.ok(sent.some((m) => m.includes('Helius key hết credit') && m.includes('Solana RPC #1')));
    assert.ok(sent.every(message => !message.includes('FOMO')));

    // Tick 3: key2 dies (consecutive failures), fomo-prod recovers
    sent.length = 0;
    now += 60_000;
    store.recordServices([service('fomo-prod', 'healthy'), service('fomo-watch', 'healthy')], now);
    store.setOpsTelemetry([
      endpoint({
        endpointId: key1,
        endpointIndex: 1,
        creditExhausted: 1,
        retiredUntil: now + 240_000,
        retiredReason: 'credit_exhausted',
      }),
      endpoint({
        endpointId: key2,
        endpointIndex: 2,
        failures: 3,
        retiredUntil: now + 30_000,
        retiredReason: 'consecutive_failures_3',
      }),
    ], {
      ok: true,
      failoverCount: 1,
      lastFailoverAt: Math.floor((now - 60_000) / 1000),
      lastFailoverReason: 'http_401',
      backupConfigured: false,
      checkedAt: Math.floor(now / 1000),
    } satisfies FomoProdHealthStatus, now, [{ source: 'api-a', keys: [rpcKey(key1), rpcKey(key2, 2)] }]);
    await alerts.tick();
    assert.equal(sent.length, 1);
    assert.ok(sent.some((m) => m.includes('Helius key chết') && m.includes('consecutive_failures_3')));
    assert.ok(sent.every(message => !message.includes('FOMO')));
  });
});

test('RPC key additions span providers, not slots, clients, chains or transient scrape failures', async () => {
  await withTempStore(async store => {
    const helius = rpcKey('1'.repeat(64));
    const alchemy = rpcKey('2'.repeat(64), 2, 'Alchemy', 'base');
    const alchemySol = { ...alchemy, endpointId: '3'.repeat(64), chain: 'sol' as const, endpointIndex: 3 };
    const custom = rpcKey('4'.repeat(64), 1, 'RPC', 'eth');
    const send: string[] = [];
    const poll = async (api: RpcKeyEntry[] | null, gateway: RpcKeyEntry[] | null) => {
      const now = 1_700_000_000_000;
      store.setOpsTelemetry([], null, now, [{ source: 'api-a', keys: api }, { source: 'gateway', keys: gateway }]);
      await new OpsAlerts(store, testConfig(), { sendOpsAlert: async text => { send.push(text); } }, () => now).tick();
    };
    await poll([helius], null);
    await poll([helius], []); // First valid gateway inventory can be empty.
    assert.deepEqual(send, []);
    await poll([helius, alchemy], [alchemySol, custom]);
    assert.equal(send.length, 1);
    assert.match(send[0]!, /Alchemy · Base RPC #2 \(22222222\)/);
    assert.match(send[0]!, /RPC · Ethereum RPC #1 \(44444444\)/);
    assert.match(send[0]!, /Tổng số key trong cấu hình đã ghi nhận: 3/);
    assert.equal(send[0]!.match(/22222222/g)?.length, 1);
    assert.doesNotMatch(send[0]!, /Helius|[0-9a-f]{64}/);
    await poll(null, [custom, alchemySol]);
    await poll([{ ...alchemy, endpointIndex: 1 }, { ...helius, endpointIndex: 2 }], null);
    await poll([helius], [custom, alchemySol]); // Still configured on another chain.
    await poll([helius, alchemy], [custom]);
    assert.equal(send.length, 1);
    await poll([helius], [custom]);
    await poll([helius, alchemy], [custom]); // Confirmed removal from both sources, then re-added.
    assert.equal(send.length, 2);
    assert.match(send[1]!, /Alchemy · Base RPC #2/);
    assert.doesNotMatch(send[1]!, /Ethereum|Helius/);
  });
});

test('a failed key-add delivery retries without repeating accepted Telegram batches', async () => {
  await withTempStore(async store => {
    const now = 1_700_000_000_000;
    const sent: string[] = [];
    let attempts = 0;
    const bot = { sendOpsAlert: async (text: string) => {
      if (++attempts === 2) throw new Error('temporary');
      sent.push(text);
    } };
    const run = () => new OpsAlerts(store, testConfig(), bot, () => now).tick();
    store.setOpsTelemetry([], null, now, [{ source: 'api-a', keys: [] }]);
    await run();
    const keys = Array.from({ length: 160 }, (_, i) => rpcKey(i.toString(16).padStart(8, '0').repeat(8), i + 1, 'Alchemy'));
    store.setOpsTelemetry([], null, now, [{ source: 'api-a', keys }]);
    await run();
    // A send failure followed by removal and a monitor restart must not lose observed additions.
    store.setOpsTelemetry([], null, now, [{ source: 'api-a', keys: [] }]);
    await run();
    await run();
    assert.ok(sent.every(text => text.length <= 4096));
    const delivered = sent.flatMap(text => [...text.matchAll(/\(([a-f0-9]{8})\)/g)].map(match => match[1]));
    assert.deepEqual(delivered.sort(), keys.map(key => key.keyId.slice(0, 8)).sort());
  });
});

test('Helius credit alerts survive cooldown expiry and restarts, and only billing rearms the exhausted key', async () => {
  await withTempStore(async (store) => {
    const sixHours = 6 * 60 * 60 * 1000;
    let now = 1_700_000_000_000;
    const first = endpoint({ endpointId: 'a'.repeat(64), endpointIndex: 1 });
    const other = endpoint({ endpointId: 'b'.repeat(64), endpointIndex: 2 });
    const exhausted = (ep: SolanaRpcEndpointStatus, count: number): SolanaRpcEndpointStatus => ({
      ...ep, creditExhausted: count, lastCreditExhaustedAt: now, retiredReason: 'credit_exhausted', retiredUntil: now + sixHours,
    });
    const sent: string[] = [];
    const keys = [rpcKey(first.endpointId), rpcKey(other.endpointId, 2)];
    let billing: NonNullable<RpcKeyInventory['billing']> = [];
    const poll = async (...rows: SolanaRpcEndpointStatus[]) => {
      store.setOpsTelemetry(rows, null, now, [{ source: 'api-a', keys, billing }]);
      await new OpsAlerts(store, testConfig(), { sendOpsAlert: async text => { sent.push(text); } }, () => now).tick();
    };

    await poll(exhausted(first, 1), other);
    assert.equal(sent.length, 1);
    const clock = new Intl.DateTimeFormat('vi-VN', { timeZone: testConfig().timezone, timeStyle: 'medium' });
    const [heading, alerted, retry] = sent[0]!.split('\n');
    assert.match(heading!, /Solana RPC #1 /);
    assert.ok(alerted?.startsWith('Thời điểm cảnh báo: ') && alerted.includes(clock.format(now)));
    assert.ok(retry?.startsWith('Có thể thử lại từ: ') && retry.includes(clock.format(now + sixHours)));
    assert.doesNotMatch(sent[0]!, /Số lần/);
    now += sixHours;
    await poll(first, other); // Counter reset and retirement cleared; no successful RPC.
    now += 1;
    await poll(exhausted(first, 2), exhausted(other, 1));
    await poll(exhausted(first, 3), exhausted(other, 2));
    assert.equal(sent.length, 2);
    assert.match(sent[1]!, /Solana RPC #2 /);

    now += sixHours;
    await poll({ ...first, lastSuccessfulAt: now, creditExhausted: 3 }, other);
    assert.equal(sent.length, 2);
    billing = [{ projectId: 'project-a', keyId: first.endpointId, fetchedAtMs: now, remaining: 10 }];
    await poll({ ...first, lastSuccessfulAt: now }, other);
    assert.equal(sent.length, 3);
    assert.match(sent[2]!, /đã khôi phục credit \(aaaaaaaa\)/);
    now += 1;
    await poll(exhausted(first, 1), exhausted(other, 3)); // Reopened monitor, upstream counters restarted.
    assert.equal(sent.length, 4);
    assert.match(sent[3]!, /key hết credit: Solana RPC #1 /);
  });
});

test('a known non-Helius key retains RPC-based recovery and the latest exhaustion watermark', async () => {
  await withTempStore(async (store) => {
    const base = 1_700_000_000_000;
    let now = base;
    const sent: string[] = [];
    const alerts = new OpsAlerts(store, testConfig(), { sendOpsAlert: async text => { sent.push(text); } }, () => now);
    const poll = async (lastSuccessfulAt: number, lastCreditExhaustedAt: number) => {
      const key = rpcKey('a'.repeat(64), 1, 'Alchemy');
      store.setOpsTelemetry([endpoint({ ...key, lastSuccessfulAt, lastCreditExhaustedAt })], null, now, [{ source: 'api-a', keys: [key] }]);
      await alerts.tick();
    };
    await poll(base + 10, base + 20); // The producer clock is ahead of the monitor.
    now++;
    await poll(base + 10, base + 21);
    assert.equal(sent.length, 1);
    now = base + 100;
    await poll(base + 30, base + 40);
    await poll(base + 50, base + 60);
    await poll(base + 55, base + 20); // Partial scrape: latest failure is missing.
    await poll(base + 60, base + 60); // Tied provider clock is not recovery.
    assert.equal(sent.length, 1);
    await poll(base + 70, base + 60);
    await poll(base + 70, base + 60);
    await poll(base + 70, base + 80);
    assert.equal(sent.length, 3);
    assert.match(sent[1]!, /đã khôi phục credit \(aaaaaaaa\)/);
    assert.match(sent[2]!, /key hết credit/);
  });
});

test('credit incidents fold all alias events before delivery and rearm only the recovered credential', async () => {
  await withTempStore(async store => {
    const now = 1_700_000_000_000;
    const sharedId = '1'.repeat(64);
    const otherId = '2'.repeat(64);
    const first = endpoint({ endpointId: 'a'.repeat(64), endpointIndex: 1, keyId: sharedId });
    const alias = endpoint({ endpointId: 'b'.repeat(64), endpointIndex: 2 }); // Legacy status: join through inventory.
    const other = endpoint({ endpointId: 'c'.repeat(64), endpointIndex: 3, keyId: otherId });
    const keys = [{ ...rpcKey(sharedId, 2), endpointId: alias.endpointId }, { ...rpcKey(otherId, 3), endpointId: other.endpointId }];
    const sent: string[] = [];
    let billing: NonNullable<RpcKeyInventory['billing']> = [];
    const poll = async (...rows: SolanaRpcEndpointStatus[]) => {
      store.setOpsTelemetry(rows, null, now + 1000, [{ source: 'api-a', keys, billing }]);
      await new OpsAlerts(store, testConfig(), { sendOpsAlert: async text => { sent.push(text); } }, () => now + 1000).tick();
    };
    const exhausted = (ep: SolanaRpcEndpointStatus, offset: number) => ({ ...ep, lastCreditExhaustedAt: now + offset });
    const success = (ep: SolanaRpcEndpointStatus, offset: number) => ({ ...ep, lastSuccessfulAt: now + offset });

    await poll(first, success(alias, 20));
    assert.deepEqual(sent, []);
    await poll(exhausted(first, 30), exhausted(alias, 31), success(other, 500));
    await poll(exhausted(first, 35), success(other, 510)); // Other key's newer success cannot rearm this one.
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /Helius key hết credit: Solana RPC #2 \(11111111\)/);
    await poll(exhausted(first, 40), exhausted(other, 520));
    assert.equal(sent.length, 2);
    assert.match(sent[1]!, /Helius key hết credit: Solana RPC #3 \(22222222\)/);

    await poll(exhausted(first, 40), success(alias, 50), exhausted(other, 525));
    assert.equal(sent.length, 2);
    billing = [{ keyId: sharedId, projectId: 'project-a', remaining: 12, fetchedAtMs: now + 50 }];
    await poll(first, alias, exhausted(other, 525));
    await poll(exhausted(other, 530), exhausted(first, 60)); // Recover on #2; the next incident starts on #1.
    assert.equal(sent.length, 4);
    assert.match(sent[2]!, /Helius key đã khôi phục credit \(11111111\)/);
    assert.match(sent[3]!, /Helius key hết credit: Solana RPC #1 \(11111111\)/);

    billing = [{ keyId: sharedId, projectId: 'project-a', remaining: 11, fetchedAtMs: now + 70 }];
    await poll(success(first, 70), { ...alias, retiredUntil: now + 5000, retiredReason: 'http_401' });
    await poll(success(first, 80), { ...alias, retiredUntil: now + 5000, retiredReason: 'http_401' });
    assert.equal(sent.length, 6);
    assert.match(sent[4]!, /Helius key đã khôi phục credit \(11111111\)/);
    assert.match(sent[5]!, /Helius key chết .*Solana RPC #2 \(bbbbbbbb\)/);
    await poll(first, alias);
    assert.equal(sent.length, 7);
    assert.match(sent[6]!, /Helius key phục hồi: Solana RPC #2 \(bbbbbbbb\)/);
  });
});

for (const phase of ['notified', 'recovering', 'exhausted', 'ok']) {
  test(`a delivered ${phase} URL latch survives migration, recovery, and a failed send on another alias`, async () => {
    await withTempStore(async store => {
      const now = 1_700_000_000_000;
      const keyId = '1'.repeat(64);
      const live = endpoint({ endpointId: 'a'.repeat(64), endpointIndex: 1, keyId });
      const idle = { ...rpcKey(keyId, 2), endpointId: 'b'.repeat(64) };
      const recovered = { ...rpcKey(keyId, 3), endpointId: 'c'.repeat(64) };
      const config = testConfig();
      const prefix = `ops-helius-credit:${config.telegramOpsChatId}:`;
      const timestamped = phase === 'notified' || phase === 'recovering';
      store.setNotificationState(prefix + idle.endpointId, timestamped ? `${phase}:${now + 10}` : `${phase}:2`, now + (timestamped ? 100 : 10), null);
      store.setNotificationState(prefix + recovered.endpointId, `recovered:${now + 30}`, null, null);
      const sent: string[] = [];
      let attempts = 0;
      const bot = { sendOpsAlert: async (text: string) => {
        if (++attempts === 1) throw new Error('temporary');
        sent.push(text);
      } };
      const poll = async (sample: SolanaRpcEndpointStatus, keys: RpcKeyEntry[] | null, billing: NonNullable<RpcKeyInventory['billing']> = []) => {
        store.setOpsTelemetry([sample], null, now + 1000, [{ source: 'api-a', keys, billing }]);
        await new OpsAlerts(store, config, bot, () => now + 1000).tick();
      };

      await poll({ ...live, lastSuccessfulAt: now + 5 }, null);
      await poll({ ...live, lastCreditExhaustedAt: now + 20 }, [idle]); // The notified URL has no status row.
      await poll({ ...live, lastCreditExhaustedAt: now + 25 }, null); // Inventory lost: latch was copied, not just read.
      await poll({ ...live, lastCreditExhaustedAt: now + 25 }, [idle, recovered]);
      assert.equal(attempts, 0);

      await poll({ ...live, lastCreditExhaustedAt: now + 31 }, [idle]); // An RPC baseline must not override an open legacy latch.
      assert.equal(attempts, 0);
      const billing = [{ keyId, projectId: 'project-a', fetchedAtMs: now + 35, remaining: 1 }];
      await poll(live, [idle], billing); // Failed Telegram recovery.
      await poll(live, [idle], billing);
      await poll({ ...live, lastCreditExhaustedAt: now + 40 }, [idle]);
      await poll({ ...live, endpointId: idle.endpointId, lastCreditExhaustedAt: now + 41 }, [idle]);
      await poll({ ...live, lastCreditExhaustedAt: now + 42 }, [idle]);
      // An older producer temporarily has neither keyId nor inventory; its URL must not start another incident.
      await poll(endpoint({ endpointId: idle.endpointId, endpointIndex: 2, lastCreditExhaustedAt: now + 43 }), null);
      assert.equal(attempts, 3);
      assert.equal(sent.length, 2);
      assert.match(sent[0]!, /Helius key đã khôi phục credit/);
      assert.match(sent[1]!, /Helius key hết credit: Solana RPC .*\(11111111\)/);
    });
  });
}

test('a previously delivered legacy exhaustion is not replayed when the monitor upgrades', async () => {
  await withTempStore(async (store) => {
    const now = 1_700_000_000_000;
    const ep = endpoint({ endpointId: 'a'.repeat(64), endpointIndex: 1, creditExhausted: 2 });
    const config = testConfig();
    // The previous version reset this severity on cooldown expiry, even without a successful request.
    store.setNotificationState(`ops-helius-credit:${config.telegramOpsChatId}:${ep.endpointId}`, 'ok:1', now - 1000, null);
    store.setOpsTelemetry([ep], null, now);
    const sent: string[] = [];
    await new OpsAlerts(store, config, { sendOpsAlert: async text => { sent.push(text); } }, () => now).tick();
    assert.deepEqual(sent, []);
  });
});

test('swaps quota and read transitions never page Telegram, including after upgrade', async () => {
  await withTempStore(async store => {
    const dir = mkdtempSync(join(tmpdir(), 'fomo-swaps-'));
    const cfg = { ...testConfig(), fomoHeartbeatPath: join(dir, 'fomo') };
    let now = 1_700_000_000_000;
    const sent: string[] = [];
    const tick = () => new OpsAlerts(store, cfg, { sendOpsAlert: async text => { sent.push(text); } }, () => now).tick();
    const publish = (status: string) => writeFileSync(`${cfg.fomoHeartbeatPath}.swaps.json`, JSON.stringify({ status, atMs: ++now, users: 270 }));
    try {
      store.recordServices([service('fomo-prod', 'healthy'), service('fomo-watch', 'healthy')], now);
      publish('all_429'); await tick();
      publish('read_ok'); await tick();
      publish('all_429'); await tick();
      store.setNotificationState(`ops-fomo-swaps-quota:${cfg.telegramOpsChatId}`, `all_429:${now}`, now, null);
      store.setNotificationState(`ops-service:${cfg.telegramOpsChatId}:fomo-prod`, 'down', now, null);
      publish('read_ok'); await tick();
      assert.deepEqual(sent, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('one FOMO incident needs 30 minutes of continuous down samples and both healthy for recovery', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fomo-incident-'));
  const path = join(dir, 'monitor.sqlite3');
  let store = new MonitorStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let now = 1_700_000_000_000;
  const sent: string[] = [];
  let rejected = false;
  const cfg = testConfig();
  const poll = async (elapsed: number, bridge: ServiceSample['status'], watcher: ServiceSample['status']) => {
    now += elapsed;
    store.recordServices([service('fomo-prod', bridge), service('fomo-watch', watcher)].map(svc => ({ ...svc, checkedAt: new Date(now).toISOString() })), now);
    await new OpsAlerts(store, cfg, { sendOpsAlert: async text => {
      if (rejected) throw new Error('temporary');
      sent.push(text);
    } }, () => now).tick();
  };
  const downFor29m59s = async () => {
    await poll(1, 'down', 'healthy');
    for (let i = 0; i < 29; i++) await poll(60_000, 'down', 'healthy');
    await poll(59_000, 'down', 'down');
  };
  await downFor29m59s();
  await poll(1000, 'healthy', 'healthy');
  await poll(1, 'degraded', 'unknown');
  await poll(1, 'down', 'healthy');
  await poll(30 * 60_000, 'down', 'healthy'); // An unobserved gap is not sustained downtime.
  await poll(1, 'unknown', 'healthy');
  await downFor29m59s();
  assert.deepEqual(sent, []);
  store.close(); store = new MonitorStore(path);
  await poll(1000, 'down', 'down');
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /30 phút/);
  await poll(60_000, 'healthy', 'down');
  await poll(60_000, 'healthy', 'unknown');
  await poll(60_000, 'degraded', 'healthy');
  rejected = true;
  await poll(60_000, 'healthy', 'healthy');
  assert.equal(sent.length, 1);
  rejected = false;
  await poll(60_000, 'healthy', 'healthy');
  await poll(60_000, 'healthy', 'healthy');
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /hoạt động trở lại/);
  await downFor29m59s();
  rejected = true;
  await poll(1000, 'down', 'healthy');
  await poll(60_000, 'healthy', 'healthy'); // No recovery for a failed down delivery.
  rejected = false;
  assert.equal(sent.length, 2);
  await downFor29m59s();
  await poll(1000, 'down', 'down');
  await poll(60_000, 'healthy', 'healthy');
  assert.deepEqual(sent.map(text => text.slice(0, 2)), ['🔴', '🟢', '🔴', '🟢']);
});

test('continuous FOMO downtime retries at minute 35 after Telegram backs off the minute-30 alert', async () => {
  await withTempStore(async store => {
    const start = 1_700_000_000_000;
    const minuteMs = 60_000;
    let minute = 0;
    const now = () => start + minute * minuteMs;
    const attempts: number[] = [];
    const delivered: string[] = [];
    const alerts = new OpsAlerts(store, { ...testConfig(), sampleIntervalMs: minuteMs }, { sendOpsAlert: async text => {
      attempts.push(minute);
      if (attempts.length === 1) throw Object.assign(new Error('Too Many Requests'), { retryDelayMs: 5 * minuteMs });
      delivered.push(text);
    } }, now);
    for (; minute <= 38; minute++) {
      const checkedAt = new Date(now()).toISOString();
      store.recordServices([
        { ...service('fomo-prod', minute < 37 ? 'down' : 'healthy'), checkedAt },
        { ...service('fomo-watch', 'healthy'), checkedAt },
      ], now());
      await alerts.tick();
    }
    assert.deepEqual(attempts, [30, 35, 37]);
    assert.equal(delivered.length, 2);
    assert.match(delivered[0]!, /ngừng hoạt động/);
    assert.match(delivered[1]!, /hoạt động trở lại/);
  });
});

test('a known non-Helius recovery retries across monitor restarts without requiring another success', async () => {
  await withTempStore(async store => {
    const now = 1_700_000_000_000;
    const key = rpcKey('a'.repeat(64), 1, 'Alchemy');
    const ep = endpoint(key);
    const sent: string[] = [];
    const poll = async (events: Partial<SolanaRpcEndpointStatus>, reject = false) => {
      store.setOpsTelemetry([{ ...ep, ...events }], null, now, [{ source: 'api-a', keys: [key] }]);
      await new OpsAlerts(store, testConfig(), { sendOpsAlert: async text => {
        if (reject) throw new Error('temporary');
        sent.push(text);
      } }, () => now).tick();
    };
    await poll({ lastCreditExhaustedAt: now }, true);
    await poll({ lastCreditExhaustedAt: now + 1 });
    await poll({ lastSuccessfulAt: now + 2 }, true);
    await poll({});
    await poll({});
    assert.equal(sent.length, 2);
    assert.match(sent[0]!, /Alchemy key hết credit/);
    assert.match(sent[1]!, /Alchemy key đã khôi phục credit \(aaaaaaaa\)/);
  });
});

test('a Helius recovery retry needs current evidence for the original project after the last failure and zero', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'helius-credit-'));
  const path = join(dir, 'monitor.sqlite3');
  let store = new MonitorStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const config = { ...testConfig(), sampleIntervalMs: 1000 };
  const key = rpcKey('a'.repeat(64));
  const other = rpcKey('b'.repeat(64), 2);
  const base = 1_700_000_000_000;
  const sent: string[] = [];
  const attempts: string[] = [];
  const bill = (ms: number, remaining = 1, projectId = 'original', keyId = key.keyId) =>
    ({ keyId, projectId, remaining, fetchedAtMs: base + ms });
  const poll = async (ms: number, events: Partial<SolanaRpcEndpointStatus>, billing: NonNullable<RpcKeyInventory['billing']>,
    keys: RpcKeyEntry[] | null = [key, other], reject = false) => {
    store.setOpsTelemetry([endpoint({ ...key, ...events })], null, base + ms, [{ source: 'api-a', keys, billing }]);
    await new OpsAlerts(store, config, { sendOpsAlert: async text => {
      attempts.push(text);
      if (reject) throw new Error('temporary');
      sent.push(text);
    } }, () => base + ms).tick();
  };
  await poll(0, { lastCreditExhaustedAt: base }, [bill(0, 0)]);
  await poll(1, { lastSuccessfulAt: base + 1 }, [], null);
  const stateKey = `ops-helius-credit:${config.telegramOpsChatId}:${key.keyId}`;
  const legacyLatch = () => store.notificationState(stateKey)?.state.split(':').slice(0, 2);
  assert.deepEqual(legacyLatch(), ['notified', String(base)]);
  await poll(2, { lastCreditExhaustedAt: base + 2 }, [bill(2)]); // Equal timestamps: exhaustion wins.
  await poll(3, {}, [bill(3), bill(3, 10, 'other')]); // Conflicting project IDs, even though both are positive.
  await poll(4, {}, [bill(4, 10, 'other')]); // Mapping drift, even without a competing row.
  await poll(5, {}, [bill(5, 10, 'original', other.keyId)]); // Another key cannot confirm a recovery.
  await poll(6, {}, [bill(7)]); // Future sample.
  assert.equal(attempts.length, 1);
  await poll(8, {}, [bill(8)], [key, other], true);
  store.close(); store = new MonitorStore(path);
  await poll(9, {}, []); // Failed delivery does not turn a vanished balance into evidence.
  await poll(3010, {}, [bill(8)]); // No longer fresh, despite a recent scrape.
  await poll(3011, {}, [bill(3011), bill(3011, 0, 'original', other.keyId)]); // Zero for the same project vetoes the tie.
  await poll(3012, {}, [bill(3010)]); // The newer zero vanished after a partial scrape.
  await poll(3013, { lastCreditExhaustedAt: base + 3013 }, [bill(3012)]);
  await poll(3014, {}, [bill(3013)]); // Latest failure is durable even after a counter reset.
  assert.equal(attempts.length, 2);
  assert.equal(sent.length, 1);
  await poll(6014, {}, [bill(3014)]); // Exactly three intervals old is still fresh.
  assert.deepEqual(legacyLatch(), ['recovered', String(base + 3014)]);
  await poll(6015, { lastCreditExhaustedAt: base + 3013 }, [bill(6015)]);
  await poll(6016, { lastCreditExhaustedAt: base + 6016 }, [bill(6015)]);
  assert.equal(sent.length, 3);
  assert.match(sent[0]!, /Helius key hết credit/);
  assert.match(sent[1]!, /Helius key đã khôi phục credit/);
  assert.doesNotMatch(sent[1]!, /RPC thành công|original|[a-f0-9]{64}/);
  assert.match(sent[2]!, /Helius key hết credit/);
});

test('probeFomoProd treats 503 budget_exhausted with valid token as healthy but suspended as down', async () => {
  await withTempStore(async (store) => {
    const cfg = testConfig();
    let guardState = 'budget_exhausted';
    const collector = new MonitorCollector(
      store,
      cfg,
      async (input) => {
        const url = String(input);
        if (url === cfg.fomoProdUrl) {
          return new Response(JSON.stringify({
            ok: false,
            tokenExpiresInSeconds: 1500,
            backupConfigured: false,
            failoverCount: 0,
            guard: { state: guardState, cooldownRemainingSeconds: 0, retryAfterSeconds: 4 },
            checkedAt: 1_795_837_000,
          }), { status: 503, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      () => 1_795_837_000_000,
    );

    await collector.collect();
    const healthySample = store.snapshot(1_795_837_000_000).services.find((s) => s.id === 'fomo-prod');
    assert.equal(healthySample?.status, 'healthy');
    assert.equal(healthySample?.detail, 'HTTP OK (guard=budget_exhausted)');

    guardState = 'suspended';
    await collector.collect();
    const downSample = store.snapshot(1_795_837_000_000).services.find((s) => s.id === 'fomo-prod');
    assert.equal(downSample?.status, 'down');
    assert.equal(downSample?.detail, 'HTTP 503 (guard=suspended)');
  });
});

test('solanaFw stall and mode fallback trigger one Telegram ops alert and recover once', async () => {
  await withTempStore(async (store) => {
    let now = 1_700_000_000_000;
    const sent: string[] = [];
    const alerts = new OpsAlerts(
      store,
      testConfig(),
      { sendOpsAlert: async (text) => { sent.push(text); } },
      () => now,
    );

    const recordHealth = (overrides: Partial<NonNullable<Parameters<MonitorStore['recordSolanaFw']>[0]['health']>>) => {
      store.recordSolanaFw({
        walletAgeTotal: 1000,
        walletAgeEstablished: 800,
        updatedAt: new Date(now).toISOString(),
        recentRuns: [],
        health: {
          mode: 'prefer',
          intervalMs: 3 * 3_600_000,
          tracked: 500,
          due: 20,
          staleCount: 5,
          lastPublishedAt: now - 60_000,
          oldestOverdueMs: 120_000,
          checkedAt: now,
          ...overrides,
        },
      }, now);
    };

    // 1. Healthy publish 1m ago -> no alert
    recordHealth({});
    await alerts.tick();
    assert.equal(sent.length, 0);

    // 2. Stalled 20m (<30m threshold) -> still no alert
    now += 20 * 60_000;
    recordHealth({ lastPublishedAt: now - 20 * 60_000, due: 100, staleCount: 20 });
    await alerts.tick();
    assert.equal(sent.length, 0);

    // 3. Stalled 35m (>=30m threshold) with due > 0 -> fires ONE outage alert
    now += 15 * 60_000;
    recordHealth({ lastPublishedAt: now - 35 * 60_000, due: 250, staleCount: 150 });
    await alerts.tick();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Solana FW đã ngừng cập nhật/);
    assert.match(sent[0], /250\/500 CA/);
    assert.match(sent[0], /150\/500 CA \(30%\)/);

    // 4. Still stalled next minute -> no duplicate spam
    now += 60_000;
    recordHealth({ lastPublishedAt: now - 36 * 60_000, due: 260, staleCount: 160 });
    await alerts.tick();
    assert.equal(sent.length, 1);

    // 5. Resumes publishing -> fires ONE recovery alert
    now += 60_000;
    recordHealth({ lastPublishedAt: now - 5_000, due: 200, staleCount: 150 });
    await alerts.tick();
    assert.equal(sent.length, 2);
    assert.match(sent[1], /Solana FW đã hoạt động trở lại/);

    // 6. Mode switched to shadow -> fires ONE fallback alert
    now += 60_000;
    recordHealth({ mode: 'shadow', lastPublishedAt: now - 5_000, due: 0, staleCount: 10 });
    await alerts.tick();
    assert.equal(sent.length, 3);
    assert.match(sent[2], /mode=shadow/);

    // 7. Mode restored to prefer with due=0 -> fires ONE recovery alert
    now += 60_000;
    recordHealth({ mode: 'prefer', lastPublishedAt: now - 5_000, due: 0, staleCount: 0 });
    await alerts.tick();
    assert.equal(sent.length, 4);
    assert.match(sent[3], /Solana FW đã hoạt động trở lại/);

    // 8. Stale telemetry (> 3 * sampleIntervalMs) -> ignored, no false alert
    now += 10 * 60_000;
    await alerts.tick();
    assert.equal(sent.length, 4);
  });
});
