import { useEffect, useState, type FormEvent } from 'react';
import { dataStore } from '../services/dataStore';
import { CHAINS, type Chain, type FomoUser, type FomoUserWallet } from '../types';
import { Button, Modal, Select, TextField } from './ui';

interface WalletModalProps {
  user: FomoUser;
  canAdd: boolean;
  onClose: () => void;
}

export function FomoUserWalletModal({ user, canAdd, onClose }: WalletModalProps) {
  const [wallets, setWallets] = useState<FomoUserWallet[] | null>(null);
  const [chain, setChain] = useState<Chain>('sol');
  const [address, setAddress] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    dataStore.listFomoUserWallets(user.id).then((links) => {
      if (active) setWallets(links);
    }).catch((err: unknown) => {
      if (active) setError(err instanceof Error ? err.message : String(err));
    });
    return () => { active = false; };
  }, [user.id, attempt]);

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const trimmed = address.trim();
    if (!canAdd || wallets === null || saving || !trimmed) return;
    setError('');
    setStatus('');
    setSaving(true);
    try {
      setWallets(await dataStore.addFomoUserWallet(user.id, { chain, address: trimmed }));
      setAddress('');
      setStatus('Wallet linked.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title={`Linked wallets for ${user.handle}`} onClose={onClose} className="max-h-full overflow-y-auto">
      <p className="mb-3 text-xs text-muted">These links are separate from the primary wallets on the profile.</p>
      {wallets === null ? (
        error ? <Button variant="ghost" onClick={() => { setError(''); setAttempt((n) => n + 1); }}>Retry loading wallets</Button> : <p role="status" className="text-xs text-muted">Loading wallets…</p>
      ) : wallets.length === 0 ? <p className="text-xs text-muted">No linked wallets.</p> : (
        <ul aria-label="Linked wallets" className="max-h-56 space-y-2 overflow-y-auto">
          {wallets.map((wallet) => (
            <li key={`${wallet.chain}:${wallet.address}`} className="flex items-baseline gap-2 text-xs">
              <span className="font-medium uppercase text-muted">{wallet.chain}</span>
              <code className="break-all text-ink">{wallet.address}</code>
            </li>
          ))}
        </ul>
      )}
      {canAdd && wallets !== null && (
        <form onSubmit={add} aria-label="Link a wallet" className="mt-4 space-y-3 border-t border-line pt-4">
          <div className="flex items-end gap-2">
            <label className="grid gap-1 text-xs text-ink2">Chain
              <Select value={chain} onChange={(e) => setChain(e.target.value as Chain)} disabled={saving}>
                {CHAINS.map((c) => <option key={c} value={c}>{c.toUpperCase()}</option>)}
              </Select>
            </label>
            <label className="grid min-w-0 flex-1 gap-1 text-xs text-ink2">Wallet address
              <TextField value={address} onChange={(e) => setAddress(e.target.value)} autoComplete="off" spellCheck={false} required disabled={saving} className="font-mono" />
            </label>
          </div>
          <Button type="submit" disabled={saving || !address.trim()}>{saving ? 'Adding…' : 'Add wallet'}</Button>
        </form>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-neg">{error}</p>}
      <p role="status" className="text-xs text-pos">{status}</p>
    </Modal>
  );
}
