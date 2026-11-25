import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstDueMissingDashboardMetric } from '../src/dashboard-fill.js';
import type { MetricKind } from '../src/providers/provider.js';

const missing = { essential: true, volume: true, gini: true } as const;

function dueMap(due: readonly MetricKind[]): (kind: MetricKind) => boolean {
  return (kind) => due.includes(kind);
}

test('a cooling-down essential metric does not block another due missing dashboard metric', () => {
  assert.equal(firstDueMissingDashboardMetric(missing, dueMap(['volume', 'gini'])), 'volume');
});

test('missing dashboard metrics retain priority among the kinds that are due', () => {
  assert.equal(firstDueMissingDashboardMetric(missing, dueMap(['essential', 'volume', 'gini'])), 'essential');
  assert.equal(firstDueMissingDashboardMetric(missing, dueMap(['gini'])), 'gini');
  assert.equal(firstDueMissingDashboardMetric(missing, dueMap([])), null);
});
