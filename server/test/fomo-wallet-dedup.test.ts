import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { config } from '../src/config.js';
import { getDb, insertFomoTrade, insertFomoUser, insertTrackedCa, insertWallet, listWallets, open } from '../src/db.js';
import { insertTrades, replaceWalletBalances, upsertTokenInfo } from '../src/ingest.js';
import { assembleSignals, trackedWalletStats } from '../src/signals.js';
import { totalBalanceUsd } from '../../src/lib/signalMetrics.js';
import { thresholdDefaults, updateThresholds } from '../src/settings.js';

const NOW = Date.parse('2026-11-03T05:00:00Z');
const CA = 'fomo-wallet-dedup-main';
const OTHER_CA = 'fomo-wallet-dedup-other';
const wallets = [
  { name: 'Tagged first', tags: [' @ALIce '] },
  { name: 'Tagged bare', tags: ['alice'] },
  { name: 'Tagged among labels', tags: ['Unicon', '@alice'] },
  { name: 'Substring only', tags: ['alice_trader'] },
  { name: 'Display name only', tags: ['Alice Display'] },
  { name: '@alice', tags: [] },
  { name: 'Empty labels', tags: ['', ' ', '@'] },
  { name: 'Absent user', tags: ['@bob'] },
];
const keptNames = wallets.slice(3).map((wallet) => wallet.name);

before(() => {
  open(':memory:');
  updateThresholds({ ...thresholdDefaults(), minUsd: 0 });
  for (const [ca, chain] of [[CA, 'sol'], [OTHER_CA, 'sol'], [CA, 'base']] as const) {
    insertTrackedCa({ address: ca, chain, note: '', entryUsd: 200 });
    upsertTokenInfo({ ca, chain, price: 0.001, holders: 10, volume24h: 5000,
      buyVol24h: 3000, sellVol24h: 2000, marketCap: 1e6, liquidity: 5e4,
      supply: 1e9, freshCount: 1, top10Rate: 0.2 });
  }
  for (const [index, input] of wallets.entries()) {
    const wallet = insertWallet({ ...input, address: `dedup-wallet-${index}`, chain: 'sol', source: 'manual' });
    const ts = NOW - (index + 1) * 1000;
    insertTrades(wallet.id, [{ tx: `dedup-buy-${index}`, ca: CA, chain: 'sol', side: 'buy', amountUsd: 10, price: 0.001, ts }], 'watch');
    replaceWalletBalances(wallet.id, 'sol', [{ ca: CA, amount: 1000 }]);
    if (index === 0) {
      insertTrades(wallet.id, [{ tx: 'dedup-other-buy', ca: OTHER_CA, chain: 'sol', side: 'buy', amountUsd: 25, price: 0.001, ts }], 'watch');
      const crossChain = insertWallet({ ...input, address: 'dedup-cross-chain', chain: 'base', source: 'manual' });
      insertTrades(crossChain.id, [{ tx: 'dedup-base-buy', ca: CA, chain: 'base', side: 'buy', amountUsd: 30, price: 0.001, ts }], 'watch');
      getDb().prepare('UPDATE wallet_trades SET valuation_source = ? WHERE wallet_id = ? AND ca = ?').run('estimated', wallet.id, CA);
    }
  }
  const alice = insertFomoUser({ handle: '@alice', name: 'Alice Display' });
  insertFomoUser({ handle: '@bob' }); // Watch-list presence alone must not hide a wallet.
  insertFomoTrade({ fomo_user_id: alice.id, event_id: 'dedup-fomo-buy', ca: CA, chain: 'sol', type: 'buy', trade_usd: 100, ts: NOW - 10_000 });
  insertFomoTrade({ fomo_user_id: alice.id, event_id: 'dedup-fomo-sell', ca: CA, chain: 'sol', type: 'sell', trade_usd: 20, ts: NOW - 9000 });
  getDb().prepare('INSERT INTO fomo_holdings (fomo_user_id, ca, chain, wallet, amount, measured_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(alice.id, CA, 'sol', 'dedup-alice-wallet', 500, NOW);
});

function withFomo(enabled: boolean, check: () => void): void {
  const previous = config.showFomo;
  config.showFomo = enabled;
  try { check(); } finally { config.showFomo = previous; }
}

test('same-CA wallet tags yield to the FOMO handle, not display names or substrings', () => {
  withFomo(true, () => {
    const signal = assembleSignals(NOW, true).find((row) => row.ca === CA && row.chain === 'sol');
    assert.ok(signal);
    assert.deepEqual(signal.trackedWallets.map((wallet) => wallet.name), keptNames);
    assert.deepEqual(signal.fomoUsers.map((user) => user.handle), ['@alice']);
    assert.equal(signal.trackedInflow, keptNames.length * 10 + 100 - 20);
    assert.equal(signal.trackedHolding, (keptNames.length * 1000 + 500) / 1e9 * 100);
    assert.equal(totalBalanceUsd(signal.trackedWallets, signal.fomoUsers), keptNames.length + 0.5);
    assert.equal(signal.trackedActivityAt, NOW - 4000, 'hidden wallets do not determine displayed-native activity');
    assert.equal(signal.trackedInflowEstimated, undefined, 'hidden estimated trades do not label the displayed total');
  });
});

test('FOMO priority stays scoped to the exact CA and chain', () => {
  withFomo(true, () => {
    const signals = assembleSignals(NOW, true);
    const otherCa = signals.find((row) => row.ca === OTHER_CA && row.chain === 'sol');
    const otherChain = signals.find((row) => row.ca === CA && row.chain === 'base');
    assert.ok(otherCa);
    assert.ok(otherChain);
    assert.deepEqual(otherCa.trackedWallets.map((wallet) => wallet.name), ['Tagged first']);
    assert.deepEqual(otherChain.trackedWallets.map((wallet) => wallet.name), ['Tagged first']);
    assert.equal(otherCa.trackedInflow, 25);
    assert.equal(otherChain.trackedInflow, 30);
  });
});

test('native-only dashboards retain matching wallets and native totals', () => {
  withFomo(false, () => {
    const signal = assembleSignals(NOW, true).find((row) => row.ca === CA && row.chain === 'sol');
    assert.ok(signal);
    assert.deepEqual(signal.trackedWallets.map((wallet) => wallet.name), wallets.map((wallet) => wallet.name));
    assert.equal(signal.trackedInflow, wallets.length * 10);
    assert.equal(signal.trackedHolding, wallets.length * 1000 / 1e9 * 100);
    assert.equal(signal.trackedActivityAt, NOW - 1000);
  });
});

test('display deduplication preserves original wallet membership and stored tags', () => {
  withFomo(true, () => {
    assembleSignals(NOW, true);
    assert.deepEqual(trackedWalletStats(CA, 'sol', NOW).map((wallet) => wallet.name), wallets.map((wallet) => wallet.name));
    const stored = listWallets().find((wallet) => wallet.address === 'dedup-wallet-0');
    assert.ok(stored);
    assert.deepEqual(JSON.parse(stored.tags), [' @ALIce ']);
  });
});

test('explicit native-name mapping prefers only a same-CA, same-chain FOMO member', () => {
  const ca = 'named-wallet-dedup';
  const otherCa = 'named-wallet-dedup-other';
  const name = '  FRANK DEGOD  ';
  const lookalike = 'Frank Degod unrelated';
  for (const [address, chain] of [[ca, 'sol'], [otherCa, 'sol'], [ca, 'base']] as const) {
    insertTrackedCa({ address, chain, note: '', entryUsd: 200 });
    upsertTokenInfo({ ca: address, chain, price: 0.001, holders: 10, volume24h: 5000,
      buyVol24h: 3000, sellVol24h: 2000, marketCap: 1e6, liquidity: 5e4,
      supply: 1e9, freshCount: 1, top10Rate: 0.2 });
    const wallet = insertWallet({ address: `named-${address}-${chain}`, name, tags: [], chain, source: 'manual' });
    insertTrades(wallet.id, [{ tx: `named-buy-${address}-${chain}`, ca: address, chain, side: 'buy',
      amountUsd: 10, price: 0.001, ts: NOW - 1000 }], 'watch');
    replaceWalletBalances(wallet.id, chain, [{ ca: address, amount: 1000 }]);
  }
  const unrelated = insertWallet({ address: 'named-unrelated', name: lookalike, tags: [], chain: 'sol', source: 'manual' });
  insertTrades(unrelated.id, [{ tx: 'named-unrelated-buy', ca, chain: 'sol', side: 'buy',
    amountUsd: 20, price: 0.001, ts: NOW - 2000 }], 'watch');
  replaceWalletBalances(unrelated.id, 'sol', [{ ca, amount: 2000 }]);
  const user = insertFomoUser({ handle: '@FRANKDEGODS' });
  withFomo(true, () => {
    assert.deepEqual(assembleSignals(NOW, true).find((row) => row.ca === ca && row.chain === 'sol')?.trackedWallets.map((wallet) => wallet.name), [name, lookalike]);
  });
  insertFomoTrade({ fomo_user_id: user.id, event_id: 'named-fomo-buy', ca, chain: 'sol', type: 'buy', trade_usd: 100, ts: NOW - 3000 });
  getDb().prepare('INSERT INTO fomo_holdings (fomo_user_id, ca, chain, wallet, amount, measured_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(user.id, ca, 'sol', 'named-fomo-wallet', 500, NOW);
  withFomo(true, () => {
    const signals = assembleSignals(NOW, true);
    const signal = signals.find((row) => row.ca === ca && row.chain === 'sol');
    assert.ok(signal);
    assert.deepEqual(signal.trackedWallets.map((wallet) => wallet.name), [lookalike]);
    assert.deepEqual(signal.fomoUsers.map((member) => member.handle), ['@FRANKDEGODS']);
    assert.equal(signal.trackedInflow, 120);
    assert.equal(signal.trackedHolding, 2500 / 1e9 * 100);
    assert.equal(totalBalanceUsd(signal.trackedWallets, signal.fomoUsers), 2.5);
    assert.deepEqual(signals.find((row) => row.ca === otherCa)?.trackedWallets.map((wallet) => wallet.name), [name]);
    assert.deepEqual(signals.find((row) => row.ca === ca && row.chain === 'base')?.trackedWallets.map((wallet) => wallet.name), [name]);
    assert.deepEqual(trackedWalletStats(ca, 'sol', NOW).map((wallet) => wallet.name), [name, lookalike]);
  });
  withFomo(false, () => {
    const signal = assembleSignals(NOW, true).find((row) => row.ca === ca && row.chain === 'sol');
    assert.deepEqual(signal?.trackedWallets.map((wallet) => wallet.name), [name, lookalike]);
    assert.equal(signal?.trackedInflow, 30);
    assert.equal(signal?.trackedHolding, 3000 / 1e9 * 100);
  });
});

test('all maintained native names resolve to their configured FOMO handles', () => {
  const mappings = [
    ['midcurver | ăn 1M con AI', 'midcurver'],
    ['Remus |. SPED', 'remusofmars'],
    ['insentos | Grand', 'insentos'],
    ['Frank Degod', 'frankdegods'],
    ['1aboc | conviction', '1aboc'],
    ['Bluntz', 'bluntz_capital'],
    ['Bull_Path | conviction', 'Bull_Path'],
    ['PoorGoat | conviction', 'PoorGoat_'],
    ['boosteryting | conviction', 'boosteryting'],
    ['Đại ca Aurelius0121', 'Aurelius0121'],
    ['DumbCrayonEater', 'DumbCrayonEater'],
    ['Quanterty | Grand', 'Quanterty'],
    ['ResellCalendar | SPED', 'ResellCalendar'],
    ['Rowdy | Fantom Troupe', 'Rowdy'],
    ['cryptoolin', 'cryptoolin'],
    ['NastyxMINH', 'MINHxDYNASTY'],
    ['cryptoman', 'CryptoTalkMan'],
    ['UPNEXT', 'UPNEXT'],
    ['theveeman | Dabal', 'theveeman'],
    ['The SOLstic| CookHouse', 'The__Solstice'],
    ['navi', 'navi9000x'],
    ['ether_monk | CookHouse', 'ether_monk'],
  ] as const;
  const ca = 'all-native-name-mappings';
  insertTrackedCa({ address: ca, chain: 'sol', note: '', entryUsd: 200 });
  upsertTokenInfo({ ca, chain: 'sol', price: 0.001, holders: 10, volume24h: 5000,
    buyVol24h: 3000, sellVol24h: 2000, marketCap: 1e6, liquidity: 5e4,
    supply: 1e9, freshCount: 1, top10Rate: 0.2 });
  for (const [index, [name, handle]] of mappings.entries()) {
    const wallet = insertWallet({ address: `mapping-wallet-${index}`, name, tags: [], chain: 'sol', source: 'manual' });
    insertTrades(wallet.id, [{ tx: `mapping-native-buy-${index}`, ca, chain: 'sol', side: 'buy',
      amountUsd: 10, price: 0.001, ts: NOW - 1000 - index }], 'watch');
    replaceWalletBalances(wallet.id, 'sol', [{ ca, amount: 1000 }]);
    const user = insertFomoUser({ handle });
    insertFomoTrade({ fomo_user_id: user.id, event_id: `mapping-fomo-buy-${index}`, ca, chain: 'sol',
      type: 'buy', trade_usd: 10, ts: NOW - 2000 - index });
  }
  withFomo(true, () => {
    const signal = assembleSignals(NOW, true).find((row) => row.ca === ca && row.chain === 'sol');
    assert.ok(signal);
    assert.deepEqual(signal.trackedWallets, []);
    assert.deepEqual(new Set(signal.fomoUsers.map((user) => user.handle.toLowerCase())),
      new Set(mappings.map(([, handle]) => handle.toLowerCase())));
    assert.equal(signal.trackedInflow, mappings.length * 10);
  });
});
