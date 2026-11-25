import type { MetricKind } from './providers/provider.js';

const DASHBOARD_FILL_PRIORITY: readonly MetricKind[] = ['essential', 'volume', 'gini'];

export function firstDueMissingDashboardMetric(
  missing: Readonly<Record<MetricKind, boolean>>,
  isDue: (kind: MetricKind) => boolean,
): MetricKind | null {
  for (const kind of DASHBOARD_FILL_PRIORITY) {
    if (!missing[kind]) continue;
    if (!isDue(kind)) continue;
    return kind;
  }
  return null;
}
