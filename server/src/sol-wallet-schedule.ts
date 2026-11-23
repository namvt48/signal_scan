import { log } from './log.js';
import { runSolWalletSync } from './sol-wallet-sync.js';

const SYNC_INTERVAL_MS = 4 * 60 * 60 * 1000;

export function msUntilNextUtcSync(now = Date.now()): number {
  return SYNC_INTERVAL_MS - now % SYNC_INTERVAL_MS;
}

export interface SolWalletScheduleOptions {
  now?: () => number;
  run?: () => Promise<unknown>;
  setTimer?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

/** Arms the next 4-hour UTC boundary; returned stop function clears the timer. */
export function startSolWalletSync(options: SolWalletScheduleOptions = {}): () => void {
  const now = options.now ?? Date.now;
  const run = options.run ?? runSolWalletSync;
  const setTimer = options.setTimer ?? setTimeout;
  const clearTimer = options.clearTimer ?? clearTimeout;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    if (stopped) return;
    timer = setTimer(() => {
      timer = undefined;
      void run().catch((error: unknown) => log.error('[sol-wallet-sync] scheduled run failed', error)).finally(() => arm());
    }, msUntilNextUtcSync(now()));
    timer.unref?.();
  };
  arm();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };
}
