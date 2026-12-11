import { DEFAULT_SOLANA_RPC_URL } from '../config.js';
import { EVM_CHAINS } from '../shared/chain.js';
import { rpcKeyEntry, type RpcKeyEntry } from '../shared/rpc-key.js';
import { evmFwRpcOverride, evmRpcEndpoints, KEYLESS_RPC } from './evm.js';
import { solanaRpcEndpoints } from './solana.js';

/** Reads configuration, not request counters: a newly mounted or idle key is immediately visible. */
export function snapshotRpcKeys(solanaEndpoints: readonly string[] = solanaRpcEndpoints()): RpcKeyEntry[] {
  const entries: RpcKeyEntry[] = [];
  for (const [i, endpoint] of solanaEndpoints.entries()) {
    const entry = rpcKeyEntry('sol', endpoint, i + 1, DEFAULT_SOLANA_RPC_URL);
    if (entry) entries.push(entry);
  }
  for (const chain of EVM_CHAINS) {
    const endpoints = evmRpcEndpoints(chain);
    const keyless = KEYLESS_RPC[chain];
    for (const [i, endpoint] of endpoints.entries()) {
      const entry = rpcKeyEntry(chain, endpoint, i + 1, keyless);
      if (entry) entries.push(entry);
    }
    // With no override FW uses the holdings pool. An explicit override is the sole FW endpoint.
    const override = evmFwRpcOverride(chain);
    if (override && override !== endpoints[0]) {
      const entry = rpcKeyEntry(chain, override, 1, keyless);
      if (entry) entries.push(entry);
    }
  }
  return entries;
}
