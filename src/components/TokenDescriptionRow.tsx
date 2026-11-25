import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { Chain, TokenDescription } from '../types';
import { dataStore } from '../services/dataStore';
const DESCRIPTION_URL_PATTERN = /https?:\/\/[^\s<>"'`]+/giu;

function splitTrailingUrlPunctuation(candidate: string): { url: string; punctuation: string } {
  let end = candidate.length;
  while (end > 0 && /[.,!?;:]/u.test(candidate[end - 1] ?? '')) end -= 1;

  const counts = new Map<string, number>();
  for (const char of candidate.slice(0, end)) {
    if ('()[]{}'.includes(char)) counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  while (end > 0) {
    const closing = candidate[end - 1] ?? '';
    const opening = closing === ')' ? '(' : closing === ']' ? '[' : closing === '}' ? '{' : undefined;
    if (!opening || (counts.get(closing) ?? 0) <= (counts.get(opening) ?? 0)) break;
    counts.set(closing, (counts.get(closing) ?? 1) - 1);
    end -= 1;
  }
  return { url: candidate.slice(0, end), punctuation: candidate.slice(end) };
}

function LinkedDescription({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  const pattern = new RegExp(DESCRIPTION_URL_PATTERN);
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    const rawUrl = match[0];
    const { url, punctuation } = splitTrailingUrlPunctuation(rawUrl);
    if (!url) continue;

    parts.push(text.slice(cursor, match.index));
    let safeUrl = false;
    try {
      const parsed = new URL(url);
      safeUrl = (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.hostname.length > 0 && !parsed.username && !parsed.password;
    } catch {
      safeUrl = false;
    }

    if (safeUrl) {
      parts.push(
        <a
          key={`${match.index}-${url}`}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-pos underline decoration-pos/50 underline-offset-2 hover:text-ink"
        >
          {url}
        </a>,
      );
    } else {
      parts.push(url);
    }
    parts.push(punctuation);
    cursor = match.index + rawUrl.length;
  }

  parts.push(text.slice(cursor));
  return <>{parts}</>;
}

type Placement = { left: number; top: number; width: number; side: 'above' | 'below' };

function useTokenDescription(ca: string, chain: Chain, target: RefObject<HTMLDivElement | null>, refreshKey: number) {
  const [description, setDescription] = useState<TokenDescription | null>();

  useEffect(() => {
    const element = target.current;
    if (!element) return;
    let active = true;
    const load = () => {
      void dataStore.getTokenDescription(ca, chain)
        .then((value) => { if (active) setDescription(value); })
        .catch(() => { if (active) setDescription(null); });
    };
    if (!('IntersectionObserver' in window)) {
      load();
      return () => { active = false; };
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        load();
      }
    }, { rootMargin: '180px 0px' });
    observer.observe(element);
    return () => { active = false; observer.disconnect(); };
  }, [ca, chain, target, refreshKey]);

  return description;
}

function measurePlacement(anchor: HTMLElement, popup: HTMLElement): Placement {
  const rect = anchor.getBoundingClientRect();
  const width = Math.min(620, window.innerWidth - 24);
  const height = Math.min(popup.scrollHeight, window.innerHeight - 24);
  const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
  const side = rect.bottom + height + 12 <= window.innerHeight ? 'below' : 'above';
  const top = side === 'below' ? rect.bottom + 8 : Math.max(12, rect.top - height - 8);
  return { left, top, width, side };
}

export function TokenDescriptionSummary({
  ca,
  chain,
  symbol,
  refreshKey,
}: {
  ca: string;
  chain: Chain;
  symbol?: string;
  refreshKey: number;
}) {
  const anchorRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const description = useTokenDescription(ca, chain, anchorRef, refreshKey);
  const tooltipId = useId();
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<Placement | null>(null);
  useEffect(() => {
    setOpen(false);
    setPlacement(null);
  }, [refreshKey]);

  useEffect(() => {
    if (!open) return;
    const update = () => {
      if (anchorRef.current && popupRef.current) setPlacement(measurePlacement(anchorRef.current, popupRef.current));
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open]);

  useEffect(() => () => {
    clearTimeout(timerRef.current);
    timerRef.current = undefined;
  }, []);

  const clearCloseTimer = () => {
    clearTimeout(timerRef.current);
    timerRef.current = undefined;
  };
  const keepOpen = () => {
    clearCloseTimer();
    setOpen(true);
  };
  const closeLater = () => {
    clearCloseTimer();
    timerRef.current = setTimeout(() => setOpen(false), 140);
  };
  const details = description?.details.trim() || 'No additional details provided.';

  const hasSummary = Boolean(description?.summary.trim());
  return (
    <>
      <div
        ref={anchorRef}
        className={hasSummary ? 'signal-description-inline' : 'signal-description-pending'}
        aria-hidden={!hasSummary}
        onMouseEnter={keepOpen}
        onMouseLeave={closeLater}
        onFocusCapture={keepOpen}
        onBlurCapture={(event) => {
          const target = event.relatedTarget;
          if (target instanceof Node && (anchorRef.current?.contains(target) || popupRef.current?.contains(target))) return;
          closeLater();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(false);
        }}
      >
        {hasSummary && description && (
          <div className="group flex w-full items-center gap-2 rounded-sm text-left text-[15px] leading-[23px] text-ink/90 transition-colors hover:text-ink">
            <span className="min-w-0 flex-1 truncate font-semibold group-hover:text-ink">
              <LinkedDescription text={description.summary} />
            </span>
            <button
              type="button"
              aria-label={`View CA description for ${symbol ? `$${symbol.toUpperCase()}` : ca}`}
              aria-expanded={open}
              aria-controls={open ? tooltipId : undefined}
              aria-describedby={open ? tooltipId : undefined}
              className="shrink-0 rounded-sm font-mono text-[11px] text-pos/70 outline-none focus-visible:ring-2 focus-visible:ring-pos/40"
              onClick={() => {
                clearCloseTimer();
                setOpen((current) => !current);
              }}
              title="Hover or focus to read the full CA description"
            >
              <span aria-hidden>↗</span>
            </button>
          </div>
        )}
      </div>
      {open && hasSummary && description && createPortal(
        <div
          ref={popupRef}
          id={tooltipId}
          role="region"
          aria-label={`CA description for ${symbol ? `$${symbol.toUpperCase()}` : ca}`}
          className={`note-pop token-description-pop ${placement?.side ?? 'below'}`}
          style={placement ? { left: placement.left, top: placement.top, width: placement.width } : undefined}
          onMouseEnter={keepOpen}
          onMouseLeave={closeLater}
          onFocusCapture={keepOpen}
          onBlurCapture={(event) => {
            const target = event.relatedTarget;
            if (target instanceof Node && (anchorRef.current?.contains(target) || popupRef.current?.contains(target))) return;
            closeLater();
          }}
        >
          <div className="token-description-pop-content">
            <div className="token-description-pop-head">
              <span>{symbol ? `$${symbol.toUpperCase()}` : 'CA description'}</span>
              <span className="token-description-chain">{chain}</span>
            </div>
            <div className="token-description-pop-body"><LinkedDescription text={details} /></div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
