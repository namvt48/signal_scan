// FW is token supply held by material fresh wallets, not the share of holder addresses.
export const FW_DAY_MS = 86_400_000;
export const FW_MIN_SHARE_DENOMINATOR = 100_000; // 1 / 100,000 of total supply = 0.001%.
const RAW_SHARE_DENOMINATOR = BigInt(FW_MIN_SHARE_DENOMINATOR);

/** Both amounts are in the token's smallest unit; callers have validated positive supply. */
export function isMaterialHolding(balance: bigint, supply: bigint): boolean {
  return balance * RAW_SHARE_DENOMINATOR >= supply;
}

export function freshInWholeDays(firstTxMs: number, asOfMs: number, days: number): boolean {
  return Math.floor((asOfMs - firstTxMs) / FW_DAY_MS) <= days;
}
