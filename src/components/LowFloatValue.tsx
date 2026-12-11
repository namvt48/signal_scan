import type { NansenSetup } from '../types';
import { compact } from '../lib/format';

export function LowFloatValue({ setup }: { setup: NansenSetup }) {
  const { lf, lfDetails } = setup;
  const title = lfDetails
    ? `On-chain subtotal: ${lfDetails.totalUnits} tokens · cutoff (exclusive): ${new Date(lfDetails.cutoffExclusiveUTCSeconds * 1000).toISOString()}`
    : lf !== undefined ? `${lf} tokens` : undefined;
  return (
    <span title={title} className={`font-mono text-[13px] tabular-nums ${setup.pass.lf ? 'font-semibold text-pos' : 'font-normal text-ink2'}`}>
      {lf !== undefined ? compact(lf) : '—'}
    </span>
  );
}
