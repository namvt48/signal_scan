import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { ArrowCounterClockwise, Eye, EyeSlash, GearSix, SignOut } from '@phosphor-icons/react';
// Warm the public table chunk during session restoration; data still requires auth.
const loadSignalTable = () => import('./components/SignalTable');
const SignalTable = lazy(loadSignalTable);
const WalletsPage = lazy(() => import('./components/WalletsPage'));
const FomoUsersPage = lazy(() => import('./components/FomoUsersPage'));
const SettingsPanel = lazy(() => import('./components/SettingsPanel'));
import CaExportButton, { type CaExportAlert } from './components/CaExportButton';
import CaSearch, { trackingLabel } from './components/CaSearch';
import { TokenAvatar, Button, IconButton, Modal } from './components/ui';
import type { CaSearchResult, NansenThresholds } from './types';
import { AuthProvider } from './auth/auth-context';
import { useAuth } from './auth/use-auth';
import { SHOW_FOMO } from './config';
import { setAllFactors, useAllFactors } from './services/debugFlags';
import { dataStore, SIGNAL_PAGE_SIZE, type InitialSignalPage } from './services/dataStore';

type Tab = 'dashboard' | 'wallets' | 'rated';
type DashboardRevealTarget = CaSearchResult & { requestId: number };
type ThresholdStatus =
  | { phase: 'saving' | 'refreshing' }
  | { phase: 'save-error' | 'refresh-error'; values: NansenThresholds; message: string };

const TABS: { id: Tab; label: string }[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'rated', label: 'Rated' },
  { id: 'wallets', label: 'Wallets' },
];

/** Brand lockup shared by the header and the full-page auth screens. */
function BrandMark() {
  return (
    <span className="flex items-center gap-3.5">
      <span
        aria-hidden
        className="flex h-[34px] w-[34px] items-center justify-center rounded-lg bg-ink font-mono text-[15px] font-extrabold leading-none text-lime"
      >
        ⌁
      </span>
      <span className="text-[15.5px] font-extrabold tracking-[-0.01em] text-ink">
        signal<span className="font-mono text-[15.5px] font-medium text-muted">_scan</span>
      </span>
    </span>
  );
}

/** Full-page wait while Firebase restores the session — same skeleton pulse as the tables. */
function BootScreen() {
  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-canvas px-4">
      <div className="flex flex-col items-center gap-5">
        <BrandMark />
        <div className="h-3 w-44 animate-pulse rounded bg-surface2" />
      </div>
    </div>
  );
}

function SignInScreen() {
  const { signIn, signInError, clearSignInError } = useAuth();
  const [busy, setBusy] = useState(false);

  async function handleSignIn() {
    setBusy(true);
    clearSignInError();
    try {
      await signIn();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-canvas px-4">
      <div className="w-full max-w-sm rounded-3xl bg-surface p-8 text-center shadow-md">
        <div className="flex justify-center">
          <BrandMark />
        </div>
        <h1 className="mt-6 text-base font-extrabold text-ink">Sign in to continue</h1>
        <p className="mt-1 text-xs text-ink2">This dashboard is restricted to authorized accounts.</p>
        <Button onClick={() => void handleSignIn()} disabled={busy} className="mt-6 h-9 w-full justify-center text-[13px]">
          {busy ? 'Signing in…' : 'Sign in with Google'}
        </Button>
        {signInError && <p className="mt-3 text-xs text-neg">{signInError}</p>}
      </div>
    </div>
  );
}

function NotAuthorizedScreen() {
  const { signOut } = useAuth();
  const [busy, setBusy] = useState(false);

  async function handleSignOut() {
    setBusy(true);
    try {
      await signOut();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-canvas px-4">
      <div className="w-full max-w-sm rounded-3xl bg-surface p-8 text-center shadow-md">
        <div className="flex justify-center">
          <BrandMark />
        </div>
        <h1 className="mt-6 text-base font-extrabold text-ink">Not authorized</h1>
        <p className="mt-1 text-xs text-ink2">Your account isn&apos;t authorized for this dashboard.</p>
        <Button onClick={() => void handleSignOut()} disabled={busy} className="mt-6 h-9 w-full justify-center text-[13px]">
          {busy ? 'Signing out…' : 'Sign out and switch account'}
        </Button>
      </div>
    </div>
  );
}

function DashboardShell() {
  const { user, signOut, role } = useAuth();
  // Token detail page DISABLED — state kept out so no detail query can be triggered.
  // const [selectedToken, setSelectedToken] = useState<{ chain: string; ca: string } | null>(null);
  const [tab, setTab] = useState<Tab>('dashboard');
  const [selectedCa, setSelectedCa] = useState<CaSearchResult | null>(null);
  const [revealTarget, setRevealTarget] = useState<DashboardRevealTarget | null>(null);
  const [navigationPending, setNavigationPending] = useState(false);
  const navigationStartedAtRef = useRef(0);
  const navigationTimerRef = useRef<number | null>(null);
  const cancelNavigationTimer = useCallback(() => {
    if (navigationTimerRef.current !== null) window.clearTimeout(navigationTimerRef.current);
    navigationTimerRef.current = null;
  }, []);
  const revealCounterRef = useRef(0);
  const revealTargetRef = useRef<DashboardRevealTarget | null>(null);
  const [managementView, setManagementView] = useState<'sol' | 'evm' | 'fomo'>('sol');
  // Keep visited tables mounted to preserve sort/filter state. SignalTable
  // pauses inactive polling and reuses fresh rows when a tab is reactivated.
  const [visited, setVisited] = useState<Set<Tab>>(() => new Set<Tab>(['dashboard']));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [thresholdStatus, setThresholdStatus] = useState<ThresholdStatus | null>(null);
  const [thresholdRefresh, setThresholdRefresh] = useState<NansenThresholds>();
  const thresholdBusy = thresholdStatus?.phase === 'saving' || thresholdStatus?.phase === 'refreshing';
  const thresholdFailure = thresholdStatus && 'message' in thresholdStatus ? thresholdStatus : null;
  const [settingsVersion, setSettingsVersion] = useState(0);
  const [viewVersion, setViewVersion] = useState(0);
  const [exportAlert, setExportAlert] = useState<CaExportAlert | null>(null);
  const allFactors = useAllFactors();
  const handleCaSelect = (row: CaSearchResult) => {
    if (row.status === 'inactive') {
      cancelNavigationTimer();
      revealTargetRef.current = null;
      setRevealTarget(null);
      setNavigationPending(false);
      setSelectedCa(row);
      return;
    }
    const target = { ...row, requestId: ++revealCounterRef.current };
    cancelNavigationTimer();
    navigationStartedAtRef.current = Date.now();
    setNavigationPending(true);
    revealTargetRef.current = target;
    setSelectedCa(null);
    setTab('dashboard');
    setVisited((previous) => previous.has('dashboard') ? previous : new Set(previous).add('dashboard'));
    setAllFactors(true);
    setRevealTarget(target);
  };
  const initialPage = useRef<InitialSignalPage | null | undefined>(undefined);
  useEffect(() => {
    if (initialPage.current !== undefined || document.visibilityState !== 'visible') return;
    const controller = new AbortController();
    // The lazy import starts in render. Start the data request without waiting
    // for that chunk to mount; defer one microtask for the local auth bridge.
    const request = Promise.resolve().then(() =>
      dataStore.listSignalsPage('dashboard', allFactors, 0, SIGNAL_PAGE_SIZE, controller.signal));
    initialPage.current = { allFactors, controller, request };
    void request.catch(() => { /* The table handles it on consumption. */ });
    return () => {
      if (initialPage.current?.request === request) {
        controller.abort();
        initialPage.current = undefined;
      }
    };
  }, [allFactors]);
  const handleRevealMiss = useCallback((target: DashboardRevealTarget) => {
    if (revealTargetRef.current?.requestId !== target.requestId) return;
    cancelNavigationTimer();
    revealTargetRef.current = null;
    setRevealTarget(null);
    setNavigationPending(false);
    setSelectedCa(target);
  }, [cancelNavigationTimer]);
  const handleRevealComplete = useCallback((target: DashboardRevealTarget) => {
    if (revealTargetRef.current?.requestId !== target.requestId) return;
    cancelNavigationTimer();
    const delay = Math.max(0, 500 - (Date.now() - navigationStartedAtRef.current));
    const finish = () => {
      if (revealTargetRef.current?.requestId !== target.requestId) return;
      navigationTimerRef.current = null;
      setRevealTarget((current) => (current?.requestId === target.requestId ? null : current));
      setNavigationPending(false);
    };
    if (delay === 0) finish();
    else navigationTimerRef.current = window.setTimeout(finish, delay);
  }, [cancelNavigationTimer]);
  const handleRevealError = useCallback((target: DashboardRevealTarget) => {
    if (revealTargetRef.current?.requestId !== target.requestId) return;
    cancelNavigationTimer();
    revealTargetRef.current = null;
    setRevealTarget(null);
    setNavigationPending(false);
  }, [cancelNavigationTimer]);

  const refreshThresholds = (values: NansenThresholds) => {
    initialPage.current?.controller.abort();
    initialPage.current = null;
    setThresholdRefresh({ ...values });
    setThresholdStatus({ phase: 'refreshing' });
  };
  const saveThresholds = async (values: NansenThresholds) => {
    setSettingsOpen(false);
    setThresholdStatus({ phase: 'saving' });
    try {
      const saved = await dataStore.updateSettings(values);
      refreshThresholds(saved.values);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setThresholdStatus({ phase: 'save-error', values, message });
    }
  };
  const handleThresholdRefresh = useCallback((values: NansenThresholds, message?: string) => {
    if (values !== thresholdRefresh) return;
    setThresholdStatus((status) =>
      status?.phase === 'refreshing' || status?.phase === 'refresh-error'
        ? message === undefined ? null : { phase: 'refresh-error', values, message }
        : status);
  }, [thresholdRefresh]);

  return (
    <div className="min-h-[100dvh] bg-canvas text-ink">
      <header className="sticky top-0 z-40 border-b border-line bg-canvas/90 backdrop-blur">
        <div className="flex h-14 w-full items-center justify-between gap-0 px-1 sm:gap-4 sm:px-6">
          <BrandMark />
          <nav aria-label="Main" className="flex items-center self-stretch">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setTab(t.id);
                  setVisited((prev) => (prev.has(t.id) ? prev : new Set(prev).add(t.id)));
                }}
                aria-current={tab === t.id ? 'page' : undefined}
                className={`h-full border-b-2 px-1 text-[11px] font-semibold transition-colors sm:px-3 sm:text-[13px] ${
                  tab === t.id ? 'border-accent font-bold text-ink' : 'border-transparent text-ink2 hover:text-ink'
                }`}
              >
                {t.label}
              </button>
            ))}
          </nav>
          <div className="flex items-center gap-1">
            {(tab === 'dashboard' || tab === 'rated') && (
              <>
                <IconButton
                  onClick={() => setAllFactors(!allFactors)}
                  aria-label="Show all factors"
                  aria-pressed={allFactors}
                  title={`Show all factors: ${allFactors ? 'enabled' : 'disabled'}`}
                  className={allFactors ? 'bg-accent/15 text-accent' : ''}
                >
                  {allFactors ? <Eye size={18} /> : <EyeSlash size={18} />}
                </IconButton>
              </>
            )}
            {/* Settings writes server thresholds — admin only; the server also enforces this. */}
            {role === 'admin' && (
              <IconButton onClick={() => setSettingsOpen(true)} aria-label="Threshold settings" disabled={thresholdBusy}>
                <GearSix size={16} />
              </IconButton>
            )}
            {(role === 'admin' || role === 'viewer') && (tab === 'dashboard' || tab === 'rated') && (
              <CaExportButton onAlert={setExportAlert} />
            )}
            {(tab === 'dashboard' || tab === 'rated') && (
              <IconButton
                onClick={() => setViewVersion((v) => v + 1)}
                aria-label="Reset view"
                title="Reset view"
              >
                <ArrowCounterClockwise size={16} />
              </IconButton>
            )}
            {/* Email is hidden on narrow screens to keep the tab bar from overflowing. */}
            {user?.email && (
              <span className="hidden max-w-[180px] truncate font-mono text-[11px] text-muted sm:inline" title={user.email}>
                {user.email}
              </span>
            )}
            <IconButton onClick={() => void signOut()} aria-label="Sign out" title="Sign out">
              <SignOut size={16} />
            </IconButton>
          </div>
        </div>
        {thresholdBusy && (
          <div className="border-t border-line bg-surface px-4 py-2 sm:px-6">
            <p role="status" className="text-xs font-semibold text-ink">
              {thresholdStatus.phase === 'saving' ? 'Saving signal thresholds…' : 'Refreshing signals…'}
            </p>
            <div role="progressbar" aria-label="Applying signal thresholds" className="mt-1.5 h-1 overflow-hidden rounded-full bg-surface2">
              <div className="h-full w-1/3 rounded-full bg-accent motion-safe:animate-pulse" />
            </div>
          </div>
        )}
        {thresholdFailure && (
          <div role="alert" className="border-t border-neg/40 bg-surface px-4 py-2 text-xs text-neg sm:px-6">
            {thresholdFailure.phase === 'save-error' ? 'Could not save signal thresholds' : 'Thresholds saved, but signals could not refresh'}: {thresholdFailure.message}
            <button type="button" className="ml-3 font-semibold underline" onClick={() => {
              if (thresholdFailure.phase === 'save-error') void saveThresholds(thresholdFailure.values);
              else refreshThresholds(thresholdFailure.values);
            }}>Retry</button>
            <button type="button" className="ml-3 font-semibold underline" onClick={() => setThresholdStatus(null)}>Dismiss</button>
          </div>
        )}
      </header>
      <main className={`w-full px-4 py-6 sm:px-6 ${SHOW_FOMO ? '' : 'dashboard-a'}`}>
        {exportAlert && (
          <div
            role={exportAlert.kind === 'error' ? 'alert' : 'status'}
            aria-live={exportAlert.kind === 'error' ? 'assertive' : 'polite'}
            className={`mb-4 rounded-lg border px-3 py-2 text-xs ${exportAlert.kind === 'error' ? 'border-neg/40 bg-neg/5 text-neg' : 'border-pos/40 bg-pos/5 text-ink2'}`}
          >
            {exportAlert.message}
            <button type="button" className="ml-3 font-semibold underline" onClick={() => setExportAlert(null)}>Dismiss</button>
          </div>
        )}
        {tab !== 'wallets' && <CaSearch onSelect={handleCaSelect} navigationPending={navigationPending} />}
        <Suspense fallback={<div className="h-64 animate-pulse rounded-2xl bg-surface2" aria-label="Loading dashboard" />}>
          {visited.has('dashboard') && (
            <div className={tab === 'dashboard' ? undefined : 'hidden'}>
              <SignalTable
                key={viewVersion}
                refreshKey={settingsVersion}
                active={tab === 'dashboard' || (tab === 'wallets' && thresholdStatus?.phase === 'refreshing')}
                thresholdRefresh={thresholdRefresh}
                onThresholdRefresh={handleThresholdRefresh}
                initialPage={initialPage}
                onTierChange={() => setSettingsVersion((v) => v + 1)}
                revealTarget={revealTarget ?? undefined}
                onRevealMiss={handleRevealMiss}
                onRevealComplete={handleRevealComplete}
                onRevealError={handleRevealError}
              />
            </div>
          )}
          {visited.has('rated') && (
            <div className={tab === 'rated' ? undefined : 'hidden'}>
              <SignalTable
                key={`rated-${viewVersion}`}
                mode="rated"
                active={tab === 'rated'}
                refreshKey={settingsVersion}
                thresholdRefresh={thresholdRefresh}
                onThresholdRefresh={handleThresholdRefresh}
                onTierChange={() => setSettingsVersion((v) => v + 1)}
              />
            </div>
          )}
          {tab === 'wallets' && (
            <>
              {SHOW_FOMO && (
                <nav aria-label="Management views" className="mb-5 flex flex-wrap gap-1 border-b border-line">
                  {([
                    ['sol', 'Solana wallet'],
                    ['evm', 'EVM wallet'],
                    ['fomo', 'FOMO users'],
                  ] as const).map(([view, label]) => (
                    <button
                      key={view}
                      type="button"
                      onClick={() => setManagementView(view)}
                      aria-current={managementView === view ? 'page' : undefined}
                      className={`border-b-2 px-3 py-2 text-[13px] font-semibold transition-colors ${
                        managementView === view ? 'border-accent text-ink' : 'border-transparent text-ink2 hover:text-ink'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </nav>
              )}
              {SHOW_FOMO && managementView === 'fomo' ? <FomoUsersPage /> : (
                <WalletsPage key={managementView} scope={SHOW_FOMO && managementView !== 'fomo' ? managementView : undefined} />
              )}
            </>
          )}
        </Suspense>
      </main>
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsPanel fomo={SHOW_FOMO} onClose={() => setSettingsOpen(false)} onSaveThresholds={(values) => void saveThresholds(values)} />
        </Suspense>
      )}
      {selectedCa && (
        <Modal
          title="CA Details"
          onClose={() => setSelectedCa(null)}
          wide
          className="ca-details-modal max-h-[90dvh] overflow-y-auto"
        >
          <div className="mb-5 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <section className="flex min-w-0 items-center gap-3 rounded-xl border border-line bg-surface2/40 p-3 sm:col-span-2">
              <div className="shrink-0">
                <TokenAvatar iconUrl={selectedCa.iconUrl} symbol={selectedCa.symbol ?? undefined} ca={selectedCa.address} />
              </div>
              <div className="min-w-0">
                <p className="font-mono text-[9px] font-bold uppercase tracking-[0.06em] text-muted">Asset</p>
                <p className="truncate text-base font-bold text-ink">{selectedCa.symbol ? `$${selectedCa.symbol}` : '—'}</p>
              </div>
            </section>
            <section className="min-w-0 rounded-lg border border-line bg-surface2/40 px-3 py-2.5">
              <p className="font-mono text-[9px] font-bold uppercase tracking-[0.06em] text-muted">Network</p>
              <p className="mt-1 font-mono text-[13px] font-semibold uppercase text-ink2">{selectedCa.chain}</p>
            </section>
            <section className="min-w-0 rounded-lg border border-line bg-surface2/40 px-3 py-2.5">
              <p className="font-mono text-[9px] font-bold uppercase tracking-[0.06em] text-muted">Tracking status</p>
              <span className={`mt-1 inline-flex rounded-full px-2 py-1 text-[11px] font-semibold ${selectedCa.status === 'active' ? 'bg-pos/10 text-pos' : 'bg-surface2 text-ink2'}`}>{trackingLabel(selectedCa.status)}</span>
            </section>
            <section className="min-w-0 rounded-lg border border-line bg-surface2/40 px-3 py-2.5 sm:col-span-2">
              <p className="font-mono text-[9px] font-bold uppercase tracking-[0.06em] text-muted">Contract address</p>
              <code className="mt-1 block min-w-0 break-all font-mono text-[11px] leading-relaxed text-ink2">{selectedCa.address}</code>
            </section>
          </div>
          <Suspense fallback={<div role="status" aria-label="Loading CA details" className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">{Array.from({ length: 12 }, (_, index) => <div key={index} className="h-[72px] animate-pulse rounded-lg border border-line bg-surface2" />)}</div>}>
            <SignalTable key={`${selectedCa.chain}:${selectedCa.address}`} focusCa={selectedCa} />
          </Suspense>
        </Modal>
      )}
    </div>
  );
}

function AppContent() {
  const { user, loading, notAuthorized } = useAuth();
  useEffect(() => {
    if (loading) void loadSignalTable().catch(() => { /* Suspense handles the import on mount. */ });
  }, [loading]);
  if (loading) return <BootScreen />;
  if (notAuthorized) return <NotAuthorizedScreen />;
  if (!user) return <SignInScreen />;
  return <DashboardShell />;
}

export default function App() {
  return (
    <AuthProvider>
      <AppContent />
    </AuthProvider>
  );
}
