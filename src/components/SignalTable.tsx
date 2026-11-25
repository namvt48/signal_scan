import { startTransition, useEffect, useRef, useState, type CSSProperties, type MutableRefObject, type ReactNode } from 'react';
import { MagnifyingGlass, XLogo } from '@phosphor-icons/react';
import { dataStore, SIGNAL_PAGE_SIZE as PAGE_SIZE, type InitialSignalPage, type SignalPage, type SignalPageStats } from '../services/dataStore';
import { useAllFactors } from '../services/debugFlags';
import { CHAIN_LINKS } from '../chain';
import { SHOW_CLAN, SHOW_FOMO } from '../config';
import { RATED_TIERS, CHAINS, type CaSearchResult, type Chain, type FomoUserStat, type NansenThresholds, type Tier, type TokenSignal, type TrackedWalletStat } from '../types';
import { normalizeClan } from '../lib/clan';
import { ago, compact, fmtInt, formatTimestamp, pct, shortAddr, tokenAmount, usd } from '../lib/format';
import { sortTrackedWalletsByBalance, type WalletBalanceSort } from '../lib/walletSort';
import { freshPercentageInRange, holderCountClass, netInflowUsd, percentageInRange, totalBalanceUsd, trackedHoldingClass, trackedUsdClass, volume24hClass, volumeClass } from '../lib/signalMetrics';
import { compareTrackedActivity } from '../lib/activitySort';
import { TokenNote } from './TokenNote';
import { TokenDescriptionSummary } from './TokenDescriptionRow';
import { FreshWalletChart } from './FreshWalletChart';
import { T100Chart } from './T100Chart';
import { HolderCountChart } from './HolderCountChart';
import { MarketCapChart } from './MarketCapChart';
import { Chip, EmptyState, ErrorState, Modal, Pill, SkeletonRows, TableShell, Td, Th, TierBadge, TierSelect, TokenAvatar, walletNameClass } from './ui';
import { FocusedCaDetails } from './FocusedCaDetails';
import { ChainBadge } from './ChainBadge';
import { useAuth } from '../auth/use-auth';

// Shared chrome for the three Nansen columns: subtle tint + a rule at the group's edges.
const NS_HEAD = 'bg-lime-soft!';
const NS_CELL = 'bg-lime-soft/40';
const NS_START = 'border-l! border-l-line!';
const NS_END = 'border-r! border-r-line!';

/* Nansen cells: green + semibold means the factor passes — colour is the only cue now the dot is gone. */
function SetupValue({ value, pass }: { value: string; pass: boolean }) {
  return (
    <span
      className={`flex items-center justify-center font-mono text-[13px] tabular-nums ${
        pass ? 'font-semibold text-pos' : 'font-normal text-ink2'
      }`}
    >
      {value}
    </span>
  );
}
 

/** Shared column shares keep the tracked header, native rows, and FOMO rows aligned. */
const TRACKED_COLS: readonly string[] = SHOW_CLAN
  ? ['19%', '10%', '8%', '14%', '17%', '12%', '12%', '8%']
  : ['21%', '10%', '14%', '17%', '12%', '15%', '11%'];

const CHAIN_LABELS: Record<Chain, string> = {
  sol: 'Solana',
  base: 'Base',
  bsc: 'BSC',
  robinhood: 'Robinhood',
  eth: 'Ethereum',
};

/** FOMO lives inside the "Tracked by" column as a second stacked list, so the column count is unchanged. */
const FOMO_EXTRA = 0;
const PREVIEW_LIMIT = 5;
/** Keep ticker text readable beside its note button in both deployment variants. */
const TABLE_MIN_W = SHOW_FOMO ? 'min-w-[2436px]' : 'min-w-[2148px]';

/**
 * FOMO rows retain FOMO-user inflow/holding semantics. FOMO holding is the sum
 * of each user's position value ÷ CA market cap (not supply share). The FOMO
 * `Tracked in` count includes both matched FOMO users and native wallets that
 * traded this CA; their names remain separate in the breakdown so identities
 * are not conflated.
 */
const rowInflow = (s: TokenSignal): number | null => s.trackedInflow;
const rowHolding = (s: TokenSignal): number | undefined => s.trackedHolding ?? undefined;
const rowHoldingPartial = (_s: TokenSignal): boolean => false;
const rowTrackedIn = (s: TokenSignal): number =>
  SHOW_FOMO ? s.fomoUsers.length + s.trackedWallets.length : s.trackedWallets.length;

function walletBalanceLabel(wallet: { balUsd?: number; holdingPct?: number }, missingAsZero = false): string {
  const balance = wallet.balUsd !== undefined ? usd(wallet.balUsd) : missingAsZero ? usd(0) : '—';
  const share = wallet.holdingPct !== undefined && Number.isFinite(wallet.holdingPct)
    ? ` (${pct(wallet.holdingPct)})`
    : '';
  return `${balance}${share}`;
}

function tokenBalanceTooltip(amount?: number): string | undefined {
  const formatted = tokenAmount(amount);
  return formatted === undefined ? undefined : `Current token balance: ${formatted}`;
}

const VERSION_POLL_MS = 5_000;

/**
 * Native-wallet breakdown rows. `head` supports a standalone table; the inline
 * table shares its labels with the Tracked by header above.
 */
interface WalletTableProps {
  wallets: TrackedWalletStat[];
  chain: Chain;
  head?: boolean;
  balanceSort: WalletBalanceSort;
  onBalanceSort: () => void;
  limit?: number;
}

function WalletTable({ wallets, chain, head = false, balanceSort, onBalanceSort, limit }: WalletTableProps) {
  const sortedWallets = sortTrackedWalletsByBalance(wallets, balanceSort);
  const rows = limit === undefined ? sortedWallets : sortedWallets.slice(0, limit);
  const walletProfileBase = `https://gmgn.ai/${CHAIN_LINKS[chain].gmgnSlug}/address/`;
  return (
    <table className="w-full table-fixed border-collapse">
      <colgroup>
        {TRACKED_COLS.map((w, i) => (
          <col key={i} style={{ width: w }} />
        ))}
      </colgroup>
      {head && (
        <thead>
          <tr className="font-mono text-[9px] font-bold uppercase tracking-[0.03em] text-[#9AA79C]">
            <th className="pb-1 pr-2 text-left">Wallet</th>
            {SHOW_CLAN && <th className="pb-1 pr-2 text-left">Clan</th>}
            <th className="pb-1 pr-1 text-center">Rank</th>
            <th className="pb-1 pr-1 text-left">Group</th>
            <th className="whitespace-nowrap pb-1 pr-1 text-right">
              <button type="button" onClick={onBalanceSort} title="Sort native wallet balances within this CA" className="group cursor-pointer select-none">
                Bal <SortIcon dir={balanceSort} />
              </button>
            </th>
            <th className="pb-1 pr-2 text-right">Trades</th>
            <th className="pb-1 pr-2 text-right">Inflow</th>
            <th className="pb-1 pl-1 text-left">Age</th>
          </tr>
        </thead>
      )}
      <tbody>
        {rows.map((w) => (
          <tr key={w.address || w.name}>
            <td className="py-1 pr-2 text-[11px]">
              {w.address ? (
                <a
                  href={`${walletProfileBase}${encodeURIComponent(w.address)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`Open ${w.name} on GMGN`}
                  className="block truncate font-medium text-ink underline underline-offset-2 hover:text-pos"
                >
                  <span className={walletNameClass(w.tags)}>{w.name}</span>
                </a>
              ) : (
                <span className="block truncate font-medium text-ink" title={w.name}>
                  <span className={walletNameClass(w.tags)}>{w.name}</span>
                </span>
              )}
            </td>
            {SHOW_CLAN && (
              <td className="py-1 pr-3 text-[10.5px]">
                {normalizeClan(w.clan) ? (
                  <span className="block truncate font-mono text-ink2" title={normalizeClan(w.clan)}>
                    {normalizeClan(w.clan)}
                  </span>
                ) : (
                  <span className="text-muted">-</span>
                )}
              </td>
            )}
            <td className="py-1 pr-1 text-center font-mono text-[10px]">
              {w.rank ? (
                <span className="cohort-rank" data-rank={w.rank}>{w.rank}</span>
              ) : (
                <span className="text-muted">-</span>
              )}
            </td>
            <td className="py-1 pr-1 font-mono text-[9px]">
              {w.groups?.length ? (
                <span className="inline-flex gap-1 whitespace-nowrap" aria-label={w.groups.join(', ')}>
                  {w.groups.map((group) => (
                    <span key={group} className="cohort-group" title={group}>
                      {group.split('_', 1)[0]}
                    </span>
                  ))}
                </span>
              ) : (
                <span className="text-muted">-</span>
              )}
            </td>
            <td className="whitespace-nowrap py-1 pr-1 text-right font-mono text-[11px] tabular-nums text-ink2">
              <span className={trackedUsdClass(w.balUsd)} title={tokenBalanceTooltip(w.holdingAmount)}>{walletBalanceLabel(w)}</span>
            </td>
            <td className="py-1 pr-2 text-right font-mono text-[11px] tabular-nums">
              <span className="font-semibold text-pos">{w.buys}</span>
              <span className="text-muted">/</span>
              <span className="font-semibold text-neg">{w.sells}</span>
            </td>
            <td className={`py-1 pr-2 text-right font-mono text-[11px] font-medium tabular-nums ${
              w.inflow === null ? 'text-muted' : w.inflow >= 0 ? 'text-pos' : 'text-neg'
            }`}>
              <span
                className={volumeClass(w.inflow ?? undefined, 'inflow')}
                title={w.inflowEstimated
                  ? w.inflow === null
                    ? 'Some trades have estimated historical prices; other trade amounts are still unresolved.'
                    : 'Approximate USD estimate from historical quote-token OHLCV; not the exact execution value.'
                  : undefined}
              >
                {w.inflow === null ? '—' : `${w.inflowEstimated ? '≈' : ''}${usd(w.inflow)}`}
              </span>
            </td>
            <td className="whitespace-nowrap py-1 pl-1 text-[10.5px] text-muted">{ago(w.lastTs)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/*
 * FOMO breakdown rows reuse the native-wallet column order and widths.
 * Inflow is the 24h buy spend minus 24h sell proceeds; incomplete totals stay unknown.
 */
interface FomoTableProps {
  users: FomoUserStat[];
  head?: boolean;
  limit?: number;
}

function FomoTable({ users, head = false, limit }: FomoTableProps) {
  const sortedRows = [...users].sort((a, b) => b.lastTs - a.lastTs);
  const rows = limit === undefined ? sortedRows : sortedRows.slice(0, limit);
  return (
    <table className="w-full table-fixed border-collapse">
      <colgroup>
        {TRACKED_COLS.map((w, i) => (
          <col key={i} style={{ width: w }} />
        ))}
      </colgroup>
      {head && (
        <thead>
          <tr className="font-mono text-[9px] font-bold uppercase tracking-[0.03em] text-[#9AA79C]">
            <th className="pb-1 pr-2 text-left">User</th>
            {SHOW_CLAN && <th className="pb-1 pr-2 text-left">Clan</th>}
            <th className="pb-1 pr-1 text-center">Rank</th>
            <th className="pb-1 pr-1 text-left">Group</th>
            <th className="whitespace-nowrap pb-1 pr-1 text-right">Bal</th>
            <th className="pb-1 pr-2 text-right">Trades</th>
            <th className="pb-1 pr-2 text-right">Inflow</th>
            <th className="pb-1 pl-1 text-left">Age</th>
          </tr>
        </thead>
      )}
      <tbody>
        {rows.map((u) => {
          const inflow = netInflowUsd(u.buyUsd, u.sellUsd);
          return (
            <tr key={u.handle}>
              <td className="py-1 pr-3 text-[11px]">
                <span className={`block truncate font-medium text-ink ${walletNameClass(u.tags)}`} title={u.name || u.handle}>
                  {u.handle}
                </span>
              </td>
              {SHOW_CLAN && (
                <td className="py-1 pr-3 text-[10.5px]">
                  {normalizeClan(u.clan) ? (
                    <span className="block truncate font-mono text-ink2" title={normalizeClan(u.clan)}>
                      {normalizeClan(u.clan)}
                    </span>
                  ) : (
                    <span className="text-muted">-</span>
                  )}
                </td>
              )}
              <td className="py-1 pr-1 text-center font-mono text-[10px]">
                <span className="text-muted">-</span>
              </td>
              <td className="py-1 pr-1 font-mono text-[9px]">
                <span className="text-muted">-</span>
              </td>
              <td className="whitespace-nowrap py-1 pr-1 text-right font-mono text-[11px] tabular-nums text-ink2" title="Current position value; parenthesized percentage is position value ÷ CA market cap">
                <span className={trackedUsdClass(u.balUsd)} title={tokenBalanceTooltip(u.holdingAmount)}>{walletBalanceLabel(u, true)}</span>
              </td>
              <td className="py-1 pr-2 text-right font-mono text-[11px] tabular-nums">
                <span className="font-semibold text-pos">{u.buys}</span>
                <span className="text-muted">/</span>
                <span className="font-semibold text-neg">{u.sells}</span>
              </td>
              <td
                className={`py-1 pr-2 text-right font-mono text-[11px] font-medium tabular-nums ${
                  inflow === null ? 'text-muted' : inflow >= 0 ? 'text-pos' : 'text-neg'
                }`}
                title="24h buy spend minus sell proceeds; — when either total is incomplete"
              >
                <span className={volumeClass(inflow ?? undefined, 'inflow')}>
                  {inflow === null ? '—' : usd(inflow)}
                </span>
              </td>
              <td className="whitespace-nowrap py-1 pl-1 text-[10.5px] text-muted">{ago(u.lastTs)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function BreakdownButton({ label, count, onClick }: { label: string; count: number; onClick: () => void }) {
  if (count <= PREVIEW_LIMIT) return null;
  return (
    <button type="button" onClick={onClick} aria-haspopup="dialog" className="mt-0.5 font-mono text-[10px] font-semibold text-pos hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-active">
      View all {count} {label}
    </button>
  );
}

/*
 * CA cell: GMGN address link, the token's X account, and a CA search on X. The X button
 * links ONLY to the token's X account and renders as a disabled non-link (never a search)
 * when `xHandle` is unknown; the magnifier always searches the CA on X.
 */
function CaCell({ ca, chain, xHandle }: { ca: string; chain: Chain; xHandle?: string }) {
  const searchUrl = `https://x.com/search?q=${encodeURIComponent(ca)}`;
  const iconCls =
    'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-surface2 hover:text-pos';
  return (
    <div className="flex w-full items-center justify-center gap-1.5">
      <a
        href={`https://gmgn.ai/${CHAIN_LINKS[chain].gmgnSlug}/token/${ca}`}
        target="_blank"
        rel="noopener noreferrer"
        title={`Open ${ca} on GMGN`}
        aria-label={`Open contract address ${ca} on GMGN`}
        className="min-w-0 truncate font-mono text-[11.5px] text-ink transition-colors hover:text-pos"
      >
        {shortAddr(ca)}
      </a>
      {xHandle ? (
        <a
          href={`https://x.com/${xHandle}`}
          target="_blank"
          rel="noopener noreferrer"
          title={`Open @${xHandle} on X`}
          aria-label={`Open @${xHandle} on X`}
          className={iconCls}
        >
          <XLogo size={11} weight="bold" />
        </a>
      ) : (
        <span
          aria-disabled="true"
          title="No X account on record"
          className="inline-flex h-5 w-5 shrink-0 cursor-not-allowed items-center justify-center rounded text-muted opacity-40"
        >
          <XLogo size={11} weight="bold" />
        </span>
      )}
      <a
        href={searchUrl}
        target="_blank"
        rel="noopener noreferrer"
        title="Search this CA on X"
        aria-label="Search this contract address on X"
        className={iconCls}
      >
        <MagnifyingGlass size={11} weight="bold" />
      </a>
    </div>
  );
}

/* Reference .hero: giant headline left, lime coin right. */
function Hero({ count }: { count: number }) {
  return (
    <section className="mb-[34px] mt-2 grid items-center gap-6 grid-cols-[1.1fr_0.9fr] max-[820px]:grid-cols-1">
      <div>
        <h1 className="font-display text-[clamp(28px,3.6vw,42px)] font-extrabold leading-[1.12] tracking-[-0.01em] text-ink">
          Studying
          <br />
          attention before
          <br />
          it becomes <span className="text-neg">price</span>
        </h1>
        <p className="mt-4 max-w-[440px] text-[14.5px] leading-[1.5] text-ink2">
          Top <b className="font-bold text-ink">{count} tokens</b> ranked by {SHOW_FOMO ? 'latest FOMO-user trade in the 24h stats window' : 'latest tracked wallet activity'}.
        </p>
      </div>
      <div className="relative flex h-[220px] items-center justify-center">
        <div
          className="flex h-[190px] w-[190px] flex-col items-center justify-center rounded-full text-center text-white shadow-[0_18px_40px_rgba(62,125,82,0.35),inset_0_0_0_6px_rgba(255,255,255,0.08)]"
          style={{ background: 'radial-gradient(circle at 35% 30%, #D7FA4B, #3E7D52 55%, #17211B 100%)' }}
        >
          <span className="text-[19px] font-extrabold leading-none tracking-[-0.01em]">⌁ SCAN</span>
          <span className="mt-1 text-[8.5px] tracking-[0.15em] opacity-85">SMART MONEY SIGNAL</span>
        </div>
        <span className="absolute right-[-4px] top-1.5 animate-pulse rotate-[6deg] rounded-full border-[1.5px] border-neg bg-white px-2.5 py-[5px] font-mono text-[11px] font-semibold text-neg">
          live feed
        </span>
      </div>
    </section>
  );
}

/* Rated tab: tier rank order (S+ → B) — the Rated table always sorts by this, never by column. */
const TIER_RANK: Record<Tier, number> = { 'S+': 0, S: 1, 'A+': 2, A: 3, 'B+': 4, B: 5, P: 6 };

/** Count of tokens in a tier group ('s' = S+/S, 'a' = A+/A, 'b' = B+/B). */
const tieredCount = (list: TokenSignal[], g: 's' | 'a' | 'b') =>
  list.filter((s) =>
    g === 's' ? s.tier === 'S+' || s.tier === 'S' : g === 'a' ? s.tier === 'A+' || s.tier === 'A' : s.tier === 'B+' || s.tier === 'B',
  ).length;

/* Rated-tab hero: same layout grammar as Hero, star medallion instead of the lime coin. */
function RatedHero() {
  return (
    <section className="mb-[34px] mt-2 grid items-center gap-6 grid-cols-[1.1fr_0.9fr] max-[820px]:grid-cols-1">
      <div>
        <h1 className="font-display text-[clamp(28px,3.6vw,42px)] font-extrabold leading-[1.12] tracking-[-0.01em] text-ink">
          The plays you've<br />tiered <span className="hero-accent">yourself</span>
        </h1>
        <p className="mt-4 max-w-[440px] text-[14.5px] leading-[1.5] text-ink2">
          Filtered live from the Dashboard by the <b className="font-bold text-ink">Tier</b> you assign each token — change a tier on the Dashboard tab and this list updates.
        </p>
      </div>
      <div className="relative flex h-[220px] items-center justify-center">
        <div className="scan-badge">
          <div className="bolt">⭐ RATED</div>
          <div className="sub">YOUR OWN CALLS</div>
        </div>
      </div>
    </section>
  );
}

/* Reference .stat-row: four rounded tiles; hi = dark/active, watch = warn number. */
type StatCell = { label: string; value: string; variant?: 'hi' | 'watch'; numStyle?: CSSProperties };

function StatRow({ cells }: { cells: StatCell[] }) {
  return (
    <div className="stat-row">
      {cells.map((c) => (
        <div key={c.label} className={`stat-tile${c.variant ? ` ${c.variant}` : ''}`}>
          <div className="lbl">{c.label}</div>
          <div className="num" style={c.numStyle}>
            {c.value}
          </div>
        </div>
      ))}
    </div>
  );
}

function ScanFooter() {
  return (
    <footer className="relative mt-4 flex items-end justify-between overflow-hidden px-1 pb-2 pt-6">
      <div aria-hidden className="absolute bottom-[-32px] right-[-32px] h-40 w-40 bg-lime opacity-90 [clip-path:polygon(100%_0,100%_100%,0_100%)]" />
      <div className="relative font-mono text-[10.5px] leading-[1.6] tracking-[0.04em] text-muted">
        DATA POWERED BY
        <br />
        <b className="text-ink">SIGNAL_SCAN ENGINE</b>
      </div>
      <div className="relative text-right font-mono text-[10.5px] leading-[1.6] text-muted">
        MORE SIGNAL.
        <br />
        LESS NOISE.
        <br />
        SCAN ON.
      </div>
    </footer>
  );
}

const HL_HEAD = 'text-center!';
/**
 * Centered header cell. Th's px-5 + nowrap left this column's content box (143.7px at
 * a 1950px table, 110px once the table is pinned to min-w-[1500px]) NARROWER than its
 * own label, so the label overflowed right and text-center stopped centering it —
 * "Tracked Holding" sat 6.1px to the right of its column. px-3 gives the label room;
 * whitespace-normal lets it wrap instead of overflow at min-w. The sort caret rides in the gutter that frees up.
 */
const C_HEAD = `${HL_HEAD} px-3! whitespace-normal!`;

type SortKey = 'holders' | 'trackedIn' | 'trackedInflow' | 'totalBalance' | 'trackedHolding' | 'volume1h' | 'volume24h' | 't100' | 'lf' | 'fresh' | 'mc';
/** null = default newest activity on A / newest social or native trade on B — no column armed. */
type SortState = { key: SortKey; dir: 'asc' | 'desc' } | null;

/** Nansen-setup factors the dashboard filter bar ANDs together. */
type NansenFactor = 't100' | 'lf' | 'fresh';

const SORT_LABEL: Record<SortKey, string> = {
  holders: 'holder count',
  trackedIn: 'Tracked in',
  trackedInflow: 'tracked inflow',
  totalBalance: 'total balance',
  trackedHolding: 'tracked holding',
  volume1h: '1H volume',
  volume24h: '24H volume',
  t100: 'Top100 multiple',
  lf: 'low float',
  fresh: 'fresh wallet %',
  mc: 'market cap',
};

interface SortIconProps {
  dir: WalletBalanceSort;
}

function SortIcon({ dir }: SortIconProps) {
  return (
    <span className={`text-[11px] font-semibold ${dir === null ? 'text-muted' : 'text-pos'} group-hover:text-ink2`}>
      {dir === 'asc' ? '▲' : dir === 'desc' ? '▼' : '↕'}
    </span>
  );
}

/** MC header hint: the band in force, or whichever single edge is armed. */
function mcBand(t: NansenThresholds): string {
  if (t.minMc > 0 && t.maxMc > 0) return `${usd(t.minMc)}–${usd(t.maxMc)}`;
  return t.minMc > 0 ? `≥ ${usd(t.minMc)}` : `≤ ${usd(t.maxMc)}`;
}

function holderBand({ minHolders, maxHolders }: NansenThresholds): string | undefined {
  if (minHolders > 0) {
    return maxHolders > 0 ? `${fmtInt(minHolders)}–${fmtInt(maxHolders)}` : `≥ ${fmtInt(minHolders)}`;
  }
  return maxHolders > 0 ? `≤ ${fmtInt(maxHolders)}` : undefined;
}

/** Header cell that sorts on click: the whole label is the hit target, the caret its state. */
function SortTh({
  label,
  col,
  sort,
  onSort,
  className,
  subLabel,
}: {
  label: string;
  col: SortKey;
  sort: SortState;
  /* Required-but-undefined so the skeleton can omit it without exactOptionalPropertyTypes friction. */
  onSort: ((key: SortKey) => void) | undefined;
  className: string;
  subLabel?: ReactNode | undefined;
}) {
  const dir = sort?.key === col ? sort.dir : null;
  return (
    <Th className={className}>
      <button type="button" onClick={() => onSort?.(col)} title={`Sort by ${SORT_LABEL[col]}`} className="group block w-full cursor-pointer select-none">
        <span className="inline-flex items-center gap-1">
          {label}
          <SortIcon dir={dir} />
        </span>
        {subLabel}
      </button>
    </Th>
  );
}

function SignalHead({
  thresholds,
  sort = null,
  onSort,
  allFactors = false,
  walletBalanceSort = null,
  onWalletBalanceSort,
}: {
  thresholds?: NansenThresholds | null;
  sort?: SortState;
  onSort?: (key: SortKey) => void;
  /* Debug-only: the STT column renders only while the allFactors flag is on. */
  allFactors?: boolean;
  walletBalanceSort?: WalletBalanceSort;
  onWalletBalanceSort?: () => void;
}) {
  const holderLabel = thresholds ? holderBand(thresholds) : undefined;
  return (
    <tr>
      {allFactors && <Th className="w-10 text-center!">STT</Th>}
      <Th className="w-20 px-2.5! text-center!">{null}</Th>
      <Th className="signal-ticker-col">Ticker</Th>
      <Th className="signal-tier-col w-16 text-center!">Tier</Th>
      <SortTh
        label="MC"
        col="mc"
        sort={sort}
        onSort={onSort}
        className="signal-mc-col w-24 text-center! px-3! whitespace-normal!"
        subLabel={
          thresholds && (thresholds.minMc > 0 || thresholds.maxMc > 0) ? (
            <span className="mt-1 block font-mono text-[10px] font-medium text-muted">{mcBand(thresholds)}</span>
          ) : undefined
        }
      />
      <Th className="signal-ca-col w-40 text-center!">CA</Th>
      <Th
        className={`signal-tracked-col ${SHOW_FOMO ? 'w-[768px]' : 'w-[480px]'} text-center!`}
        title={SHOW_FOMO
          ? 'Native wallet and FOMO user activity. FOMO inflow is 24h buy spend minus 24h sell proceeds.'
          : undefined}
      >
        <span className="block font-mono text-[10px] font-bold tracking-[0.03em] text-muted uppercase">Tracked by</span>
        <span
          className="mt-1 grid font-mono text-[10px] font-medium text-muted"
          style={{ gridTemplateColumns: TRACKED_COLS.join(' ') }}
        >
          <span className="text-left">{SHOW_FOMO ? 'Wallet / User' : 'Wallet'}</span>
          {SHOW_CLAN && <span className="text-left">Clan</span>}
          <span className="pr-1 text-center">Rank</span>
          <span className="pr-1 text-left">Group</span>
          <button
            type="button"
            onClick={onWalletBalanceSort}
            title="Sort native wallet balances within each CA; FOMO users remain newest-trade first"
            className="group cursor-pointer select-none whitespace-nowrap pr-1 text-right"
          >
            Bal <SortIcon dir={walletBalanceSort} />
          </button>
          <span className="pr-2 text-right">Trades</span>
          <span className="pr-2 text-right">Inflow</span>
          <span className="pl-1 text-left">Age</span>
        </span>
      </Th>
      <SortTh label="Tracked in" col="trackedIn" sort={sort} onSort={onSort} className="w-16 text-center!" />
      <SortTh
        label="Top100"
        col="t100"
        sort={sort}
        onSort={onSort}
        className={`w-20 ${C_HEAD} ${NS_HEAD} ${NS_START}`}
        subLabel={thresholds ? <span className="mt-1 block font-mono text-[10px] font-medium text-muted">≥ {thresholds.t100MinMultiple}</span> : undefined}
      />
      <SortTh
        label="Low Float"
        col="lf"
        sort={sort}
        onSort={onSort}
        className={`w-20 ${C_HEAD} ${NS_HEAD}`}
        subLabel={
          thresholds ? (
            <span className="mt-1 block font-mono text-[10px] font-medium text-muted">
              {compact(thresholds.lfMin)}–{compact(thresholds.lfMax)}
            </span>
          ) : undefined
        }
      />
      <SortTh
        label="Fresh"
        col="fresh"
        sort={sort}
        onSort={onSort}
        className={`w-20 ${C_HEAD} ${NS_HEAD} ${NS_END}`}
      />
      <SortTh
        label="Holder"
        col="holders"
        sort={sort}
        onSort={onSort}
        className={`w-20 ${C_HEAD}`}
        subLabel={holderLabel ? <span className="mt-1 block font-mono text-[10px] font-medium text-muted">{holderLabel}</span> : undefined}
      />
      <SortTh label="Tracked Inflow" col="trackedInflow" sort={sort} onSort={onSort} className={`w-24 ${C_HEAD}`} />
      <SortTh label="Total balance" col="totalBalance" sort={sort} onSort={onSort} className={`w-28 ${C_HEAD}`} />
      <SortTh label="Tracked Holding" col="trackedHolding" sort={sort} onSort={onSort} className={`w-24 ${C_HEAD}`} />
      <SortTh label="1H Volume" col="volume1h" sort={sort} onSort={onSort} className={`w-24 ${C_HEAD}`} />
      <SortTh label="24H Volume" col="volume24h" sort={sort} onSort={onSort} className={`w-24 ${C_HEAD}`} />
    </tr>
  );
}

export default function SignalTable({
  refreshKey,
  mode = 'dashboard',
  active = true,
  initialPage,
  thresholdRefresh,
  onThresholdRefresh,
  onTierChange: notifyTierChange,
  focusCa,
  revealTarget,
  onRevealMiss,
  onRevealComplete,
  onRevealError,
}: {
  refreshKey?: number;
  mode?: 'dashboard' | 'rated';
  active?: boolean;
  initialPage?: MutableRefObject<InitialSignalPage | null | undefined>;
  thresholdRefresh?: NansenThresholds;
  onThresholdRefresh?: (values: NansenThresholds, error?: string) => void;
  /** Called after a tier PUT settles so a sibling (kept-alive, possibly hidden) table refetches. */
  onTierChange?: () => void;
  focusCa?: Pick<CaSearchResult, 'address' | 'chain'>;
  revealTarget?: CaSearchResult & { requestId: number };
  onRevealMiss?: (target: CaSearchResult & { requestId: number }) => void;
  onRevealComplete?: (target: CaSearchResult & { requestId: number }) => void;
  onRevealError?: (target: CaSearchResult & { requestId: number }) => void;
}) {
  const [signals, setSignals] = useState<TokenSignal[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pageStats, setPageStats] = useState<SignalPageStats | null>(null);
  const [pageTotal, setPageTotal] = useState<number | null>(null);
  const [pageOffset, setPageOffset] = useState(0);
  const [targetPageLoaded, setTargetPageLoaded] = useState(false);
  const [targetPageAnchor, setTargetPageAnchor] = useState<(CaSearchResult & { requestId: number }) | null>(null);
  const [highlightedTargetId, setHighlightedTargetId] = useState<number | null>(null);
  const revealRowRef = useRef<HTMLTableRowElement | null>(null);
  const handledRevealIdRef = useRef<number | null>(null);
  const loadedRows = useRef<TokenSignal[] | null>(null);
  const rowBudget = useRef(PAGE_SIZE);
  const snapshotVersion = useRef<string | undefined>(undefined);
  const loadMoreRef = useRef<(() => void) | null>(null);
  const sentinelRef = useRef<HTMLTableRowElement | null>(null);
  const [descriptionRefreshKey, setDescriptionRefreshKey] = useState(0);
  const queryKeyRef = useRef<string | null>(null);
  const refreshKeyRef = useRef<number | undefined>(undefined);
  const appliedThresholdRefresh = useRef<NansenThresholds>();
  const allFactors = useAllFactors();
  // Tier edits are admin-only (server also enforces); viewers see a read-only badge.
  const { role } = useAuth();
  const isAdmin = role === 'admin';
  const [thresholds, setThresholds] = useState<NansenThresholds | null>(null);
  const [walletBalanceSort, setWalletBalanceSort] = useState<WalletBalanceSort>(null);
  const [sort, setSort] = useState<SortState>(null);
  const [tierError, setTierError] = useState<string | null>(null);
  const [nansenFilter, setNansenFilter] = useState<Set<NansenFactor>>(new Set());
  const [chainFilter, setChainFilter] = useState<Chain | ''>('');
  const [holdingOnly, setHoldingOnly] = useState(false);
  const [mcMin, setMcMin] = useState('');
  const [mcMax, setMcMax] = useState('');
  const [freshMin, setFreshMin] = useState('');
  const [freshMax, setFreshMax] = useState('');
  const [holdingMin, setHoldingMin] = useState('');
  const [holdingMax, setHoldingMax] = useState('');
  const [rankFilter, setRankFilter] = useState<Set<Tier>>(new Set(RATED_TIERS));
  const [breakdown, setBreakdown] = useState<{ kind: 'wallets' | 'fomo'; signal: TokenSignal } | null>(null);
  const toggleWalletBalanceSort = () => setWalletBalanceSort((current) => current === 'desc' ? 'asc' : 'desc');
  const fullView = sort !== null || chainFilter !== '' || holdingOnly ||
    [mcMin, mcMax, freshMin, freshMax, holdingMin, holdingMax].some((value) => value.trim() !== '') ||
    nansenFilter.size > 0 || (mode === 'rated' && rankFilter.size < RATED_TIERS.length);
  
  useEffect(() => {
    if (!revealTarget) return;
    setSort(null);
    setNansenFilter(new Set());
    setChainFilter('');
    setHoldingOnly(false);
    setMcMin('');
    setMcMax('');
    setFreshMin('');
    setFreshMax('');
    setHoldingMin('');
    setHoldingMax('');
    setRankFilter(new Set(RATED_TIERS));
    setWalletBalanceSort(null);
    setBreakdown(null);
    setTierError(null);
  }, [revealTarget?.requestId]);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let loading = false;
    const factors = allFactors;
    let controller: AbortController | null = null;
    if (focusCa) {
      controller = new AbortController();
      dataStore
        .getCaDashboardSignal(focusCa.address, focusCa.chain, controller.signal)
        .then((row) => {
          if (!alive) return;
          setSignals(row ? [row] : []);
          setPageTotal(row ? 1 : 0);
          setPageStats(null);
          if (row) setDescriptionRefreshKey((revision) => revision + 1);
        })
        .catch((e: unknown) => {
          if (alive && !(e instanceof DOMException && e.name === 'AbortError')) {
            setError(e instanceof Error ? e.message : String(e));
          }
        });
      return () => {
        alive = false;
        controller?.abort();
      };
    }
    const queryKey = `${mode}:${factors}:${fullView}`;
    const queryChanged = queryKeyRef.current !== queryKey;
    const forceRefresh = queryChanged || refreshKeyRef.current !== refreshKey;
    queryKeyRef.current = queryKey;
    refreshKeyRef.current = refreshKey;
    if (queryChanged) {
      loadedRows.current = null;
      rowBudget.current = PAGE_SIZE;
      snapshotVersion.current = undefined;
      setPageOffset(0);
      if (!revealTarget) setTargetPageAnchor(null);
    }
    const applyPage = (page: SignalPage, rows = page.rows, background = false) => {
      loadedRows.current = rows;
      snapshotVersion.current = page.version;
      const renderPage = () => {
        setSignals(rows);
        setPageStats(page.stats);
        setPageTotal(page.total);
        setDescriptionRefreshKey((revision) => revision + 1);
      };
      if (background) startTransition(renderPage);
      else renderPage();
    };
    const loadSettings = () => {
      void dataStore.getSettings().then((settings) => {
        if (alive) setThresholds(settings.values);
      }).catch(() => { /* Display toggle only; retain the last value. */ });
    };
    if (revealTarget && handledRevealIdRef.current !== revealTarget.requestId) {
      controller = new AbortController();
      setError(null);
      setTargetPageLoaded(false);
      dataStore
        .getDashboardCaPage(revealTarget.address, revealTarget.chain, PAGE_SIZE, controller.signal)
        .then((page) => {
          if (!alive) return;
          if (!page) {
            if (onRevealMiss) onRevealMiss(revealTarget);
            else setError('This CA is not available in the dashboard inventory.');
            return;
          }
          handledRevealIdRef.current = revealTarget.requestId;
          rowBudget.current = PAGE_SIZE;
          setPageOffset(page.offset);
          applyPage(page);
          setTargetPageAnchor(revealTarget);
          setTargetPageLoaded(true);
          setHighlightedTargetId(revealTarget.requestId);
          loadSettings();
        })
        .catch((e: unknown) => {
          if (alive && !(e instanceof DOMException && e.name === 'AbortError')) {
            setError(e instanceof Error ? e.message : String(e));
            onRevealError?.(revealTarget);
          }
        });
      return () => {
        alive = false;
        controller?.abort();
      };
    }
    const offset = !queryChanged && targetPageAnchor && !fullView ? pageOffset : 0;
    let appendQueued = false;
    const load = async (force = false, append = 0) => {
      if (!alive || document.visibilityState !== 'visible') return;
      if (loading) {
        appendQueued ||= append > 0;
        return;
      }
      const current = loadedRows.current;
      const pendingThresholds = thresholdRefresh !== appliedThresholdRefresh.current ? thresholdRefresh : undefined;
      force ||= pendingThresholds !== undefined;
      const prefetch = !current && !fullView && initialPage?.current?.allFactors === factors
        ? initialPage.current
        : null;
      loading = true;
      const requestController = prefetch?.controller ?? new AbortController();
      controller = prefetch ? null : requestController;
      const { signal } = requestController;
      try {
        if (!force && append === 0 && current) {
          const version = await dataStore.getSignalVersion(factors, signal);
          if (!alive || (version !== undefined && version === snapshotVersion.current)) return;
        }
        if (fullView || !current) {
          const page = await (prefetch?.request ??
            dataStore.listSignalsPage(mode, factors, 0, fullView ? 'all' : PAGE_SIZE, signal));
          if (!alive) return;
          applyPage(page, page.rows, current !== null && !force);
        } else {
          const keys = current.map((row) => `${row.chain}:${row.ca}`);
          const page = await dataStore.selectSignals({ view: mode, allFactors: factors, keys, offset, append }, signal);
          if (!alive) return;
          // Activity can move an existing signal into the head. Only pagination grows the window.
          if (page.next.length > 0) rowBudget.current += append;
          const rows = page.head.concat(page.rows, page.next);
          if (rows.length > rowBudget.current) rows.length = rowBudget.current;
          applyPage(page, rows, !force && append === 0);
        }
        if (pendingThresholds) {
          appliedThresholdRefresh.current = pendingThresholds;
          setThresholds(pendingThresholds);
          onThresholdRefresh?.(pendingThresholds);
        }
        if (prefetch && initialPage?.current === prefetch) initialPage.current = null;
        setError(null);
      } catch (failure) {
        if (alive && prefetch && initialPage?.current === prefetch) initialPage.current = null;
        if (alive && !signal.aborted && pendingThresholds) {
          onThresholdRefresh?.(pendingThresholds, failure instanceof Error ? failure.message : String(failure));
        }
        if (alive && !current && !signal.aborted) {
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      } finally {
        loading = false;
        if (appendQueued) {
          appendQueued = false;
          void load(false, PAGE_SIZE);
        }
      }
    };
    loadMoreRef.current = () => { void load(false, PAGE_SIZE); };
    if (thresholdRefresh === appliedThresholdRefresh.current) loadSettings();
    void load(forceRefresh);
    const id = window.setInterval(() => { void load(); }, VERSION_POLL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void load(forceRefresh && loadedRows.current === null);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      alive = false;
      loadMoreRef.current = null;
      controller?.abort();
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [active, refreshKey, thresholdRefresh, onThresholdRefresh, allFactors, mode, fullView, focusCa?.address, focusCa?.chain, revealTarget?.requestId, onRevealMiss, onRevealError, targetPageAnchor?.requestId, pageOffset, initialPage]);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!active || fullView || focusCa || revealTarget || !sentinel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMoreRef.current?.();
    }, { rootMargin: '600px 0px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [active, fullView, focusCa, revealTarget, signals, pageTotal]);

  useEffect(() => {
    if (!targetPageAnchor || !targetPageLoaded || highlightedTargetId !== targetPageAnchor.requestId) return;
    const target = targetPageAnchor;
    const row = revealRowRef.current;
    if (!row) {
      setError('The dashboard page loaded but the selected row was not rendered.');
      onRevealError?.(target);
      return;
    }
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let settled = false;
    let fallbackTimer: number | undefined;
    let frame: number | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
      document.removeEventListener('scrollend', finish);
      onRevealComplete?.(target);
    };
    const highlightTimer = window.setTimeout(() => {
      setHighlightedTargetId((current) => current === target.requestId ? null : current);
    }, 2400);
    if (reduceMotion) {
      row.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
      frame = window.requestAnimationFrame(finish);
    } else {
      document.addEventListener('scrollend', finish, { once: true });
      fallbackTimer = window.setTimeout(finish, 1500);
      row.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    }
    return () => {
      settled = true;
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      window.clearTimeout(highlightTimer);
      document.removeEventListener('scrollend', finish);
    };
  }, [targetPageAnchor?.requestId, targetPageLoaded, highlightedTargetId, onRevealComplete, onRevealError]);
  if (error) return <ErrorState message={error} onRetry={() => window.location.reload()} />;

  if (!signals) {
    if (focusCa) {
      return (
        <div role="status" aria-label="Loading CA details" className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
          {Array.from({ length: 12 }, (_, index) => (
            <div key={index} className="h-[72px] animate-pulse rounded-lg border border-line bg-surface2" />
          ))}
        </div>
      );
    }
    const loadingSummaryCells: StatCell[] = mode === 'rated'
      ? [
          { label: 'Tiered so far', value: '—' },
          { label: 'S-tier (S+/S)', value: '—' },
          { label: 'A-tier (A+/A)', value: '—' },
          { label: 'B-tier (B+/B)', value: '—' },
        ]
      : [
          { label: 'Tokens tracked', value: '—' },
          { label: 'Active signal', value: '—', variant: 'hi' },
          { label: 'Watch signal', value: '—', variant: 'watch' },
          { label: 'SOL wallets tracked', value: '—' },
        ];
    return (
      <div className="w-full">
        <StatRow cells={loadingSummaryCells} />
        <TableShell>
          <table className={`table-fixed w-full ${TABLE_MIN_W} border-collapse text-left`}>
            <thead>
              <SignalHead allFactors={allFactors} walletBalanceSort={walletBalanceSort} />
            </thead>
            <SkeletonRows rows={8} cols={(allFactors ? 17 : 16) + FOMO_EXTRA} />
          </table>
        </TableShell>
      </div>
    );
  }

  // score >= 1 is the "active signal" line counted in the strip below;
  // allFactors (debug) widens the TABLE to every tracked CA, not just passers.
  const passing = signals.filter((s) => s.nansen.score >= 1 || s.tier !== null);
  const base = focusCa
    ? signals.filter((s) => s.ca === focusCa.address && s.chain === focusCa.chain)
    : allFactors ? signals : passing;

  // Client-side filters. mcPass fails open on absent marketCap, matching the
  // server's convention — unknown is not evidence.
  const nansenPass = (s: TokenSignal) => nansenFilter.size === 0 || [...nansenFilter].every((k) => s.nansen.pass[k]);
  const holdingPass = (s: TokenSignal) => {
    const holding = rowHolding(s);
    return !holdingOnly || (holding !== undefined && holding > 0);
  };
  // Inputs are entered in THOUSANDS of dollars (the label says "K$") — multiply by
  // 1000 to compare against the raw-USD marketCap, same as the reference design.
  const mcPass = (s: TokenSignal) => {
    const min = mcMin.trim() === '' ? null : Number(mcMin) * 1000;
    const max = mcMax.trim() === '' ? null : Number(mcMax) * 1000;
    if (s.marketCap === undefined) return true;
    if (min !== null && Number.isFinite(min) && s.marketCap < min) return false;
    if (max !== null && Number.isFinite(max) && s.marketCap > max) return false;
    return true;
  };
  const chainPass = (s: TokenSignal) => chainFilter === '' || s.chain === chainFilter;
  const extraActive = chainFilter !== '' || holdingOnly || [mcMin, mcMax, freshMin, freshMax, holdingMin, holdingMax].some((v) => v.trim() !== '');
  const pagedSource = pageStats !== null && !fullView && !focusCa;
  const filtered = pagedSource ? base : base.filter((s) => chainPass(s) && nansenPass(s) && holdingPass(s) && mcPass(s)
    && freshPercentageInRange(s.gmgnFw, freshMin, freshMax)
    && percentageInRange(rowHolding(s), holdingMin, holdingMax));

  // P is dashboard-only — it never enters the Rated tab (user 2026-09-29).
  const ratedAll = signals.filter((s): s is TokenSignal & { tier: Tier } => s.tier !== null && s.tier !== 'P');
  // Rated is ALWAYS tier-ordered (S+ → B) — the column sort state does not apply.
  const ratedVisible = ratedAll
    .filter((s) => rankFilter.has(s.tier))
    .sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier]);

  if (mode === 'rated') {
    if (ratedAll.length === 0) {
      return (
        <div className="w-full">
          <RatedHero />
          <StatRow
            cells={[
              { label: 'Tiered so far', value: '0' },
              { label: 'S-tier (S+/S)', value: '0' },
              { label: 'A-tier (A+/A)', value: '0' },
              { label: 'B-tier (B+/B)', value: '0' },
            ]}
          />
          <div className="frame frame-empty">
            <div className="empty-title">No tokens have been tiered yet.</div>
            <div className="empty-sub">Go to the Dashboard tab, set a Tier (S+, S, A+, A, B+, B) for a few tokens, then come back here.</div>
          </div>
        </div>
      );
    }
  } else if (focusCa && base.length === 0) {
    return (
      <div className="frame frame-empty">
        <div className="empty-title">No dashboard row is available for this CA.</div>
        <div className="empty-sub">The CA may no longer be tracked, or its dashboard data is unavailable.</div>
      </div>
    );
  } else if (base.length === 0) {
    return (
      <div className="w-full">
        <Hero count={0} />
        <StatRow
          cells={[
            { label: 'Tokens tracked', value: String(pageStats?.tracked ?? signals.length) },
            { label: 'Active signal', value: String(pageStats?.active ?? passing.length), variant: 'hi' },
            { label: 'Watch signal', value: String(pageStats?.watch ?? signals.length - passing.length), variant: 'watch' },
            { label: 'SOL wallets tracked', value: pageStats ? fmtInt(pageStats.solWalletCount) : '—' },
          ]}
        />
        <EmptyState title="No signals yet" hint="Signals will appear once the alpha engine starts streaming tokens." />
      </div>
    );
  }

  const sortVal = (s: TokenSignal, key: SortKey): number | null | undefined =>
    key === 'holders'
      ? s.holders
      : key === 'totalBalance'
        ? totalBalanceUsd(s.trackedWallets, SHOW_FOMO ? s.fomoUsers : undefined)
        : key === 'trackedInflow'
        ? rowInflow(s)
        : key === 'trackedHolding'
          ? rowHolding(s)
          : key === 'volume1h'
            ? s.volume1h
            : key === 't100'
              ? s.nansen.t100?.multiple
              : key === 'lf'
                ? s.nansen.lf
                : key === 'fresh'
                  ? s.gmgnFw?.pct
                  : key === 'mc'
                    ? s.marketCap
                    : key === 'trackedIn'
                      ? rowTrackedIn(s)
                      : s.volume24h;

  const sorted = pagedSource ? signals : [...filtered].sort((a, b) => {
    // Pass ("P") always sinks below every non-P row, in BOTH directions and with no
    // column armed — same "always loses" shape as an undefined metric below.
    const ap = a.tier === 'P' ? 1 : 0;
    const bp = b.tier === 'P' ? 1 : 0;
    if (ap !== bp) return ap - bp;
    // Merged FOMO view orders both source types by their newest 24h activity.
    if (!sort) return SHOW_FOMO
      ? compareTrackedActivity(a, b)
      : b.trackedActivityAt - a.trackedActivityAt;
    const av = sortVal(a, sort.key);
    const bv = sortVal(b, sort.key);
    // A metric with no value yet (1H volume before its first sweep) sinks in BOTH directions.
    if (av == null || bv == null) return av === bv ? 0 : av == null ? 1 : -1;
    return sort.dir === 'asc' ? av - bv : bv - av;
  });
  const visible = pagedSource ? signals : mode === 'rated' ? ratedVisible : sorted;
  const cappedVisible = visible;
  const hasMore = pagedSource && pageTotal !== null && pageOffset + visible.length < pageTotal;
  /* Cap one symbol's contribution: a 95-char Zalgo ticker (2026-10-21) inflated the column to
     1204px and left a blank gap before Tier. Real tickers up to 16 chars still size the column. */
  const tickerWidth = visible.reduce(
    (width, signal) => Math.max(width, Math.min(signal.symbol?.length ?? 1, 16) * 12 + 64),
    128,
  );

  /* First click arms a column (desc for these magnitudes); clicking it again flips the direction. */
  const toggleSort = (key: SortKey) =>
    setSort((prev) => (prev?.key === key ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }));

  const toggleNansen = (k: NansenFactor) =>
    setNansenFilter((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });

  const toggleRank = (t: Tier) =>
    setRankFilter((prev) => {
      const next = new Set(prev);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });

  /** Optimistic tier write: flip the row now, revert + surface the error if the PUT fails. */
  const onTierChange = (row: TokenSignal, tier: Tier | null) => {
    setTierError(null);
    const prev = row.tier;
    setSignals((cur) => cur?.map((r) => (r.id === row.id ? { ...r, tier } : r)) ?? cur);
    dataStore
      .setTier(row.ca, row.chain, tier)
      .then(() => notifyTierChange?.())
      .catch((e: unknown) => {
        setSignals((cur) => cur?.map((r) => (r.id === row.id ? { ...r, tier: prev } : r)) ?? cur);
        setTierError(e instanceof Error ? e.message : String(e));
      });
  };
  const activityBreakdownModal = breakdown ? (
    <Modal
      title={`${breakdown.kind === 'wallets' ? 'Native wallets' : 'FOMO users'} — ${breakdown.signal.symbol ? `$${breakdown.signal.symbol.toUpperCase()}` : breakdown.signal.ca}`}
      onClose={() => setBreakdown(null)}
      wide
      className={focusCa ? 'ca-details-modal' : ''}
    >
      <div className="max-h-[70dvh] overflow-auto">
        {breakdown.kind === 'wallets' ? (
          <WalletTable wallets={breakdown.signal.trackedWallets} chain={breakdown.signal.chain} balanceSort={walletBalanceSort} onBalanceSort={toggleWalletBalanceSort} head />
        ) : (
          <FomoTable users={breakdown.signal.fomoUsers} head />
        )}
      </div>
    </Modal>
  ) : null;
  if (focusCa) {
    const focusedSignal = base[0];
    if (!focusedSignal) {
      return <EmptyState title="No dashboard row is available for this CA." hint="The CA may no longer be tracked, or its dashboard data is unavailable." />;
    }
    return (
      <div className="w-full space-y-3">
        {tierError && <p className="text-[12px] font-semibold text-neg">Tier update failed: {tierError}</p>}
        <FocusedCaDetails
          signal={focusedSignal}
          isAdmin={isAdmin}
          onTierChange={(tier) => onTierChange(focusedSignal, tier)}
          onOpenBreakdown={(kind) => setBreakdown({ kind, signal: focusedSignal })}
          onNoteSaved={(note) => {
            setSignals((rows) => rows?.map((row) => row.ca === focusedSignal.ca && row.chain === focusedSignal.chain ? { ...row, note } : row) ?? rows);
            notifyTierChange?.();
          }}
          descriptionRefreshKey={descriptionRefreshKey}
        />
        {activityBreakdownModal}
      </div>
    );
  }

  // Tiles reflect the FULL view (server-computed), not the streamed slice, so
  // the numbers are correct before every page has arrived.
  const ratedTotal = pageStats ? pageStats.tiers.s + pageStats.tiers.a + pageStats.tiers.b : ratedAll.length;
  const summaryCells: StatCell[] = mode === 'rated'
    ? [
        { label: 'Tiered so far', value: String(ratedTotal) },
        { label: 'S-tier (S+/S)', value: String(pageStats ? pageStats.tiers.s : tieredCount(ratedAll, 's')), numStyle: { color: '#6B7A1B' } },
        { label: 'A-tier (A+/A)', value: String(pageStats ? pageStats.tiers.a : tieredCount(ratedAll, 'a')), numStyle: { color: 'var(--c-pos)' } },
        { label: 'B-tier (B+/B)', value: String(pageStats ? pageStats.tiers.b : tieredCount(ratedAll, 'b')), numStyle: { color: 'var(--c-muted)' } },
      ]
    : [
        { label: 'Tokens tracked', value: pageStats ? String(pageStats.tracked) : String(signals.length) },
        { label: 'Active signal', value: pageStats ? String(pageStats.active) : String(passing.length), variant: 'hi' },
        { label: 'Watch signal', value: pageStats ? String(pageStats.watch) : String(signals.length - passing.length), variant: 'watch' },
        { label: 'SOL wallets tracked', value: pageStats ? fmtInt(pageStats.solWalletCount) : '—' },
      ];

  const ratedEmpty = mode === 'rated' && visible.length === 0;
  const colCount = (allFactors ? 17 : 16) + FOMO_EXTRA;

  return (
    <div className="w-full">
      {!focusCa && (mode === 'rated' ? <RatedHero /> : <Hero count={pageStats ? pageStats.tracked : visible.length} />)}
      {!focusCa && <StatRow cells={summaryCells} />}
      {!focusCa && (
      <div className="section-head">
        <h2>{mode === 'rated' ? 'Rated watchlist' : 'Token watchlist'}</h2>
        <span className="meta">
          {mode === 'rated'
            ? rankFilter.size < RATED_TIERS.length
              ? `Showing ${visible.length}/${ratedTotal} rated tokens (filtered by rank)`
              : `${ratedTotal}/${pageStats ? pageStats.tracked : signals.length} tokens tiered`
            : sort
              ? `sorted by ${SORT_LABEL[sort.key]}, ${sort.dir === 'asc' ? 'ascending' : 'descending'}`
              : SHOW_FOMO ? 'sorted by latest FOMO-user trade (24h)' : 'sorted by tracked activity'}
        </span>
      </div>
      )}
      {!focusCa && tierError && <p className="px-1 pb-2 text-[12px] font-semibold text-neg">Tier update failed: {tierError}</p>}
      {!focusCa && (
        <>
      {mode === 'rated' ? (
        <div className="filter-row">
          <span className="filter-label">Filter by rank</span>
          <Chip variant="all" on={rankFilter.size === RATED_TIERS.length} onClick={() => setRankFilter(new Set(RATED_TIERS))}>
            All
          </Chip>
          {RATED_TIERS.map((t) => (
            <Chip key={t} variant="tier" tier={t} on={rankFilter.has(t)} onClick={() => toggleRank(t)}>
              {t}
            </Chip>
          ))}
        </div>
      ) : (
        <>
          <div className="filter-row">
            <span className="filter-label">Filter by Nansen setup</span>
            <Chip variant="all" on={nansenFilter.size === 0} onClick={() => setNansenFilter(new Set())}>
              All
            </Chip>
            <Chip variant="nansen" on={nansenFilter.has('t100')} onClick={() => toggleNansen('t100')}>
              Top100
            </Chip>
            <Chip variant="nansen" on={nansenFilter.has('lf')} onClick={() => toggleNansen('lf')}>
              Low Float
            </Chip>
            <Chip variant="nansen" on={nansenFilter.has('fresh')} onClick={() => toggleNansen('fresh')}>
              Fresh Wallet
            </Chip>
            {nansenFilter.size > 0 && (
              <span className="filter-label" style={{ marginLeft: 4, textTransform: 'none', fontWeight: 600 }}>
                {filtered.length}/{base.length} tokens meet the selected conditions
              </span>
            )}
          </div>
          <div className="filter-row">
            <span className="filter-label">More filters</span>
            <Chip variant="nansen" on={holdingOnly} onClick={() => setHoldingOnly((v) => !v)}>
              Still holding
            </Chip>
            <span className="filter-label" style={{ marginLeft: 8, textTransform: 'none' }}>Chain</span>
            <div role="group" aria-label="Filter by chain" className="chain-filter-group">
              <button
                type="button"
                aria-pressed={chainFilter === ''}
                className={`filter-chip nansen-chip chain-filter-chip ${chainFilter === '' ? 'on' : ''}`}
                onClick={() => setChainFilter('')}
              >
                All chains
              </button>
              {CHAINS.map((chain) => (
                <button
                  key={chain}
                  type="button"
                  aria-pressed={chainFilter === chain}
                  className={`filter-chip nansen-chip chain-filter-chip ${chainFilter === chain ? 'on' : ''}`}
                  onClick={() => setChainFilter(chain)}
                >
                  <span aria-hidden="true" className="inline-flex shrink-0">
                    <ChainBadge chain={chain} size="sm" />
                  </span>
                  {CHAIN_LABELS[chain]}
                </button>
              ))}
            </div>
            <span className="filter-label" style={{ marginLeft: 8, textTransform: 'none' }}>
              Market Cap (K$)
            </span>
            <input
              type="number"
              inputMode="numeric"
              className="mc-filter-input"
              placeholder="Min"
              aria-label="Minimum market cap"
              value={mcMin}
              onChange={(e) => setMcMin(e.target.value)}
            />
            <span style={{ color: 'var(--c-muted)', fontWeight: 700 }}>–</span>
            <input
              type="number"
              inputMode="numeric"
              className="mc-filter-input"
              placeholder="Max"
              aria-label="Maximum market cap"
              value={mcMax}
              onChange={(e) => setMcMax(e.target.value)}
            />
            <span className="filter-label" style={{ marginLeft: 8, textTransform: 'none' }}>Fresh wallets (%)</span>
            <input type="number" min="0" max="100" step="any" inputMode="decimal" className="mc-filter-input" placeholder="Min" aria-label="Minimum fresh wallets percentage" value={freshMin} onChange={(e) => setFreshMin(e.target.value)} />
            <span className="text-muted font-bold">–</span>
            <input type="number" min="0" max="100" step="any" inputMode="decimal" className="mc-filter-input" placeholder="Max" aria-label="Maximum fresh wallets percentage" value={freshMax} onChange={(e) => setFreshMax(e.target.value)} />
            <span className="filter-label" style={{ marginLeft: 8, textTransform: 'none' }}>Tracked holding (%)</span>
            <input type="number" min="0" max="100" step="any" inputMode="decimal" className="mc-filter-input" placeholder="Min" aria-label="Minimum tracked holding percentage" value={holdingMin} onChange={(e) => setHoldingMin(e.target.value)} />
            <span className="text-muted font-bold">–</span>
            <input type="number" min="0" max="100" step="any" inputMode="decimal" className="mc-filter-input" placeholder="Max" aria-label="Maximum tracked holding percentage" value={holdingMax} onChange={(e) => setHoldingMax(e.target.value)} />
            {extraActive && (
              <button type="button" className="text-[12px] font-semibold text-pos hover:underline" onClick={() => {
                setChainFilter(''); setHoldingOnly(false); setMcMin(''); setMcMax(''); setFreshMin(''); setFreshMax(''); setHoldingMin(''); setHoldingMax('');
              }}>Reset filters</button>
            )}
            {extraActive && (
              <span className="filter-label" style={{ marginLeft: 4, textTransform: 'none', fontWeight: 600 }}>
                {filtered.length}/{base.length} tokens match
              </span>
            )}
          </div>
        </>
      )}
        </>
      )}
      {ratedEmpty ? (
        <div className="frame frame-empty">
          <div className="empty-title">No tokens match the current filter.</div>
          <div className="empty-sub">Click "All" above or select other ranks to see them again.</div>
        </div>
      ) : (
        <div className="frame">
          <div className="overflow-x-auto">
            <table className={`w-full ${TABLE_MIN_W} table-fixed border-collapse text-left`} style={{ '--ticker-width': `${tickerWidth}px`, '--ticker-width-fr': `${tickerWidth}fr` } as CSSProperties}>
              <thead>
                <SignalHead
                  thresholds={thresholds}
                  sort={mode === 'rated' ? null : sort}
                  onSort={mode === 'rated' ? undefined : toggleSort}
                  allFactors={allFactors}
                  walletBalanceSort={walletBalanceSort}
                  onWalletBalanceSort={toggleWalletBalanceSort}
                />
              </thead>
              <tbody className="[&>tr:last-child>td]:border-b-0">
                {cappedVisible.length === 0 ? (
                  <tr>
                    <td colSpan={colCount} className="px-6 py-10 text-center text-[13px] font-semibold text-muted">
                      No tokens match the selected filters.
                    </td>
                  </tr>
                ) : (
                  <>
                  {cappedVisible.map((s, i) => {
                    const inflow = rowInflow(s);
                    const totalBalance = totalBalanceUsd(s.trackedWallets, SHOW_FOMO ? s.fomoUsers : undefined);
                    const holding = rowHolding(s);
                    const holdingPartial = rowHoldingPartial(s);
                    const trackedWalletCount = s.trackedWallets.length;
                    const fomoUserCount = s.fomoUsers.length;
                    const isPass = s.tier === 'P';
                    const isRevealRow = targetPageAnchor !== null && targetPageAnchor.address === s.ca && targetPageAnchor.chain === s.chain;
                    const isRevealHighlighted = isRevealRow && highlightedTargetId === targetPageAnchor?.requestId;
                    return (
                      <tr
                        key={`${s.chain}:${s.ca}`}
                        ref={isRevealRow ? revealRowRef : undefined}
                        data-ca-row={`${s.chain}:${s.ca}`}
                        className={`transition-colors ${
                          isPass
                            ? 'bg-surface2 text-muted opacity-45 hover:bg-hover hover:opacity-90'
                            : i % 2 === 0
                              ? 'bg-surface hover:bg-hover'
                              : 'bg-surface2 hover:bg-hover'
                        } ${isRevealHighlighted ? 'bg-accent/15 outline outline-2 outline-accent outline-offset-[-2px]' : ''}`}
                      >
                        <td colSpan={allFactors ? 6 : 5} className="border-b border-line p-0 align-middle text-[13px]">
                          <div className={`signal-identity-grid ${allFactors ? 'with-index' : ''}`}>
                            {allFactors && (
                              <div className="signal-identity-index font-mono text-[13px] tabular-nums text-muted">{pageOffset + i + 1}</div>
                            )}
                            <div className="signal-identity-avatar">
                              <div className="relative inline-block">
                                <TokenAvatar iconUrl={s.iconUrl} symbol={s.symbol} ca={s.ca} avatarVersion={s.dataUpdatedAt?.icon} />
                                {SHOW_FOMO && (
                                  <span className="absolute -bottom-1 -right-1">
                                    <ChainBadge chain={s.chain} />
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="signal-identity-ticker">
                              <span
                                className="ticker-cell flex items-center gap-[2px] text-[13.5px] font-bold text-ink"
                                title={s.symbol ? `$${s.symbol.toUpperCase()}` : undefined}
                              >
                                <span aria-hidden className="text-pos">$</span>
                                <span className="min-w-0 truncate">{s.symbol?.toUpperCase() ?? '—'}</span>
                                <TokenNote ca={s.ca} chain={s.chain} symbol={s.symbol} note={s.note} onSaved={(note) => {
                                  setSignals((rows) => rows?.map((row) => row.ca === s.ca && row.chain === s.chain ? { ...row, note } : row) ?? rows);
                                  notifyTierChange?.();
                                }} />
                              </span>
                            </div>
                            <div className="signal-identity-tier signal-tier-col text-center">
                              {isAdmin ? (
                                <TierSelect tier={s.tier} onChange={(t) => onTierChange(s, t)} />
                              ) : (
                                <TierBadge tier={s.tier} />
                              )}
                            </div>
                            <div
                              className="signal-identity-market signal-mc-col text-center font-mono text-[13px] tabular-nums text-ink2"
                              title={s.dataUpdatedAt?.marketCap != null ? `Market cap response: ${formatTimestamp(s.dataUpdatedAt.marketCap)}` : undefined}
                            >
                              <MarketCapChart ca={s.ca} symbol={s.symbol} marketCap={s.marketCap} history={s.marketCapHistory} />
                            </div>
                            <div className="signal-identity-ca signal-ca-col text-center">
                              <CaCell ca={s.ca} chain={s.chain} xHandle={s.xHandle} />
                            </div>
                            <TokenDescriptionSummary ca={s.ca} chain={s.chain} symbol={s.symbol} refreshKey={descriptionRefreshKey} />
                          </div>
                        </td>
                        <Td className={`signal-tracked-col ${SHOW_FOMO ? 'w-[768px]' : 'w-[480px]'}`}>
                          {SHOW_FOMO ? (
                            <div className="min-w-0 space-y-1.5">
                              {trackedWalletCount > 0 && (
                                <section>
                                  <div className="mb-0.5 border-b border-line/70 pb-0.5 font-mono text-[9px] font-extrabold uppercase tracking-wide text-ink2">
                                    Native wallets
                                  </div>
                                  <WalletTable wallets={s.trackedWallets} chain={s.chain} balanceSort={walletBalanceSort} onBalanceSort={toggleWalletBalanceSort} limit={PREVIEW_LIMIT} />
                                  <BreakdownButton label="native wallets" count={trackedWalletCount} onClick={() => setBreakdown({ kind: 'wallets', signal: s })} />
                                </section>
                              )}
                              {fomoUserCount > 0 && (
                                <section className={trackedWalletCount > 0 ? 'border-t border-line/60 pt-1.5' : ''}>
                                  <div className="mb-0.5 border-b border-line/70 pb-0.5 font-mono text-[9px] font-extrabold uppercase tracking-wide text-ink2">
                                    FOMO users
                                  </div>
                                  <FomoTable users={s.fomoUsers} limit={PREVIEW_LIMIT} />
                                  <BreakdownButton label="FOMO users" count={fomoUserCount} onClick={() => setBreakdown({ kind: 'fomo', signal: s })} />
                                </section>
                              )}
                              {fomoUserCount === 0 && trackedWalletCount === 0 && <Pill active={false}>none</Pill>}
                            </div>
                          ) : trackedWalletCount === 0 ? (
                            <Pill active={false}>none</Pill>
                          ) : (
                            <div className="min-w-0">
                              <WalletTable wallets={s.trackedWallets} chain={s.chain} balanceSort={walletBalanceSort} onBalanceSort={toggleWalletBalanceSort} />
                            </div>
                          )}
                        </Td>
                        <Td className="w-16 text-center font-mono text-[13px] tabular-nums text-ink2">{rowTrackedIn(s)}</Td>
                        <Td className={`w-20 ${NS_CELL} ${NS_START}`}>
                          <T100Chart
                            ca={s.ca}
                            symbol={s.symbol}
                            multiple={s.nansen.t100?.multiple}
                            pass={s.nansen.pass.t100}
                            history={s.nansen.t100History}
                            updatedAt={s.nansen.t100History?.at(-1)?.t}
                          />
                        </Td>
                        <Td className={`w-20 ${NS_CELL}`}>
                          <SetupValue value={s.nansen.lf !== undefined ? compact(s.nansen.lf) : '—'} pass={s.nansen.pass.lf} />
                        </Td>
                        <Td className={`w-20 ${NS_CELL} ${NS_END}`}>
                          <FreshWalletChart ca={s.ca} symbol={s.symbol} fw={s.gmgnFw} marketCapHistory={s.marketCapHistory} />
                        </Td>
                        <Td
                          className="w-20 text-center font-mono tabular-nums text-[13px] text-ink2"
                          title={s.dataUpdatedAt?.holders != null ? `Holder response: ${formatTimestamp(s.dataUpdatedAt.holders)}` : undefined}
                        >
                          <HolderCountChart
                            ca={s.ca}
                            symbol={s.symbol}
                            holders={s.holders}
                            marketCapHistory={s.marketCapHistory}
                            history={s.holdersHistory}
                            updatedAt={s.holdersHistory?.at(-1)?.t ?? s.dataUpdatedAt?.holders}
                            valueClassName={holderCountClass(s.holders)}
                          />
                        </Td>
                        <Td className="w-24">
                          <div
                            className="text-center font-mono text-[13px] tabular-nums text-ink2"
                            title={
                              inflow === null
                                ? 'At least one wallet/FOMO trade amount in the 24h window is unresolved'
                                : s.trackedInflowEstimated
                                  ? 'Approximate USD estimate from historical quote-token OHLCV; not the exact execution value.'
                                  : undefined
                            }
                          >
                            <span className={volumeClass(inflow ?? undefined, 'inflow')}>
                              {inflow === null ? '—' : `${s.trackedInflowEstimated ? '≈' : ''}${usd(inflow)}`}
                            </span>
                          </div>
                        </Td>
                        <Td className="w-28">
                          <div className="text-center font-mono text-[13px] tabular-nums text-ink2">
                            <span className={trackedUsdClass(totalBalance)}>{totalBalance !== undefined ? usd(totalBalance) : '—'}</span>
                          </div>
                        </Td>
                        <Td className="w-24">
                          <div className="text-center font-mono text-[13px] tabular-nums text-ink2" title={holdingPartial ? 'Σ FOMO position value ÷ CA market cap; unknown users are omitted' : undefined}>
                            <span className={trackedHoldingClass(holding)}>{holding !== undefined ? `${holdingPartial ? '≈' : ''}${pct(holding)}` : '—'}</span>
                          </div>
                        </Td>
                        <Td className="w-24">
                          <div
                            className="text-center font-mono text-[13px] tabular-nums text-ink2"
                            title={s.dataUpdatedAt?.volume24h != null ? `Volume response: ${formatTimestamp(s.dataUpdatedAt.volume24h)}` : undefined}
                          >
                            {s.volume1h !== undefined ? usd(s.volume1h) : '—'}
                          </div>
                        </Td>
                        <Td className="w-24">
                          <div
                            className="text-center font-mono text-[13px] tabular-nums text-ink2"
                            title={s.dataUpdatedAt?.volume24h != null ? `Volume response: ${formatTimestamp(s.dataUpdatedAt.volume24h)}` : undefined}
                          >
                            <span className={volume24hClass(s.volume24h)}>{usd(s.volume24h)}</span>
                          </div>
                        </Td>
                      </tr>
                    );
                  })}
                  {hasMore && (
                    <tr ref={sentinelRef}>
                      <td colSpan={colCount} className="px-6 py-6 text-center font-mono text-[11px] font-semibold text-muted">
                        Scroll for more — {cappedVisible.length}/{pageTotal ?? 0} loaded
                      </td>
                    </tr>
                  )}
                  </>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {activityBreakdownModal}
      <ScanFooter />
    </div>
  );
}
