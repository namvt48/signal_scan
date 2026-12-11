// From server/: ./node_modules/.bin/tsx scripts/import-fomo-sol-links.ts --db /path/to/existing.sqlite [--input links.json] [--apply]
// No API, app startup or migrations. Dry runs take a read-only snapshot; applies reserve the writer before planning.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { normalizeFomoIdentity } from '../src/fomo-native-aliases.js';
import { isSolanaAddress } from '../src/shared/chain.js';

type InputLink = { handle: string; address: string };
type Owner = { id: string; handle: string };
type Decision = { owner: Owner; address: string; status: 'already-linked' | 'would-add' | 'added' };

function parseBatch(value: unknown): InputLink[] {
  if (!Array.isArray(value) || !value.length) throw new Error('Expected a non-empty array of SOL links');
  return value.map((row: unknown, i) => {
    if (!row || typeof row !== 'object' || !('handle' in row) || !('address' in row) || Object.keys(row).length !== 2) {
      throw new Error(`Row ${i + 1}: expected exactly {handle, address}`);
    }
    if (typeof row.handle !== 'string' || !normalizeFomoIdentity(row.handle)) throw new Error(`Row ${i + 1}: invalid handle`);
    if (typeof row.address !== 'string' || !isSolanaAddress(row.address)) throw new Error(`Row ${i + 1}: invalid SOL address (expected base58, 32 bytes)`);
    return { handle: row.handle, address: row.address };
  });
}

function planBatch(db: Database.Database, batch: InputLink[]): Decision[] {
  // Never resolve by display name, native alias or first match. Even an exact spelling is unsafe on a normalized collision.
  const handles = new Map<string, Owner | null>();
  for (const owner of db.prepare<[], Owner>('SELECT id, handle FROM fomo_users').iterate()) {
    const key = normalizeFomoIdentity(owner.handle);
    handles.set(key, handles.has(key) ? null : owner);
  }
  const owners = db.prepare<[string, string], { id: string; linked: number }>(`
    SELECT fomo_user_id AS id, 1 AS linked FROM fomo_user_wallets WHERE chain = 'sol' AND address = ?
    UNION ALL SELECT id, 0 AS linked FROM fomo_users WHERE trim(wallet_solana) = ?`);
  const plan = new Map<string, Decision>();
  for (const { handle, address } of batch) {
    const owner = handles.get(normalizeFomoIdentity(handle));
    if (!owner) throw new Error(`${owner === null ? 'Ambiguous' : 'Missing'} FOMO handle: ${handle}`);
    const previous = plan.get(address);
    if (previous) {
      if (previous.owner.id !== owner.id) throw new Error(`Batch owner conflict: ${address} requested by ${previous.owner.handle} and ${owner.handle}`);
      continue;
    }
    let linked = false;
    for (const current of owners.iterate(address, address)) {
      if (current.id !== owner.id) throw new Error(`${address} already owned by ${current.id}, not ${owner.handle}`);
      if (current.linked) linked = true;
    }
    plan.set(address, { owner, address, status: linked ? 'already-linked' : 'would-add' });
  }
  return [...plan.values()];
}

export function importSolLinks(args: string[]) {
  const { values } = parseArgs({ args, options: { db: { type: 'string' }, input: { type: 'string' }, apply: { type: 'boolean', default: false } } });
  if (!values.db || values.db === ':memory:') throw new Error('--db must specify an existing database file');
  const source = values.input ?? new URL('../../fomo/manual-sol-wallet-links.json', import.meta.url);
  const batch = parseBatch(JSON.parse(readFileSync(source, 'utf8')));
  const db = new Database(values.db, { fileMustExist: true, readonly: !values.apply });
  try {
    const tx = db.transaction(() => {
      const plan = planBatch(db, batch);
      if (!values.apply) return plan;
      const insert = db.prepare(`INSERT INTO fomo_user_wallets (id, fomo_user_id, chain, address, source, created_at)
        VALUES (?, ?, 'sol', ?, 'manual', ?)`);
      return plan.map((link): Decision => {
        if (link.status === 'already-linked') return link;
        insert.run(randomUUID(), link.owner.id, link.address, Date.now());
        return { ...link, status: 'added' };
      });
    });
    return { mode: values.apply ? 'apply' : 'dry-run', links: values.apply ? tx.immediate() : tx.deferred() };
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(importSolLinks(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
