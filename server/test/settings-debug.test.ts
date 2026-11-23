import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { getSetting, insertTrackedCa, open, setTier } from '../src/db.js';
import { updateTokenMetrics } from '../src/ingest.js';
import { DEBUG_ALL_FACTORS_KEY, getDebugAllFactors, getThresholds, setDebugAllFactors } from '../src/settings.js';
import { createApp } from '../src/api.js';
import { config } from '../src/config.js';
// AUTH CONTRACT v1: PUT /api/settings is admin-only — sign a REAL admin ID token
// against the testkit's local JWKS (production middleware path, no bypass).
import { createTestAuth } from './auth-testkit.js';

const JSON_HEADERS = { 'content-type': 'application/json' };

let adminAuth = '';
let server: Server;
let base = '';

const getSettings = (): Promise<Response> => fetch(`${base}/api/settings`, { headers: { authorization: adminAuth } });

const getTelegramRules = (): Promise<Response> =>
  fetch(`${base}/api/telegram-alert-rules`, { headers: { authorization: adminAuth } });

async function putTelegramRules(body: unknown): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${base}/api/telegram-alert-rules`, {
    method: 'PUT',
    headers: { ...JSON_HEADERS, authorization: adminAuth },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function put(body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { ...JSON_HEADERS, authorization: adminAuth },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

before(async () => {
  open(':memory:');
  setDebugAllFactors(false); // normalize: don't depend on leftover persisted state
  const auth = await createTestAuth();
  adminAuth = `Bearer ${await auth.signToken(auth.adminEmail)}`;
  server = createApp('test', auth.deps).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
});

test('Telegram alert rules persist, validate, and remain available when showFomo is enabled', async () => {
  config.showFomo = false;
  const initial = await getTelegramRules();
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), {
    fwGrowthPct: 30,
    minFwPct: 15,
    t100GrowthPct: 30,
    minMcK: -1,
    maxMcK: -1,
    minHolders: -1,
    maxHolders: -1,
    trackerBuyingK: 0,
  });

  const saved = await putTelegramRules({
    fwGrowthPct: 40,
    minFwPct: 20,
    t100GrowthPct: 25,
    minMcK: 10,
    maxMcK: 80,
    trackerBuyingK: 12.5,
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(await (await getTelegramRules()).json(), saved.json);

  assert.equal((await putTelegramRules({ minFwPct: 101 })).status, 400);
  assert.equal((await putTelegramRules({ minMcK: 81, maxMcK: 80 })).status, 400);
  assert.equal((await putTelegramRules({ minHolders: -2 })).status, 400);
  assert.equal((await putTelegramRules({ minHolders: 1.5 })).status, 400);
  assert.equal((await putTelegramRules({ minHolders: 2_000, maxHolders: 1_000 })).status, 400);
  const holderSaved = await putTelegramRules({ minHolders: 100, maxHolders: 2_000 });
  assert.equal(holderSaved.status, 200);
  const holderRules = await (await getTelegramRules()).json() as { minHolders: number; maxHolders: number };
  assert.deepEqual(
    { minHolders: holderRules.minHolders, maxHolders: holderRules.maxHolders },
    { minHolders: 100, maxHolders: 2_000 },
  );
  await putTelegramRules({ minHolders: -1, maxHolders: -1 });
  assert.deepEqual(await (await getTelegramRules()).json(), saved.json);
  const lowerDisabled = await putTelegramRules({ minMcK: -1 });
  assert.equal(lowerDisabled.status, 200);
  const lowerDisabledRules = await (await getTelegramRules()).json() as { minMcK: number; maxMcK: number };
  assert.deepEqual(
    { minMcK: lowerDisabledRules.minMcK, maxMcK: lowerDisabledRules.maxMcK },
    { minMcK: -1, maxMcK: 80 },
  );
  const upperDisabled = await putTelegramRules({ maxMcK: -1 });
  assert.equal(upperDisabled.status, 200);
  const bothDisabledRules = await (await getTelegramRules()).json() as { minMcK: number; maxMcK: number };
  assert.deepEqual(
    { minMcK: bothDisabledRules.minMcK, maxMcK: bothDisabledRules.maxMcK },
    { minMcK: -1, maxMcK: -1 },
  );

  config.showFomo = true;
  assert.equal((await getTelegramRules()).status, 200);
  assert.equal((await putTelegramRules({ trackerBuyingK: 1 })).status, 200);
  config.showFomo = false;
  await putTelegramRules({
    fwGrowthPct: 30,
    minFwPct: 15,
    t100GrowthPct: 30,
    minMcK: -1,
    maxMcK: -1,
    trackerBuyingK: 0,
  });
});

test('GET /api/settings exposes debug.allFactors=false by default, alongside values+defaults', async () => {
  const res = await getSettings();
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(Object.keys(body.debug), ['allFactors']);
  assert.equal(body.debug.allFactors, false);
  for (const k of ['freshMinPct', 't100MinMultiple', 'lfMin', 'lfMax', 'minUsd']) {
    assert.equal(typeof body.values[k], 'number');
    assert.equal(typeof body.defaults[k], 'number');
  }
});

test('PUT allFactors=true persists and round-trips through GET', async () => {
  const putRes = await put({ allFactors: true });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.json.debug.allFactors, true);

  const get = await getSettings();
  const getBody = await get.json();
  assert.equal(getBody.debug.allFactors, true);
  assert.equal(getDebugAllFactors(), true); // persistence-layer truth, read-per-call → no restart needed

  setDebugAllFactors(false);
});

test('PUT with only numeric keys leaves allFactors unchanged', async () => {
  const origFresh = getThresholds().freshMinPct;
  setDebugAllFactors(true);
  const res = await put({ freshMinPct: 12 });
  assert.equal(res.status, 200);
  assert.equal(res.json.values.freshMinPct, 12);
  assert.equal(res.json.debug.allFactors, true); // numeric-only PUT must not touch the debug flag
  await put({ freshMinPct: origFresh });
  setDebugAllFactors(false);
});

test('PUT with only allFactors leaves numeric thresholds unchanged', async () => {
  const valuesBefore = getThresholds();
  const res = await put({ allFactors: true });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.values, valuesBefore); // no numeric drift
  setDebugAllFactors(false);
});

test('PUT rejects a non-boolean allFactors with 400 { error }', async () => {
  for (const bad of ['true', 'false', 1, 0, '1', null, [true], {}]) {
    const res = await put({ allFactors: bad });
    assert.equal(res.status, 400, `allFactors=${JSON.stringify(bad)} must be rejected`);
    assert.equal(typeof res.json.error, 'string');
  }
  assert.equal(getDebugAllFactors(), false); // rejected writes change nothing
});

test('PUT rejects the retired t100MinPct / lfMaxPct keys with 400', async () => {
  for (const bad of [{ t100MinPct: 5 }, { lfMaxPct: 30 }, { freshMinPct: 12, t100MinPct: 5 }]) {
    const res = await put(bad);
    assert.equal(res.status, 400, `${JSON.stringify(bad)} must be rejected`);
    assert.equal(typeof res.json.error, 'string');
  }
  const res = await getSettings();
  const body = await res.json();
  assert.equal(body.values.t100MinPct, undefined); // retired keys never come back
  assert.equal(body.values.lfMaxPct, undefined);
});

test('PUT applies allFactors alongside numeric keys in one request', async () => {
  const origT100 = getThresholds().t100MinMultiple;
  const res = await put({ allFactors: false, t100MinMultiple: 1.4 });
  assert.equal(res.status, 200);
  assert.equal(res.json.debug.allFactors, false);
  assert.equal(res.json.values.t100MinMultiple, 1.4);
  await put({ t100MinMultiple: origT100 });
});

test('allFactors persists in the settings table as the string 1/0 getDebugAllFactors reads', async () => {
  setDebugAllFactors(true);
  assert.equal(getSetting(DEBUG_ALL_FACTORS_KEY), '1');
  assert.equal(getDebugAllFactors(), true);
  setDebugAllFactors(false);
  assert.equal(getSetting(DEBUG_ALL_FACTORS_KEY), '0');
  assert.equal(getDebugAllFactors(), false);
});

test('saving Holder thresholds refreshes loaded dashboard rows, including rated CAs', async () => {
  const over = 'rated-holder-over';
  const edge = 'rated-holder-edge';
  for (const [ca, holders] of [[over, 35_729], [edge, 800]] as const) {
    insertTrackedCa({ address: ca, chain: 'sol', note: '' });
    setTier(ca, 'sol', 'S+');
    updateTokenMetrics(ca, 'sol', { holders });
  }
  const url = `${base}/api/signals/page?view=dashboard&allFactors=0`;
  const headers = { ...JSON_HEADERS, authorization: adminAuth };
  const initial = await fetch(url, { headers });
  assert.equal(initial.status, 200);
  const rows = (await initial.json() as { rows: { ca: string; chain: string }[] }).rows;
  assert.deepEqual(rows.map((row) => row.ca).sort(), [edge, over]);

  const { minHolders, maxHolders } = getThresholds();
  try {
    assert.equal((await put({ minHolders: 100, maxHolders: 800 })).status, 200);
    const refreshed = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ keys: rows.map(({ chain, ca }) => `${chain}:${ca}`) }),
    });
    assert.equal(refreshed.status, 200);
    const page = await refreshed.json() as { rows: { ca: string }[] };
    assert.deepEqual(page.rows.map((row) => row.ca), [edge]);
  } finally {
    assert.equal((await put({ minHolders, maxHolders })).status, 200);
  }
});
