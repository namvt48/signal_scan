import type { TokenSignal } from './signals.js';

export type SignalView = 'dashboard' | 'rated';

export interface SignalPageStats {
  /** Every tracked CA that assembleSignals returned (the "Tokens tracked" tile). */
  tracked: number;
  /** Rows the dashboard treats as active: score >= 1 or an explicit tier. */
  active: number;
  watch: number;
  /** 24h volume of the rows the unfiltered view renders. */
  volume24h: number;
  tiers: { s: number; a: number; b: number };
}

export interface SignalPageOptions {
  view: SignalView;
  allFactors: boolean;
  limit: number;
  offset: number;
  showFomo: boolean;
}

export interface SignalPage {
  rows: TokenSignal[];
  total: number;
  stats: SignalPageStats;
}

const TIER_RANK: Record<string, number> = { 'S+': 0, S: 1, 'A+': 2, A: 3, 'B+': 4, B: 5, P: 6 };

function activityAt(signal: TokenSignal, showFomo: boolean): number {
  let latest = signal.trackedActivityAt;
  if (showFomo) {
    for (const user of signal.fomoUsers) if (user.lastTs > latest) latest = user.lastTs;
  }
  return latest;
}

/** Same default ordering as SignalTable: Pass rows sink, then newest activity wins. */
function byActivity(a: TokenSignal, b: TokenSignal, showFomo: boolean): number {
  const ap = a.tier === 'P' ? 1 : 0;
  const bp = b.tier === 'P' ? 1 : 0;
  if (ap !== bp) return ap - bp;
  return activityAt(b, showFomo) - activityAt(a, showFomo);
}

/**
 * Slice the assembled list for the dashboard's infinite scroll. The view filter
 * and sort run on the FULL cached array, so every page is globally ordered and
 * page N+1 continues where page N stopped. Stats describe the full view, not
 * the slice, so the summary tiles stay correct while rows stream in.
 */
interface SignalPageData {
  rows: TokenSignal[];
  stats: SignalPageStats;
}

function signalPageData(signals: readonly TokenSignal[], options: SignalPageOptions): SignalPageData {
  const passing = signals.filter((signal) => signal.nansen.score >= 1 || signal.tier !== null);
  const rated = signals.filter((signal) => signal.tier !== null && signal.tier !== 'P');
  const tiers = {
    s: rated.filter((signal) => signal.tier === 'S+' || signal.tier === 'S').length,
    a: rated.filter((signal) => signal.tier === 'A+' || signal.tier === 'A').length,
    b: rated.filter((signal) => signal.tier === 'B+' || signal.tier === 'B').length,
  };

  const rows = options.view === 'rated'
    ? [...rated].sort((a, b) => {
      const ar = TIER_RANK[a.tier ?? ''] ?? 99;
      const br = TIER_RANK[b.tier ?? ''] ?? 99;
      return ar !== br ? ar - br : byActivity(a, b, options.showFomo);
    })
    : [...(options.allFactors ? signals : passing)].sort((a, b) => byActivity(a, b, options.showFomo));

  const volumeRows = options.view === 'rated' ? rated : options.allFactors ? signals : passing;
  return {
    rows,
    stats: {
      tracked: signals.length,
      active: passing.length,
      watch: signals.length - passing.length,
      volume24h: volumeRows.reduce((sum, signal) => sum + signal.volume24h, 0),
      tiers,
    },
  };
}

export function buildSignalPage(signals: readonly TokenSignal[], options: SignalPageOptions): SignalPage {
  const { rows, stats } = signalPageData(signals, options);
  return {
    rows: rows.slice(options.offset, options.offset + options.limit),
    total: rows.length,
    stats,
  };
}

export interface TargetSignalPage extends SignalPage {
  offset: number;
  targetIndex: number;
}

/** Return a bounded, globally sorted page centered on one row in the dashboard view. */
export function buildTargetSignalPage(
  signals: readonly TokenSignal[],
  options: SignalPageOptions,
  target: Pick<TokenSignal, 'ca' | 'chain'>,
): TargetSignalPage | null {
  const { rows, stats } = signalPageData(signals, options);
  const targetIndex = rows.findIndex((signal) => signal.ca === target.ca && signal.chain === target.chain);
  if (targetIndex < 0) return null;

  const maxOffset = Math.max(0, rows.length - options.limit);
  const offset = Math.max(0, Math.min(targetIndex - Math.floor(options.limit / 2), maxOffset));
  return {
    rows: rows.slice(offset, offset + options.limit),
    total: rows.length,
    stats,
    offset,
    targetIndex,
  };
}
