import { createHash } from 'node:crypto';
import type { Chain } from './chain.js';

export type RpcKeyVendor = 'Helius' | 'Alchemy' | 'RPC';

/** One configured occurrence; only these fields may leave the process. */
export interface RpcKeyEntry {
  keyId: string;
  endpointId: string;
  vendor: RpcKeyVendor;
  chain: Chain;
  endpointIndex: number; // 1-based within the client pool
}

/** Hash the exact configured URL bytes, as used by RPC usage diagnostics. */
export function rpcEndpointId(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex');
}

const HELIUS_HOST = /(?:^|\.)(?:helius-rpc\.com|helius\.xyz)\.?$/i;
const ALCHEMY_HOST = /(?:^|\.)(?:alchemy\.com|alchemyapi\.io)\.?$/i;

function alchemyApiKey(url: URL): string | null {
  const pathKey = /^\/v2\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  if (pathKey) {
    try { return decodeURIComponent(pathKey); } catch { return null; } // unrecognized encoding: keep the opaque endpoint ID
  }
  for (const [name, value] of url.searchParams) {
    if (/^api[-_]?key$/i.test(name) && value) return value;
  }
  return null;
}

/** Local only: inspect the actual HTTP destination, not substrings of a credential-bearing URL. */
export function rpcEndpointCredential(endpoint: string, keylessOrigin?: string): {
  vendor: RpcKeyVendor; credential: string | null;
} | null {
  let url: URL;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.origin === keylessOrigin && url.pathname === '/' && !url.username && !url.password && !url.search) return null;

  if (HELIUS_HOST.test(url.hostname)) {
    return { vendor: 'Helius', credential: url.searchParams.get('api-key') || null };
  }
  if (ALCHEMY_HOST.test(url.hostname)) {
    return { vendor: 'Alchemy', credential: alchemyApiKey(url) };
  }
  return { vendor: 'RPC', credential: null };
}

export function rpcKeyEntry(chain: Chain, endpoint: string, endpointIndex: number, keylessOrigin?: string): RpcKeyEntry | null {
  const parts = rpcEndpointCredential(endpoint, keylessOrigin);
  if (!parts) return null;
  const endpointId = rpcEndpointId(endpoint);
  // Unknown URL/credential formats (including opaque per-key hostnames) must never merge by guesswork.
  const keyId = parts.credential === null ? endpointId : createHash('sha256')
    .update(parts.vendor).update('\0').update(parts.credential).digest('hex');
  return { keyId, endpointId, vendor: parts.vendor, chain, endpointIndex };
}
