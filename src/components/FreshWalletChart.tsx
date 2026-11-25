import { MAX_MARKET_CAP_OVERLAY_POINTS } from '../lib/chartHistory';
import type { TokenSignal } from '../types';
import { useAllFactors } from '../services/debugFlags';
import { MetricHistoryChart } from './MetricHistoryChart';

type Point = { t: number; value: number };

interface Props {
  ca: string;
  symbol?: string;
  fw?: TokenSignal['gmgnFw'];
  marketCapHistory?: Point[];
}

export function FreshWalletChart({ ca, symbol, fw, marketCapHistory = [] }: Props) {
  const allFactors = useAllFactors();
  const staleLabel = fw?.current ? undefined : fw ? 'Stale' : 'Time unknown';
  return <div className="flex flex-col items-center">
    <MetricHistoryChart
      ca={ca}
      symbol={symbol}
      label="Fresh wallets"
      value={fw?.pct}
      unit="percent"
      history={fw?.history ?? []}
      secondaryHistory={marketCapHistory}
      secondaryColor="#8b929a"
      secondaryDasharray="1 6"
      secondaryLabel="Market cap"
      secondaryMaxPoints={MAX_MARKET_CAP_OVERLAY_POINTS}
      pointRadius={1.5}
      activePointRadius={3}
      expanded
      popupWidthScale={0.85}
      pointDetailClassName="text-lg"
      updatedAt={fw?.updatedAt}
      showRefreshStatus={allFactors}
      emptyMessage="No successful fresh-wallet history is available yet."
      ariaLabel={fw ? `Fresh wallet metric${fw.current ? '' : ' stale'}` : 'Fresh wallet metric unavailable'}
    />
    {allFactors && staleLabel && <span className="text-[9px] font-medium text-muted">{staleLabel}</span>}
  </div>;
}
