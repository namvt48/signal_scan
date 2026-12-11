import { HttpError } from '../ratelimit/types.js';
import { readFwBody } from './solana-fw-control.js';

export type LfMethod = 'getSlot' | 'getBlockTime' | 'getBlocks' | 'getBlocksWithLimit' |
  'getBlock' | 'getTransaction' | 'getSignaturesForAddress';
export type LfRequest = { jsonrpc: '2.0'; id: 1; method: LfMethod; params: unknown[] };
export type LfReply = { status: number; body: string; retryAfter?: number };

export function lfFailure(status: number, retryAfter?: number, code = -32000): LfReply {
  return { status, retryAfter, body: JSON.stringify({ jsonrpc: '2.0', id: 1,
    error: { code, message: 'Solana RPC request failed' } }) };
}

/** Let the shared limiter arm its ordinary 429 gate, without retrying or losing the RPC code. */
export class LfThrottle extends HttpError {
  constructor(readonly reply: LfReply) { super(429, String(reply.retryAfter ?? 30), 'solana rpc rate limited'); }
}

function delaySeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const delay = /^\d+$/.test(header) ? Number(header) :
    /^[A-Za-z]{3}, /.test(header) ? Math.ceil((Date.parse(header) - Date.now()) / 1000) : NaN;
  return Number.isSafeInteger(delay) && delay >= 0 && delay <= 8_000_000_000_000 ? Math.max(1, delay) : undefined;
}

// Same decoded body ceiling as watchers/sol_lf/transport.py. Error pages never require a block-sized allocation.
const MAX_BODY = 32 * 1024 * 1024;
export type LfWire = { status: number; ok: boolean; text: string; json: unknown; retryAfter?: number };
export async function readLfWire(url: string, payload: LfRequest, signal: AbortSignal): Promise<LfWire> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload), redirect: 'error', signal });
  const retryAfter = delaySeconds(res.headers.get('retry-after'));
  const text = await readFwBody(res, signal, res.ok ? MAX_BODY : 64 * 1024).catch((err: unknown) => {
    // A broken or oversized error page must not turn a known 429 into an ungated network error.
    if (res.ok) throw err;
    return '';
  });
  let json: unknown;
  try { json = JSON.parse(text); } catch { /* Non-JSON upstream errors are never forwarded. */ }
  return { status: res.status, ok: res.ok, text, json, retryAfter };
}

/** Validate the envelope, but never reserialize a result: u64 lamports can exceed JS integer precision. */
export function lfWireReply(wire: LfWire): { reply: LfReply; success: boolean; code?: number } {
  const { json, status, retryAfter } = wire;
  const obj = json && typeof json === 'object' && !Array.isArray(json) ? json as Record<string, unknown> : null;
  const valid = obj?.jsonrpc === '2.0' && obj.id === 1;
  if (wire.ok && valid && 'result' in obj && Object.keys(obj).length === 3) {
    return { reply: { status: 200, body: wire.text }, success: true };
  }
  const err = valid && !('result' in obj) && obj.error && typeof obj.error === 'object' ? obj.error : null;
  const code = err && 'code' in err && typeof err.code === 'number' && Number.isSafeInteger(err.code) ? err.code : undefined;
  const safeStatus = wire.ok && code !== undefined ? 200 : [400, 413, 429, 500, 502, 503, 504, 529].includes(status) ? status : 502;
  return { reply: lfFailure(safeStatus, retryAfter, code), success: false, code };
}
