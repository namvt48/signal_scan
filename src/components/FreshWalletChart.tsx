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
  return <div className="flex flex-col items-center">
    <MetricHistoryChart
      ca={ca}
      symbol={symbol}
      label="Fresh wallets"
      value={fw?.pct}
      freshEstimate={fw}
      showSupplyCoverage={allFactors}
      unit="percent"
      history={fw?.history ?? []}
      // The dashboard already downsamples to real observations. Never average away their coverage.
      maxPoints={Math.max(3, fw?.history.length ?? 0)}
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
      showRefreshStatus={allFactors || fw?.current === false}
      emptyMessage="No successful fresh-wallet history is available yet."
      ariaLabel={fw ? 'Fresh wallet metric' : 'Fresh wallet metric unavailable'}
    />
    {!fw && allFactors && <span className="text-[9px] font-medium text-muted">Time unknown</span>}
  </div>;
}
