import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Gate } from '../../src/ratelimit/gate.js';

test('Gate: 429 with a reset header arms until reset+margin, and renews', () => {
  const g = new Gate({ statuses: [429], header: 'x-ratelimit-reset' });
  g.note(429, '1000', 0);
  assert.equal(g.until, 1_002_000);
  assert.equal(g.blocked(1_001_000), true);
  g.note(429, '1400', 0);
  assert.ok(g.until > 1_002_000, 'renewed');
});

test('Gate: a configured quota status closes for its cooldown', () => {
  const g = new Gate({ statuses: [429], statusesWithCooldown: [{ status: 403, cooldownMs: 600_000 }] });
  g.note(403, null, 5_000);
  assert.equal(g.until, 605_000);
  assert.equal(g.blocked(600_000), true);
  assert.equal(g.blocked(605_001), false);
});
test('Gate: missing, malformed, and stale reset headers use the fallback cooldown', () => {
  for (const header of [null, 'not-a-reset', '5']) {
    const g = new Gate({
      statuses: [429],
      header: 'x-ratelimit-reset',
      fallbackCooldownMs: 5_000,
    });
    g.note(429, header, 10_000);
    assert.equal(g.until, 15_000);
    assert.equal(g.blocked(14_999), true);
  }
});

test('Gate: an unlisted status is ignored', () => {
  const g = new Gate({ statuses: [429], header: 'x-ratelimit-reset' });
  g.note(500, '1000', 0);
  assert.equal(g.blocked(0), false);
});

test('Gate: a non-numeric reset header does not arm', () => {
  const g = new Gate({ statuses: [429], header: 'x-ratelimit-reset' });
  g.note(429, 'abc', 0);
  assert.equal(g.blocked(0), false);
});

test('Retry-After accepts HTTP-date, never shortens an existing gate, and ignores unusable delays', () => {
  const now = Date.parse('Mon, 01 Dec 2025 00:00:00 GMT');
  const gate = new Gate({ statuses: [429], header: 'retry-after' });
  for (const value of [null, '', 'bad header', '-1', '9'.repeat(40), new Date(now - 1_000).toUTCString()]) {
    gate.note(429, value, now);
    assert.equal(gate.blocked(now), false);
  }
  gate.note(429, new Date(now + 5_000).toUTCString(), now);
  gate.note(429, '1', now);
  assert.equal(gate.blocked(now + 4_999), true);
  assert.equal(gate.blocked(now + 5_000), false);
});
