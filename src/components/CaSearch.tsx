import { CircleNotch, MagnifyingGlass } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import type { CaSearchResult } from '../types';
import { dataStore } from '../services/dataStore';
import { TokenAvatar } from './ui';

export function trackingLabel(status: string): string {
  if (status === 'inactive') return 'Stopped tracking';
  if (status === 'active') return 'Tracking';
  if (status === 'queued') return 'Queued';
  return `Status: ${status}`;
}

interface CaSearchProps {
  onSelect: (row: CaSearchResult) => void;
  navigationPending?: boolean;
}

export default function CaSearch({ onSelect, navigationPending = false }: CaSearchProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<CaSearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const normalized = query.trim();
  const busy = loading || navigationPending;

  useEffect(() => {
    if (normalized.length < 2) {
      setResults([]);
      setLoading(false);
      setError('');
      setActiveIndex(-1);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError('');
    const timer = window.setTimeout(() => {
      void dataStore.searchTrackedCas(normalized, controller.signal).then((rows) => {
        setResults(rows);
        setActiveIndex(-1);
      }).catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setResults([]);
        setError(reason instanceof Error ? reason.message : 'Không thể tìm CA.');
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [normalized]);

  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, []);

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') {
      if (open) {
        event.preventDefault();
        setOpen(false);
      }
      return;
    }
    if (event.key === 'ArrowDown' && results.length) {
      event.preventDefault();
      setOpen(true);
      const next = Math.min(activeIndex + 1, results.length - 1);
      setActiveIndex(next);
      optionRefs.current[next]?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'ArrowUp' && results.length) {
      event.preventDefault();
      const next = Math.max(activeIndex - 1, 0);
      setActiveIndex(next);
      optionRefs.current[next]?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && activeIndex >= 0) {
      event.preventDefault();
      onSelect(results[activeIndex]);
      setOpen(false);
    }
  }

  const showPanel = open && normalized.length >= 2;
  return (
    <div ref={root} className="relative z-30 mb-5 w-full sm:ml-auto sm:max-w-xl">
      <div className="flex h-11 items-center gap-2 rounded-xl border border-line bg-surface px-3 focus-within:border-ink/40 focus-within:ring-2 focus-within:ring-accent/60">
        {busy ? (
          <CircleNotch
            size={24}
            weight="bold"
            className="shrink-0 text-ink motion-safe:animate-spin"
            aria-hidden="true"
          />
        ) : (
          <MagnifyingGlass size={18} className="shrink-0 text-muted" aria-hidden="true" />
        )}
        <input
          ref={input}
          id="ca-search"
          type="search"
          autoComplete="off"
          role="combobox"
          aria-label="Search by ticker or address"
          aria-busy={busy}
          aria-autocomplete="list"
          aria-expanded={showPanel}
          aria-controls="ca-search-results"
          aria-activedescendant={activeIndex >= 0 ? `ca-search-option-${activeIndex}` : undefined}
          placeholder="Enter ticker or address…"
          value={query}
          onFocus={() => setOpen(true)}
          onChange={(event) => { setQuery(event.target.value); setOpen(true); }}
          onKeyDown={handleKeyDown}
          className="min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-muted/70"
        />
      </div>
      {navigationPending && !showPanel && (
        <div role="status" aria-live="polite" className="absolute left-0 right-0 top-full mt-2 rounded-xl border border-line bg-surface px-3 py-3 text-sm font-medium text-ink shadow-xl">
          Moving to Dashboard…
        </div>
      )}
      {showPanel && (
        <div id="ca-search-results" role="listbox" aria-label="CA search results" className="absolute left-0 right-0 top-full mt-2 max-h-[min(24rem,60vh)] overflow-y-auto rounded-xl border border-line bg-surface p-1.5 shadow-xl">
          {normalized.length < 2 ? null : loading ? (
            <p role="status" className="px-3 py-4 text-center text-sm font-medium text-ink">
              Searching…
            </p>
          ) : error ? (
            <p role="alert" className="px-3 py-4 text-center text-sm text-neg">{error}</p>
          ) : results.length === 0 ? (
            <p role="status" className="px-3 py-4 text-center text-sm text-muted">No matching CAs found.</p>
          ) : results.map((row, index) => (
            <button
              key={`${row.chain}:${row.address}`}
              id={`ca-search-option-${index}`}
              ref={(element) => { optionRefs.current[index] = element; }}
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => { setOpen(false); onSelect(row); }}
              className={`flex w-full min-w-0 items-center gap-3 rounded-lg px-2.5 py-2 text-left hover:bg-hover ${index === activeIndex ? 'bg-hover' : ''}`}
            >
              <TokenAvatar iconUrl={row.iconUrl} symbol={row.symbol ?? undefined} ca={row.address} />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="truncate text-sm font-bold text-ink">{row.symbol ? `$${row.symbol}` : '—'}</span>
                  <span className="shrink-0 rounded-md bg-surface2 px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted">{row.chain}</span>
                </span>
                <span className="block truncate font-mono text-xs text-muted">{row.address}</span>
              </span>
              <span className={`shrink-0 rounded-full px-2 py-1 text-[10px] font-semibold ${row.status === 'inactive' ? 'bg-surface2 text-muted' : row.status === 'active' ? 'bg-pos/10 text-pos' : 'bg-accent/30 text-ink'}`}>
                {trackingLabel(row.status)}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
