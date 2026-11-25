import { canonicalCa, type Chain } from './shared/chain.js';
import { getDb } from './db.js';

export const TOKEN_DESCRIPTION_SUMMARY_MAX_LENGTH = 2_000;
export const TOKEN_DESCRIPTION_DETAILS_MAX_LENGTH = 100_000;

export interface TokenDescription {
  chain: Chain;
  ca: string;
  summary: string;
  details: string;
  updated_at?: number;
}

export interface TokenDescriptionHistoryEntry {
  id: number;
  chain: Chain;
  ca: string;
  summary: string;
  details: string;
  author: string;
  created_at: number;
}

export type TokenDescriptionParseResult =
  | { summary: string; details: string }
  | { error: string };

export function parseTokenDescription(body: unknown): TokenDescriptionParseResult {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { error: 'body must be a JSON object' };
  }
  const value = body as Record<string, unknown>;
  if (Object.keys(value).some((key) => key !== 'summary' && key !== 'details') ||
      typeof value.summary !== 'string' || value.summary.length > TOKEN_DESCRIPTION_SUMMARY_MAX_LENGTH ||
      typeof value.details !== 'string' || value.details.length > TOKEN_DESCRIPTION_DETAILS_MAX_LENGTH) {
    return { error: 'summary must be a string up to 2000 characters and details must be a string up to 100000 characters' };
  }
  return { summary: value.summary, details: value.details };
}

export function getTokenDescription(address: string, chain: Chain): TokenDescription | undefined {
  const ca = canonicalCa(address, chain);
  return getDb().prepare('SELECT chain, ca, summary, details, updated_at FROM token_descriptions WHERE chain = ? AND ca = ?')
    .get(chain, ca) as TokenDescription | undefined;
}

export function allTokenDescriptions(): Map<string, TokenDescription> {
  const rows = getDb().prepare('SELECT chain, ca, summary, details, updated_at FROM token_descriptions').all() as TokenDescription[];
  const map = new Map<string, TokenDescription>();
  for (const row of rows) {
    map.set(`${row.chain}:${canonicalCa(row.ca, row.chain)}`, row);
  }
  return map;
}

export function setTokenDescription(address: string, chain: Chain, summary: string, details: string, author = ''): TokenDescription {
  const ca = canonicalCa(address, chain);
  const now = Date.now();
  const db = getDb();
  db.transaction(() => {
    db.prepare(`INSERT INTO token_descriptions (chain, ca, summary, details, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(chain, ca) DO UPDATE SET summary = excluded.summary, details = excluded.details, updated_at = excluded.updated_at`)
      .run(chain, ca, summary, details, now);
    db.prepare(`INSERT INTO token_description_history (chain, ca, summary, details, author, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(chain, ca, summary, details, author, now);
  })();
  return { chain, ca, summary, details, updated_at: now };
}

export function getTokenDescriptionHistory(address: string, chain: Chain, limit = 50): TokenDescriptionHistoryEntry[] {
  const ca = canonicalCa(address, chain);
  return getDb().prepare('SELECT id, chain, ca, summary, details, author, created_at FROM token_description_history WHERE chain = ? AND ca = ? ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(chain, ca, limit) as TokenDescriptionHistoryEntry[];
}
