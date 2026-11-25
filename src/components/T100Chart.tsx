import { MetricHistoryChart } from './MetricHistoryChart';

import type { HistoryPoint } from '../lib/chartHistory';

interface Props {
  ca: string;
  symbol?: string;
  multiple?: number;
  pass: boolean;
  history?: readonly HistoryPoint[];
  updatedAt?: number;
}

export function T100Chart({ ca, symbol, multiple, pass, history = [], updatedAt }: Props) {
  return <MetricHistoryChart
    ca={ca}
    symbol={symbol}
    label="T100 max drawdown · Nansen Token Flows API"
    value={multiple}
    positive={pass}
    unit="multiple"
    history={history}
    pointRadius={1.5}
    activePointRadius={3}
    expanded
    maxPoints={256}
    showDecrease
    pointDetailClassName="text-lg"
    updatedAt={updatedAt}
    emptyMessage="No successful T100 history is available yet."
    ariaLabel={`T100 max-drawdown multiple from Nansen Token Flows API ${pass ? 'passes' : 'does not pass'}`}
  />;
}
