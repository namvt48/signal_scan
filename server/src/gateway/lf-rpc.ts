import express, { type Express } from 'express';
import { isSolanaAddress } from '../shared/chain.js';
import { lfFailure, type LfRequest } from '../providers/solana-lf-rpc.js';
import type { SolanaRpcClient } from '../providers/solana.js';

export type LfRpc = Pick<SolanaRpcClient, 'readLfRpc'>;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, ...allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const slot = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const finalized = (v: unknown): v is Record<string, unknown> => record(v) && v.commitment === 'finalized';
const finalOnly = (v: unknown) => finalized(v) && keys(v, 'commitment');
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function signature(v: unknown): boolean {
  if (typeof v !== 'string' || v.length < 64 || v.length > 88) return false;
  let n = 0n;
  for (const ch of v) {
    const digit = alphabet.indexOf(ch);
    if (digit < 0) return false;
    n = n * 58n + BigInt(digit);
  }
  const leading = v.match(/^1*/)?.[0].length ?? 0;
  return leading + (n ? Math.ceil(n.toString(16).length / 2) : 0) === 64;
}

/** Exact bounded shapes sent by origin.py, reserve_history.py, reserve_discovery.py and slot_hint.py. */
function validRequest(v: unknown): v is LfRequest {
  if (!record(v) || !keys(v, 'jsonrpc', 'id', 'method', 'params') || v.jsonrpc !== '2.0' || v.id !== 1 || !Array.isArray(v.params)) return false;
  const [arg, cfg, end] = v.params;
  const len = v.params.length;
  switch (v.method) {
    case 'getSlot': return len === 1 && finalOnly(arg);
    case 'getBlockTime': return len === 1 && slot(arg);
    case 'getBlocks': return len === 3 && slot(arg) && slot(cfg) && cfg >= arg && cfg - arg <= 9 && finalOnly(end);
    case 'getBlocksWithLimit': return len === 3 && slot(arg) && cfg === 1 && finalOnly(end);
    case 'getTransaction': return len === 2 && signature(arg) && finalized(cfg) && cfg.encoding === 'jsonParsed' &&
      cfg.maxSupportedTransactionVersion === 1 && keys(cfg, 'commitment', 'encoding', 'maxSupportedTransactionVersion');
    case 'getBlock': return len === 2 && slot(arg) && finalized(cfg) && cfg.rewards === false && cfg.maxSupportedTransactionVersion === 1 &&
      keys(cfg, 'commitment', 'rewards', 'maxSupportedTransactionVersion', 'transactionDetails', 'encoding') &&
      (cfg.transactionDetails === 'signatures' ? cfg.encoding === undefined :
        (cfg.transactionDetails === 'accounts' || cfg.transactionDetails === 'full') && cfg.encoding === 'jsonParsed');
    case 'getSignaturesForAddress': return len === 2 && typeof arg === 'string' && isSolanaAddress(arg) && finalized(cfg) &&
      keys(cfg, 'commitment', 'limit', 'before') && slot(cfg.limit) && cfg.limit > 0 && cfg.limit <= 1000 &&
      (cfg.before === undefined || signature(cfg.before));
    default: return false;
  }
}

/** Install after /v1 bearer authentication. No cache, no Nansen budget or provider fallback. */
export function mountLfRpc(app: Express, client: () => LfRpc): void {
  const parse = express.json({ limit: 2048, inflate: false });
  app.post('/v1/solana/lf-rpc', (req, res) => {
    if (req.caller !== 'a') { res.status(403).json({ error: 'forbidden' }); return; }
    parse(req, res, (err?: unknown) => {
      if (err || !validRequest(req.body)) { res.status(400).json({ error: 'bad_request' }); return; }
      const disconnected = new AbortController();
      res.once('close', () => disconnected.abort());
      const run = async () => client().readLfRpc(req.body, disconnected.signal);
      void run().catch(() => lfFailure(502)).then(reply => {
        if (res.destroyed) return;
        if (reply.retryAfter !== undefined) res.set('Retry-After', String(reply.retryAfter));
        res.set('Cache-Control', 'no-store').status(reply.status).type('application/json').end(reply.body);
      });
    });
  });
}
