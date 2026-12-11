import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'vite';

test('wallet links persist independently of profile edits and deduplicate by user, chain and canonical address', async (t) => {
  const storage = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  } });
  t.after(() => original ? Object.defineProperty(globalThis, 'localStorage', original) : Reflect.deleteProperty(globalThis, 'localStorage'));
  const vite = await createServer({ configFile: false, envFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, hmr: false, watch: null } });
  t.after(() => vite.close());
  const { localDataStore: store } = await vite.ssrLoadModule('/src/services/dataStore.ts');
  const primary = `A${'1'.repeat(41)}A`;
  const fields = { name: '', tags: [], walletSolana: primary };
  const a = await store.addFomoUser({ ...fields, handle: 'alpha' });
  const otherPrimary = `0x${'cD'.repeat(20)}`;
  const b = await store.addFomoUser({ name: '', tags: [], handle: 'beta', walletEvm: ` ${otherPrimary} ` });
  const link = { chain: 'base', address: `0x${'aB'.repeat(20)}` };
  const canonical = { ...link, address: link.address.toLowerCase() };
  const eth = { ...canonical, chain: 'eth' };
  assert.deepEqual(await store.listFomoUserWallets(a.id), []);
  await store.addFomoUserWallet(a.id, eth);
  assert.deepEqual(await store.addFomoUserWallet(a.id, link), [canonical, eth]);
  assert.deepEqual(await store.addFomoUserWallet(a.id, canonical), [canonical, eth]);
  await store.updateFomoUser(a.id, { name: 'renamed' });
  assert.deepEqual(await store.listFomoUserWallets(a.id), [canonical, eth]);
  assert.deepEqual(await store.listFomoUserWallets(b.id), []);
  const conflict = /wallet already belongs to another FOMO user/;
  await assert.rejects(store.addFomoUserWallet(b.id, link), conflict);
  await assert.rejects(store.addFomoUserWallet(b.id, { chain: 'sol', address: primary }), conflict);
  await assert.rejects(store.addFomoUserWallet(a.id, { chain: 'bsc', address: otherPrimary.toLowerCase() }), conflict);
  assert.deepEqual(await store.listFomoUserWallets(b.id), []);
  const bsc = { ...canonical, chain: 'bsc' };
  assert.deepEqual(await store.addFomoUserWallet(b.id, bsc), [bsc]);
  const distinctSol = { chain: 'sol', address: `${primary.slice(0, -1)}a` };
  assert.deepEqual(await store.addFomoUserWallet(b.id, distinctSol), [bsc, distinctSol]);
  assert.equal((await store.listFomoUsers())[0].walletSolana, primary);
  await assert.rejects(store.addFomoUserWallet(a.id, { ...link, address: 'bad' }));
  assert.deepEqual(await store.listFomoUserWallets(a.id), [canonical, eth]);
  await store.deleteFomoUser(a.id);
  await assert.rejects(store.addFomoUserWallet(a.id, link));
  assert.deepEqual(await store.addFomoUserWallet(b.id, link), [canonical, bsc, distinctSol]);
});
