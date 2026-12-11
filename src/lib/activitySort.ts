import type { Tier, TokenSignal } from '../types';

type ActivitySignal = Pick<TokenSignal, 'fomoUsers' | 'trackedActivityAt'>;
type ViewOrderSignal = ActivitySignal & Pick<TokenSignal, 'tier'>;

const TIER_RANK: Record<Tier, number> = { 'S+': 0, S: 1, 'A+': 2, A: 3, 'B+': 4, B: 5, P: 6 };

function latestTrackedActivityAt(signal: ActivitySignal): number {
  let latest = signal.trackedActivityAt;
  for (const user of signal.fomoUsers) {
    if (user.lastTs > latest) latest = user.lastTs;
  }
  return latest;
}

export function compareTrackedActivity(a: ActivitySignal, b: ActivitySignal): number {
  return latestTrackedActivityAt(b) - latestTrackedActivityAt(a);
}

/** Matches server/src/signal-page.ts so keyed refreshes never pin older head rows above newer activity. */
export function compareSignalsByDefaultView(
  a: ViewOrderSignal,
  b: ViewOrderSignal,
  mode: 'dashboard' | 'rated',
  showFomo: boolean,
): number {
  if (mode === 'rated') {
    const ar = a.tier ? TIER_RANK[a.tier] : 99;
    const br = b.tier ? TIER_RANK[b.tier] : 99;
    if (ar !== br) return ar - br;
  }
  const ap = a.tier === 'P' ? 1 : 0;
  const bp = b.tier === 'P' ? 1 : 0;
  if (ap !== bp) return ap - bp;
  return showFomo ? compareTrackedActivity(a, b) : b.trackedActivityAt - a.trackedActivityAt;
}
