import type { BalRange } from '../types';
import type { FreshEstimate } from './chartHistory';

export function shortAddr(addr: string): string {
  return addr.length > 12 ? `${addr.slice(0, 5)}...${addr.slice(-4)}` : addr;
}

/**
 * Chuẩn hiển thị số (2026-09-24): làm tròn tới 3 số thập phân rồi bỏ số 0 thừa
 * (0.05596151 -> "0.056"), KHÔNG dấu chấm ngăn nghìn. compact() mới rút gọn K/M/B/T.
 */
export function fmtNum(n: number): string {
  return String(Number(n.toFixed(3)));
}

const SCALES: readonly [number, string][] = [
  [1e12, 'T'],
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'K'],
];

export function compact(n: number): string {
  const abs = Math.abs(n);
  for (const [size, suffix] of SCALES) {
    if (abs >= size) return `${fmtNum(n / size)}${suffix}`;
  }
  return fmtNum(n);
}

export function usd(n: number): string {
  return `${n < 0 ? '-$' : '$'}${compact(Math.abs(n))}`;
}

/** Số nguyên đầy đủ, ngăn nghìn bằng dấu phẩy: 2044 -> "2,044". */
export function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** 3.8214 -> "3.82%"; 18.42 -> "18.4%" — cùng chuẩn với fmtNum. */
export function pct(n: number): string {
  return `${fmtNum(n)}%`;
}

/** Positive gap means missing supply; negative means excess. Never round a discrepancy to zero. */
export function supplyCoverage(gapPct: number): string {
  if (gapPct < 0) return `${gapPct > -0.001 ? '<0.001%' : pct(-gapPct)} excess supply`;
  return `${gapPct < 0.001 ? '>99.999%' : pct(100 - gapPct)} supply covered`;
}

export function freshEstimateDetail(value: number, estimate: FreshEstimate): string {
  const { ageUpperPct, unresolvedSupplyPct, supplyGapPct } = estimate;
  const coverage = supplyGapPct === undefined ? '' : supplyCoverage(supplyGapPct);
  if (ageUpperPct === undefined || unresolvedSupplyPct === undefined) return coverage;
  const bounds = `${Number((estimate.ageLowerPct ?? value).toFixed(8))}%–${Number(ageUpperPct.toFixed(8))}%`;
  const unknown = `${Number(unresolvedSupplyPct.toPrecision(6))}% supply with unknown age`;
  const assumed = estimate.assumed30dSupplyPct === undefined ? '' : ` · ${Number(estimate.assumed30dSupplyPct.toPrecision(6))}% of supply assigned age 30D`;
  return `${bounds} · ${unknown}${assumed}${coverage ? ` · ${coverage}` : ''}`;
}

export function freshReading(value: number, estimate: FreshEstimate, showDetail = false): string {
  if (estimate.supplyGapPct === undefined && estimate.ageUpperPct === undefined) return pct(value);
  return `≈${pct(value)}${showDetail ? ` · ${freshEstimateDetail(value, estimate)}` : ''}`;
}

/** Full token-unit balance with comma grouping; retain the shortest exact JS number text. */
export function tokenAmount(value?: number): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const [coefficient, exponentText] = value.toString().toLowerCase().split('e');
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  const negative = coefficient!.startsWith('-');
  const unsigned = negative ? coefficient!.slice(1) : coefficient!;
  const [whole, fraction = ''] = unsigned.split('.');
  const digits = `${whole}${fraction}`;
  const decimalPlaces = fraction.length - exponent;
  const integer = decimalPlaces <= 0
    ? `${digits}${'0'.repeat(-decimalPlaces)}`
    : decimalPlaces >= digits.length
      ? '0'
      : digits.slice(0, digits.length - decimalPlaces);
  const fractional = decimalPlaces <= 0
    ? ''
    : decimalPlaces >= digits.length
      ? `${'0'.repeat(decimalPlaces - digits.length)}${digits}`
      : digits.slice(digits.length - decimalPlaces);
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const trimmedFraction = fractional.replace(/0+$/, '');
  return `${negative ? '-' : ''}${grouped}${trimmedFraction ? `.${trimmedFraction}` : ''}`;
}

/**
 * Balance-chart extremes (top-100 total balance, token units): "831.1M / 819.2M"
 * (đỉnh / đáy). "—" when the window has no crawled data yet.
 */
/** Bal = đỉnh ÷ đáy; "—" khi thiếu data. */
export function balRange(r?: BalRange): string {
  if (!r || r.trough === 0) return '—';
  return fmtNum(r.peak / r.trough);
}

const UI_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const dateFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: UI_TIME_ZONE,
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});
const dateTimeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: UI_TIME_ZONE,
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const timeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: UI_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function displayDate(value: number | string): Date | null {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function formatTimestamp(value: number | string): string {
  const date = displayDate(value);
  return date ? dateTimeFormatter.format(date) : '—';
}

export function formatTime(value: number | string): string {
  const date = displayDate(value);
  return date ? timeFormatter.format(date) : '—';
}

/** Date portion of a timestamp, formatted in UTC+7. */
export function fmtDate(value: number | string): string {
  const date = displayDate(value);
  return date ? dateFormatter.format(date) : '—';
}

/**
 * Compact relative age, largest sensible unit only: 12m ago, 5h 12m ago, 3d 4h ago.
 * Empty string when there is no timestamp (ts <= 0).
 */
export function ago(ts: number, now: number = Date.now()): string {
  if (ts <= 0) return '';
  const mins = Math.max(0, Math.floor((now - ts) / 60_000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m ago`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h ago`;
}
