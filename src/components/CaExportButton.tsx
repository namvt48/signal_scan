import { ArrowLineDown, SpinnerGap } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { IconButton } from './ui';
import { requestCaExport } from '../services/restDataStore';

export interface CaExportAlert {
  kind: 'success' | 'error';
  message: string;
}

interface CaExportButtonProps {
  onAlert: (alert: CaExportAlert) => void;
}

const MAX_WAIT_MS = 16 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 30_000;

function retryDelay(response: Response): number {
  const header = response.headers.get('Retry-After');
  if (!header) return 1000;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 1000;
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const finish = () => {
      signal.removeEventListener('abort', abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function safeFilename(): string {
  const date = new Date().toISOString().slice(0, 10);
  return `signal-scan-cas-${date}.csv`;
}

export default function CaExportButton({ onAlert }: CaExportButtonProps) {
  const [busy, setBusy] = useState(false);
  const [retryUntil, setRetryUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const busyRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const deadlineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const downloadUrlsRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      if (deadlineTimerRef.current !== null) clearTimeout(deadlineTimerRef.current);
      for (const [url, timer] of downloadUrlsRef.current) {
        clearTimeout(timer);
        URL.revokeObjectURL(url);
      }
    };
  }, []);

  useEffect(() => {
    if (!retryUntil) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [retryUntil]);

  async function startExport(): Promise<void> {
    if (busyRef.current || retryUntil > Date.now()) return;
    busyRef.current = true;
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    const deadline = Date.now() + MAX_WAIT_MS;
    deadlineTimerRef.current = setTimeout(() => {
      controller.abort(new DOMException('The CA export timed out. Please try again.', 'TimeoutError'));
    }, MAX_WAIT_MS);
    try {
      while (Date.now() < deadline) {
        const response = await requestCaExport(controller.signal);
        if (response.status === 202) {
          const payload: unknown = await response.json();
          if (!payload || typeof payload !== 'object' || !('status' in payload) || payload.status !== 'preparing') {
            throw new Error('The export server returned an invalid preparing response.');
          }
          const delay = Math.min(retryDelay(response), MAX_RETRY_DELAY_MS, deadline - Date.now());
          if (delay <= 0) break;
          await abortableDelay(delay, controller.signal);
          continue;
        }
        if (response.status === 429) {
          const delay = retryDelay(response);
          const until = Date.now() + delay;
          if (mountedRef.current) {
            setRetryUntil(until);
            setNow(Date.now());
            onAlert({ kind: 'error', message: `Export limit reached. Try again in ${Math.ceil(delay / 1000)} seconds.` });
          }
          return;
        }
        if (!response.ok) {
          if (response.status === 403) throw new Error('You do not have permission to export CA data.');
          const detail = await response.text().catch(() => '');
          throw new Error(detail || `Export failed (HTTP ${response.status}).`);
        }
        if (!response.headers.get('content-type')?.toLowerCase().includes('text/csv')) {
          throw new Error('The export response was not CSV.');
        }
        const countText = response.headers.get('X-Export-CA-Count');
        const timestamp = response.headers.get('X-Export-Snapshot-At');
        const count = countText === null ? NaN : Number(countText);
        if (!Number.isSafeInteger(count) || count < 0) throw new Error('The export response has an invalid CA count.');
        if (!timestamp || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(timestamp) || !Number.isFinite(Date.parse(timestamp))) {
          throw new Error('The export response has an invalid snapshot timestamp.');
        }
        const blob = await response.blob();
        if (!blob.size || blob.type && !blob.type.toLowerCase().includes('text/csv')) throw new Error('The export file is empty or invalid.');
        const bytes = new Uint8Array(await blob.slice(0, 3).arrayBuffer());
        if (bytes.length !== 3 || bytes[0] !== 0xef || bytes[1] !== 0xbb || bytes[2] !== 0xbf) {
          throw new Error('The export file is missing its UTF-8 BOM.');
        }
        const downloadUrl = URL.createObjectURL(blob);
        const revokeTimer = setTimeout(() => {
          URL.revokeObjectURL(downloadUrl);
          downloadUrlsRef.current.delete(downloadUrl);
        }, 60_000);
        downloadUrlsRef.current.set(downloadUrl, revokeTimer);
        const link = document.createElement('a');
        link.href = downloadUrl;
        link.download = safeFilename();
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        link.remove();
        if (mountedRef.current) {
          onAlert({ kind: 'success', message: `CSV ready; download started (${count.toLocaleString()} CAs, snapshot ${new Date(timestamp).toLocaleString()}).` });
        }
        return;
      }
      if (!controller.signal.aborted) throw new Error('The CA export is still preparing. Please try again.');
    } catch (error) {
      if (mountedRef.current && (!controller.signal.aborted || (controller.signal.reason instanceof DOMException && controller.signal.reason.name === 'TimeoutError'))) {
        const message = controller.signal.aborted ? String(controller.signal.reason) : error instanceof Error ? error.message : 'The CA export failed.';
        onAlert({ kind: 'error', message });
      }
    } finally {
      clearTimeout(deadlineTimerRef.current);
      if (abortRef.current === controller) abortRef.current = null;
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  const rateLimited = retryUntil > now;
  return (
    <IconButton
      onClick={() => void startExport()}
      disabled={busy || rateLimited}
      aria-label={busy ? 'Preparing CA export' : rateLimited ? `CA export available in ${Math.ceil((retryUntil - now) / 1000)} seconds` : 'Download all CAs as CSV'}
      aria-busy={busy}
      title={rateLimited ? `Try again in ${Math.ceil((retryUntil - now) / 1000)} seconds` : 'Download all CAs as CSV'}
      className={busy || rateLimited ? 'cursor-not-allowed opacity-50' : ''}
    >
      {busy ? <span className="inline-flex animate-spin"><SpinnerGap size={16} /></span> : <ArrowLineDown size={16} />}
    </IconButton>
  );
}
