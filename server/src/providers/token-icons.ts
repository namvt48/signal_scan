// Direct-fetchable fallback token icon providers (keyless, no Cloudflare WAF).
//
// Used both immediately on CA add (`kickTokenIcons`) and in the background
// `fallbackIconSweep` to fill missing avatars and upgrade Cloudflare-blocked
// `gmgn.ai/external-res/*` URLs to working CDN images.
//
// Sources:
//   1. Jupiter lite-api (Solana only, batch up to 50 mints):
//      GET https://lite-api.jup.ag/tokens/v2/search?query=<mint1,mint2,...>
//      -> static.datapi.jup.ag/token-icons/...
//   2. GeckoTerminal public API (sol/eth/base/bsc, batch up to 30 addresses):
//      GET https://api.geckoterminal.com/api/v2/networks/<net>/tokens/multi/<ca1,ca2,...>
//      -> assets.geckoterminal.com/...

import { log } from '../log.js';
import { canonicalCa, EVM_ADDRESS, type Chain } from '../shared/chain.js';
import { chunkAddresses, isDirectFetchableIconUrl } from './dexscreener.js';

const JUPITER_SEARCH_URL = 'https://lite-api.jup.ag/tokens/v2/search';
// Jupiter's /tokens/v2/search caps responses at ~20 rows per query.
const JUPITER_BATCH_SIZE = 20;
const GECKO_BASE_URL = 'https://api.geckoterminal.com/api/v2/networks';
const GECKO_BATCH_SIZE = 30;
const FETCH_TIMEOUT_MS = 8_000;

const GECKO_NETWORK: Partial<Record<Chain, string>> = {
  sol: 'solana',
  eth: 'eth',
  base: 'base',
  bsc: 'bsc',
};

interface JupiterTokenRow {
  id?: unknown;
  icon?: unknown;
}

interface GeckoTokenRow {
  attributes?: {
    address?: unknown;
    image_url?: unknown;
  };
}

interface GeckoMultiResponse {
  data?: GeckoTokenRow[];
}

export async function fetchJupiterIcons(
  mints: readonly string[],
  fetcher: typeof fetch = fetch,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (mints.length === 0) return out;
  for (const batch of chunkAddresses(mints, JUPITER_BATCH_SIZE)) {
    try {
      const url = `${JUPITER_SEARCH_URL}?query=${encodeURIComponent(batch.join(','))}`;
      const res = await fetcher(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) continue;
      const body = (await res.json()) as unknown;
      if (!Array.isArray(body)) continue;
      for (const item of body as JupiterTokenRow[]) {
        const id = typeof item?.id === 'string' ? item.id.trim() : '';
        const icon = isDirectFetchableIconUrl(item?.icon);
        if (id && icon) out.set(id, icon);
      }
    } catch (err) {
      log.warn('[token-icons] jupiter batch failed', err instanceof Error ? err.message : String(err));
    }
  }
  return out;
}

export async function fetchGeckoTerminalIcons(
  chain: Chain,
  addresses: readonly string[],
  fetcher: typeof fetch = fetch,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const network = GECKO_NETWORK[chain];
  if (!network || addresses.length === 0) return out;
  for (const batch of chunkAddresses(addresses, GECKO_BATCH_SIZE)) {
    try {
      const url = `${GECKO_BASE_URL}/${network}/tokens/multi/${batch.map(encodeURIComponent).join(',')}`;
      const res = await fetcher(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) continue;
      const body = (await res.json()) as GeckoMultiResponse;
      if (!Array.isArray(body?.data)) continue;
      for (const row of body.data) {
        const rawAddr = typeof row?.attributes?.address === 'string' ? row.attributes.address.trim() : '';
        const rawImg = row?.attributes?.image_url;
        if (!rawAddr || typeof rawImg !== 'string' || rawImg === 'missing.png') continue;
        const icon = isDirectFetchableIconUrl(rawImg);
        if (!icon) continue;
        const canon = EVM_ADDRESS.test(rawAddr) ? rawAddr.toLowerCase() : rawAddr;
        out.set(canon, icon);
      }
    } catch (err) {
      log.warn('[token-icons] geckoterminal batch failed', {
        chain,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}

/**
 * Batch-resolve direct-fetchable icon URLs across chains.
 * Returns Map<`${chain}:${canonicalCa}`, iconUrl>.
 */
export async function fetchFallbackIcons(
  targets: readonly { address: string; chain: Chain }[],
  fetcher: typeof fetch = fetch,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const byChain = new Map<Chain, string[]>();
  for (const t of targets) {
    const canon = canonicalCa(t.address, t.chain);
    const list = byChain.get(t.chain) ?? [];
    list.push(canon);
    byChain.set(t.chain, list);
  }

  // 1. Solana: Jupiter first (high hit rate & generous batching), then GeckoTerminal for misses.
  const solAddrs = byChain.get('sol');
  if (solAddrs && solAddrs.length > 0) {
    const jup = await fetchJupiterIcons(solAddrs, fetcher);
    const remaining: string[] = [];
    for (const addr of solAddrs) {
      const icon = jup.get(addr);
      if (icon) out.set(`sol:${addr}`, icon);
      else remaining.push(addr);
    }
    if (remaining.length > 0) {
      const gecko = await fetchGeckoTerminalIcons('sol', remaining, fetcher);
      for (const [addr, icon] of gecko) out.set(`sol:${addr}`, icon);
    }
  }

  // 2. EVM chains: GeckoTerminal multi-token batch.
  for (const [chain, addrs] of byChain) {
    if (chain === 'sol' || addrs.length === 0) continue;
    const gecko = await fetchGeckoTerminalIcons(chain, addrs, fetcher);
    for (const [addr, icon] of gecko) out.set(`${chain}:${addr}`, icon);
  }

  return out;
}
