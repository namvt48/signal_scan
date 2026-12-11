import { CHAINS, type FomoUserWallet } from '../types';

function isFomoUserWallet(value: unknown): value is FomoUserWallet {
  return typeof value === 'object' && value !== null
    && 'chain' in value && CHAINS.some((chain) => chain === value.chain)
    && 'address' in value && typeof value.address === 'string' && value.address.length > 0;
}

export function parseFomoUserWallets(value: unknown): FomoUserWallet[] {
  if (!Array.isArray(value) || !value.every(isFomoUserWallet)) throw new Error('Invalid linked wallet list.');
  return value;
}
