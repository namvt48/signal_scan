import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { buildSignalPage, type SignalPage, type SignalView } from './signal-page.js';
import type { TokenSignal } from './signals.js';

const CHANGE_INTERVAL_MS = 5_000;
const MAX_AGE_MS = 30_000;

export function signalKey({ chain, ca }: Pick<TokenSignal, 'chain' | 'ca'>): string {
  return `${chain}:${ca}`;
}

export function createDashboardWorkerAssembler(
  workerUrl: URL,
  decorate: (rows: TokenSignal[]) => TokenSignal[],
) {
  let tail = Promise.resolve();
  return (_now: number, allFactors: boolean): Promise<TokenSignal[]> => {
    const task = tail.then(() => new Promise<TokenSignal[]>((resolve, reject) => {
      const worker = new Worker(workerUrl, { workerData: { allFactors } });
      const timer = setTimeout(() => {
        void worker.terminate().catch(reject);
      }, 30_000);
      worker.once('message', (rows: TokenSignal[]) => resolve(rows));
      worker.once('error', reject);
      worker.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Dashboard snapshot worker exited without rows (${code})`));
      });
    })).then(decorate);
    tail = task.then(() => {}, () => {});
    return task;
  };
}

export class DashboardSnapshot {
  readonly version = randomUUID();
  private readonly views = new Map<SignalView, SignalPage>();
  private readonly indexes = new Map<SignalView, Map<string, TokenSignal>>();

  constructor(readonly rows: TokenSignal[], private readonly allFactors: boolean, private readonly showFomo: boolean) {}

  view(view: SignalView): SignalPage {
    const cached = this.views.get(view);
    if (cached) return cached;
    const page = buildSignalPage(this.rows, {
      view, allFactors: this.allFactors, showFomo: this.showFomo, offset: 0, limit: this.rows.length,
    });
    this.views.set(view, page);
    return page;
  }

  select(view: SignalView, keys: string[], append: number, offset: number, headSize: number) {
    const { rows, stats, total } = this.view(view);
    let index = this.indexes.get(view);
    if (!index) {
      index = new Map(rows.map((row) => [signalKey(row), row]));
      this.indexes.set(view, index);
    }
    const selected: TokenSignal[] = [];
    for (const key of new Set(keys)) {
      const row = index.get(key);
      if (row) selected.push(row);
    }
    const seen = new Set(keys);
    const head = offset === 0 ? rows.slice(0, headSize).filter((row) => !seen.has(signalKey(row))) : [];
    for (const row of head) seen.add(signalKey(row));
    const next: TokenSignal[] = [];
    if (append > 0) {
      for (let i = offset; i < rows.length && next.length < append; i++) {
        const row = rows[i];
        if (!seen.has(signalKey(row))) next.push(row);
      }
    }
    return { rows: selected, head, next, stats, total, version: this.version };
  }
}

interface Entry {
  revision: string;
  builtAt: number;
  snapshot: DashboardSnapshot;
}

export function createDashboardSnapshots(
  readRevision: () => string,
  assemble: (now: number, allFactors: boolean) => TokenSignal[] | Promise<TokenSignal[]>,
  showFomo: boolean,
  now = Date.now,
) {
  const entries = new Map<boolean, Entry>();
  const pending = new Map<boolean, Promise<DashboardSnapshot>>();
  let generation = 0;
  const build = (allFactors: boolean): Promise<DashboardSnapshot> => {
    const active = pending.get(allFactors);
    if (active) return active;
    const requestedGeneration = generation;
    const task = Promise.resolve().then(async () => {
      const revision = readRevision();
      const time = now();
      const snapshot = new DashboardSnapshot(await assemble(time, allFactors), allFactors, showFomo);
      snapshot.view('dashboard');
      snapshot.view('rated');
      if (requestedGeneration === generation) entries.set(allFactors, { revision, builtAt: time, snapshot });
      return snapshot;
    }).finally(() => {
      if (pending.get(allFactors) === task) pending.delete(allFactors);
    });
    pending.set(allFactors, task);
    return task;
  };
  return {
    // The market heartbeat must never trigger assembly or indefinitely renew hints from a failed rebuild.
    missingDashboardSolFw(): ReadonlySet<string> {
      const missing = new Set<string>();
      const entry = entries.get(false);
      if (entry && now() - entry.builtAt <= MAX_AGE_MS * 2) {
        for (const row of entry.snapshot.view('dashboard').rows) {
          if (row.chain === 'sol' && !row.gmgnFw) missing.add(row.ca);
        }
      }
      return missing;
    },
    async get(allFactors: boolean): Promise<DashboardSnapshot> {
      for (;;) {
        const cached = entries.get(allFactors);
        if (cached) return cached.snapshot;
        const requestedGeneration = generation;
        const snapshot = await build(allFactors);
        if (requestedGeneration === generation) return snapshot;
      }
    },
    async refresh(allFactors: boolean, onError: (error: unknown) => void): Promise<void> {
      if (pending.has(allFactors)) return;
      try {
        const age = now() - (entries.get(allFactors)?.builtAt ?? -Infinity);
        if (age < CHANGE_INTERVAL_MS) return;
        if (age < MAX_AGE_MS && entries.get(allFactors)?.revision === readRevision()) return;
        await build(allFactors);
      } catch (error) {
        onError(error);
      }
    },
    has(allFactors: boolean): boolean {
      return entries.has(allFactors) || pending.has(allFactors);
    },
    invalidate(): void {
      entries.clear();
      // New reads must not join an assembly that started before the write.
      pending.clear();
      generation++;
    },
  };
}
