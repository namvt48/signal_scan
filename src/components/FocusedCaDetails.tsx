import type { ReactNode } from 'react';
import { SHOW_FOMO } from '../config';
import type { Tier, TokenSignal } from '../types';
import { pct, usd } from '../lib/format';
import {
  holderCountClass,
  totalBalanceUsd,
  trackedHoldingClass,
  trackedUsdClass,
  volume24hClass,
  volumeClass,
} from '../lib/signalMetrics';
import { TokenNote } from './TokenNote';
import { TokenDescriptionSummary } from './TokenDescriptionRow';
import { FreshWalletChart } from './FreshWalletChart';
import { T100Chart } from './T100Chart';
import { HolderCountChart } from './HolderCountChart';
import { MarketCapChart } from './MarketCapChart';
import { Pill, TierBadge, TierSelect } from './ui';
import { LowFloatValue } from './LowFloatValue';

function DetailCell({ label, children, className = '' }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={`min-w-0 rounded-lg border border-line bg-surface2/40 px-3 py-2.5 ${className}`}>
      <dt className="font-mono text-[9px] font-bold uppercase tracking-[0.06em] text-muted">{label}</dt>
      <dd className="mt-1.5 min-w-0 break-words text-[13px] font-semibold leading-snug text-ink">{children}</dd>
    </div>
  );
}

function DetailGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="border-b border-line pb-1.5 font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-ink2">{title}</h3>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">{children}</dl>
    </section>
  );
}

interface MemberPreviewProps {
  names: string[];
  count: number;
  label: string;
  singularLabel: string;
  onOpen: () => void;
}

function NamePreview({ names, count, label, singularLabel, onOpen }: MemberPreviewProps) {
  if (count === 0) return <Pill active={false}>none</Pill>;
  return (
    <div className="min-w-0 space-y-1">
      {names.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {names.slice(0, 3).map((name, index) => (
            <span key={`${index}:${name}`} title={name} className="max-w-full truncate rounded-md bg-surface px-1.5 py-1 font-mono text-[10px] font-medium text-ink2">{name}</span>
          ))}
          {count > 3 && <span className="rounded-md bg-surface px-1.5 py-1 font-mono text-[10px] text-muted">+{count - 3}</span>}
        </div>
      ) : (
        <Pill active={false}>names unavailable</Pill>
      )}
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label={`View balance and trade details for ${count} ${count === 1 ? singularLabel : label}`}
        onClick={onOpen}
        className="max-w-full whitespace-normal break-words text-left font-mono text-[10px] font-semibold text-pos hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-active"
      >
        View all {count} {count === 1 ? singularLabel : label}
      </button>
    </div>
  );
}

function SignalMetrics({
  signal,
  isAdmin,
  onTierChange,
}: {
  signal: TokenSignal;
  isAdmin: boolean;
  onTierChange: (tier: Tier | null) => void;
}) {
  return (
    <DetailGroup title="Signal & market">
      <DetailCell label="Tier">{isAdmin ? <TierSelect tier={signal.tier} onChange={onTierChange} /> : <TierBadge tier={signal.tier} />}</DetailCell>
      <DetailCell label="Market cap"><MarketCapChart ca={signal.ca} symbol={signal.symbol} marketCap={signal.marketCap} history={signal.marketCapHistory} /></DetailCell>
      <DetailCell label="Top100 multiple"><T100Chart ca={signal.ca} symbol={signal.symbol} multiple={signal.nansen.t100?.multiple} pass={signal.nansen.pass.t100} history={signal.nansen.t100History} updatedAt={signal.nansen.t100History?.at(-1)?.t} /></DetailCell>
      <DetailCell label="Low float"><LowFloatValue setup={signal.nansen} /></DetailCell>
      <DetailCell label="Fresh wallets"><FreshWalletChart ca={signal.ca} symbol={signal.symbol} fw={signal.gmgnFw} marketCapHistory={signal.marketCapHistory} /></DetailCell>
      <DetailCell label="Holders"><HolderCountChart ca={signal.ca} symbol={signal.symbol} holders={signal.holders} marketCapHistory={signal.marketCapHistory} history={signal.holdersHistory} updatedAt={signal.holdersHistory?.at(-1)?.t ?? signal.dataUpdatedAt?.holders} valueClassName={holderCountClass(signal.holders)} /></DetailCell>
    </DetailGroup>
  );
}

interface ActivityMetricsProps {
  signal: TokenSignal;
  onNoteSaved: (note: string) => void;
  onVisionNoteSaved?: (note: string) => void;
  onOpenBreakdown: (kind: 'wallets' | 'fomo') => void;
}
function ActivityMetrics({ signal, onNoteSaved, onVisionNoteSaved, onOpenBreakdown }: ActivityMetricsProps) {
  const trackedIn = SHOW_FOMO ? signal.trackedWallets.length + signal.fomoUsers.length : signal.trackedWallets.length;
  const inflow = signal.trackedInflow;
  const totalBalance = totalBalanceUsd(signal.trackedWallets, SHOW_FOMO ? signal.fomoUsers : undefined);
  const holding = signal.trackedHolding ?? undefined;
  return (
    <DetailGroup title="Tracked activity">
      <DetailCell label={`Native wallets · ${signal.trackedWallets.length}`}>
        <NamePreview
          names={signal.trackedWallets.map((wallet) => wallet.name)}
          count={signal.trackedWallets.length}
          label="native wallets"
          singularLabel="native wallet"
          onOpen={() => onOpenBreakdown('wallets')}
        />
      </DetailCell>
      {SHOW_FOMO && (
        <DetailCell label={`FOMO users · ${signal.fomoUsers.length}`}>
          <NamePreview
            names={signal.fomoUsers.map((user) => user.handle)}
            count={signal.fomoUsers.length}
            label="FOMO users"
            singularLabel="FOMO user"
            onOpen={() => onOpenBreakdown('fomo')}
          />
        </DetailCell>
      )}
      <DetailCell label="Tracked in">{trackedIn}</DetailCell>
      <DetailCell label="Tracked inflow">
        <span className={volumeClass(inflow ?? undefined, 'inflow')} title={inflow === null ? 'At least one displayed trade amount is unresolved' : undefined}>
          {inflow === null ? '—' : `${signal.trackedInflowEstimated ? '≈' : ''}${usd(inflow)}`}
        </span>
      </DetailCell>
      <DetailCell label="Total balance">
        <span className={trackedUsdClass(totalBalance)}>{totalBalance !== undefined ? usd(totalBalance) : '—'}</span>
      </DetailCell>
      <DetailCell label="Tracked holding">
        <span className={trackedHoldingClass(holding)}>{holding !== undefined ? pct(holding) : '—'}</span>
      </DetailCell>
      <DetailCell label="1H volume">{signal.volume1h !== undefined ? usd(signal.volume1h) : '—'}</DetailCell>
      <DetailCell label="24H volume"><span className={volume24hClass(signal.volume24h)}>{usd(signal.volume24h)}</span></DetailCell>
      <DetailCell label="Note" className="sm:col-span-2">
        <div className="flex min-w-0 items-start justify-between gap-2">
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[12px] font-medium">{signal.note || '—'}</span>
          <TokenNote ca={signal.ca} chain={signal.chain} symbol={signal.symbol} note={signal.note} onSaved={onNoteSaved} />
        </div>
      </DetailCell>
      {onVisionNoteSaved && (
        <DetailCell label="Vision" className="sm:col-span-2">
          <div className="flex min-w-0 items-start justify-between gap-2">
            <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[12px] font-medium">{signal.visionNote || '—'}</span>
            <TokenNote variant="vision" ca={signal.ca} chain={signal.chain} symbol={signal.symbol} note={signal.visionNote} onSaved={onVisionNoteSaved} />
          </div>
        </DetailCell>
      )}
    </DetailGroup>
  );
}

interface FocusedCaDetailsProps {
  signal: TokenSignal;
  isAdmin: boolean;
  onTierChange: (tier: Tier | null) => void;
  onNoteSaved: (note: string) => void;
  onVisionNoteSaved?: (note: string) => void;
  onOpenBreakdown: (kind: 'wallets' | 'fomo') => void;
  descriptionRefreshKey: number;
}

export function FocusedCaDetails({
  signal,
  isAdmin,
  onTierChange,
  onNoteSaved,
  onVisionNoteSaved,
  onOpenBreakdown,
  descriptionRefreshKey,
}: FocusedCaDetailsProps) {
  return (
    <div className="w-full min-w-0 space-y-5">
      <SignalMetrics signal={signal} isAdmin={isAdmin} onTierChange={onTierChange} />
      <ActivityMetrics signal={signal} onNoteSaved={onNoteSaved} onVisionNoteSaved={onVisionNoteSaved} onOpenBreakdown={onOpenBreakdown} />
      <section className="min-w-0 space-y-2">
        <h3 className="border-b border-line pb-1.5 font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-ink2">Token description</h3>
        <div className="min-w-0 overflow-hidden">
          <TokenDescriptionSummary ca={signal.ca} chain={signal.chain} symbol={signal.symbol} refreshKey={descriptionRefreshKey} />
        </div>
      </section>
    </div>
  );
}
