import { solanaCreditGroups, type SolanaCreditGroup } from './solana-credit.js';
import { changesInRpcKeys, rpcKeyAddedMessage, type RpcKeyInventory, type RpcKeyJournal } from './rpc-key-inventory.js';
import type { MonitorConfig } from './config.js';
import type { MonitorStore } from './store.js';
import type { TelegramBot, TelegramSendError } from './telegram.js';
import type { ServiceSample, SolanaFwHealth, SolanaRpcEndpointStatus } from './types.js';

const WATCHED_FOMO_SERVICE_IDS = ['fomo-prod', 'fomo-watch'] as const;
const FOMO_DOWN_MS = 30 * 60_000;
const SOLANA_FW_STALL_MS = 30 * 60_000;
const SOLANA_FW_RECOVER_MAX_AGE_MS = 15 * 60_000;
// Each row contains only fixed labels, a numeric index and eight hex characters; well below Telegram's 4096 character limit.
const KEYS_PER_MESSAGE = 32;

/**
 * Sends operational alerts to TELEGRAM_OPS_CHAT_ID:
 * - Configured RPC key additions, across providers and chains
 * - Solana RPC credit exhaustion and dead / retired keys (+ recovery)
 * - One FOMO outage after 30 minutes down, then one confirmed recovery
 * - Solana FW stall / mode fallback to GMGN/Nansen (+ recovery)
 */
export class OpsAlerts {
  private ticking = false;
  private readonly retryAfter = new Map<string, number>();

  constructor(
    private readonly store: MonitorStore,
    private readonly config: MonitorConfig,
    private readonly bot: Pick<TelegramBot, 'sendOpsAlert'>,
    private readonly now: () => number = Date.now,
  ) {}

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (this.config.telegramBotToken === '' || this.config.telegramOpsChatId === '') return;
      const now = this.now();
      const snapshot = this.store.snapshot(now, this.config.sampleIntervalMs * 3);
      const { solanaEndpoints, inventories } = this.store.getOpsTelemetry();

      await this.checkRpcKeysAdded(inventories, now);
      await this.checkSolanaCreditsAndHealth(solanaEndpoints, inventories, now);
      await this.checkFomoServices(snapshot.services, now);
      await this.checkSolanaFwHealth(snapshot.solanaFw?.health, now);
    } finally {
      this.ticking = false;
    }
  }

  private async checkRpcKeysAdded(inventories: readonly RpcKeyInventory[], now: number): Promise<void> {
    const stateKey = `ops-known-rpc-keys:${this.config.telegramOpsChatId}`;
    const previous = this.store.notificationState(stateKey);
    let journal: RpcKeyJournal = previous ? JSON.parse(previous.state) : { sources: {}, pending: [] };
    let state = previous?.state ?? null;
    let sentAt = previous?.sentAt ?? null;
    if (inventories.some(({ keys }) => keys !== null)) {
      journal = changesInRpcKeys(inventories, journal);
      const next = JSON.stringify(journal);
      if (next !== state) this.store.setNotificationState(stateKey, next, sentAt, previous?.error ?? null);
      state = next;
    }
    if (!journal.pending.length || state === null) return;
    const total = new Set(Object.values(journal.sources).flat()).size;
    const time = formatTime(now, this.config.timezone);
    while (journal.pending.length) {
      const batch = journal.pending.slice(0, KEYS_PER_MESSAGE);
      if (!await this.trySend(stateKey, rpcKeyAddedMessage(batch, total, time), state, sentAt, now)) return;
      journal = { ...journal, pending: journal.pending.slice(batch.length) };
      state = JSON.stringify(journal);
      sentAt = now;
      this.store.setNotificationState(stateKey, state, sentAt, null);
    }
  }

  private creditKey(id: string): string {
    return `ops-helius-credit:${this.config.telegramOpsChatId}:${id}`;
  }

  private solanaCreditState(group: SolanaCreditGroup) {
    const key = this.creditKey(group.keyId);
    const previous = this.store.notificationState(key);
    const rows = previous ? [previous] : [];
    const aliasState = `alias:${group.keyId}`;
    let redirects: string[] | undefined;
    for (const id of group.endpointIds) {
      if (id === group.keyId) continue;
      const alias = this.creditKey(id);
      const row = this.store.notificationState(alias);
      if (row?.state === aliasState) continue;
      if (row) rows.push(row);
      (redirects ??= []).push(alias);
    }

    // Import the strongest watermark even if the old alias disappears before the next poll.
    const saved = foldCreditRows(rows, group);
    if ((saved.notified || saved.successAt > 0) && (previous?.state !== saved.state || previous.sentAt !== saved.sentAt)) {
      this.store.setNotificationState(key, saved.state, saved.sentAt, null);
    }
    // Write pointers only after the old watermarks are safe in the credential row.
    if (redirects) for (const alias of redirects) this.store.setNotificationState(alias, aliasState, null, null);
    return { ...saved, key };
  }

  private async checkSolanaCredit(group: SolanaCreditGroup, projectZero: ReadonlyMap<string, number>, now: number): Promise<void> {
    const saved = this.solanaCreditState(group);
    const { key, sentAt } = saved;
    const ep = group.exhaustion;
    const eventAt = ep?.lastCreditExhaustedAt;
    const vendor = saved.billingOnly ? 'Helius' : group.vendor ?? 'RPC';
    const project = saved.project || (group.billing?.size === 1 ? group.billing.keys().next().value ?? '' : '');
    const zeroAt = projectZero.get(project) ?? -1;
    const openState = (at: number) => notifiedCreditState(at, saved.billingOnly, project);
    if (saved.notified) {
      // Compare the newest outcomes across all aliases, including failures observed on earlier polls.
      // An intermediate success followed by another exhaustion is not a recovered key.
      const exhaustedAt = Math.max(saved.notifiedAt, eventAt ?? -1, zeroAt);
      if (!saved.rpcAllowed) {
        // Keep a legacy non-Helius retry intact while inventory is unavailable, but never send it unidentified.
        if (!saved.billingOnly && saved.pendingRecoveryAt > exhaustedAt) return;
        const state = openState(exhaustedAt);
        if (saved.state !== state) this.store.setNotificationState(key, state, sentAt, null);
        const at = group.billing?.get(project) ?? -1;
        if (group.vendor !== 'Helius' || group.billing?.size !== 1 || at <= exhaustedAt || at > now
          || now - at > this.config.sampleIntervalMs * 3 || (ep && eventAt == null && group.retryFrom > now)) return;
        const message = `✅ Helius key đã khôi phục credit (${shortId(group.keyId)})\nSố dư billing dương lúc: ${formatTime(at, this.config.timezone)}`;
        // A failed send keeps only the open incident. Each retry must qualify on current evidence.
        if (await this.trySend(key, message, state, sentAt, now)) this.store.setNotificationState(key, `recovered:${at}:billing`, now, null);
        return;
      }
      const recoveredAt = Math.max(group.lastSuccessfulAt, saved.pendingRecoveryAt);
      if (recoveredAt <= exhaustedAt || (ep && eventAt == null && group.retryFrom > now)) {
        if (exhaustedAt > saved.notifiedAt) this.store.setNotificationState(key, openState(exhaustedAt), sentAt, null);
        return;
      }
      const message = `✅ ${vendor} key đã khôi phục credit (${shortId(group.keyId)})\nRPC thành công lúc: ${formatTime(recoveredAt, this.config.timezone)}`;
      if (await this.trySend(key, message, `recovering:${recoveredAt}`, sentAt, now)) {
        this.store.setNotificationState(key, `recovered:${recoveredAt}`, now, null);
      }
      return;
    }

    const successAt = saved.rpcAllowed ? Math.max(saved.successAt, group.lastSuccessfulAt) : saved.successAt;
    const state = successAt > saved.successAt ? `recovered:${successAt}` : saved.state;
    if (successAt > saved.successAt) this.store.setNotificationState(key, state, sentAt, null);
    if (!ep || (eventAt == null ? successAt > 0 : eventAt < successAt)) return;

    const message = [
      `🚨 ${vendor} key hết credit: Solana RPC #${ep.endpointIndex} (${shortId(group.keyId)})`,
      `Thời điểm cảnh báo: ${formatTime(now, this.config.timezone)}`,
      ...(group.retryFrom > now ? [`Có thể thử lại từ: ${formatTime(group.retryFrom, this.config.timezone)}`] : []),
    ].join('\n');
    if (await this.trySend(key, message, state, sentAt, now)) {
      this.store.setNotificationState(key, openState(Math.max(eventAt ?? now, zeroAt)), now, null);
    }
  }

  private async checkSolanaCreditsAndHealth(endpoints: readonly SolanaRpcEndpointStatus[], inventories: readonly RpcKeyInventory[], now: number): Promise<void> {
    const { groups, solanaKeys, projectZero } = solanaCreditGroups(endpoints, inventories, now, id => {
      const state = this.store.notificationState(this.creditKey(id))?.state;
      return state?.startsWith('alias:') ? state.slice('alias:'.length) : id;
    });
    for (const group of groups.values()) await this.checkSolanaCredit(group, projectZero, now);
    for (const ep of endpoints) {
      const vendor = solanaKeys.get(ep.endpointId)?.vendor ?? 'RPC';
      const retiredActive = ep.retiredUntil !== null && ep.retiredUntil > now;
      const deadKey = `ops-helius-dead:${this.config.telegramOpsChatId}:${ep.endpointId}`;
      const prevDead = this.store.notificationState(deadKey);
      const isDead = retiredActive && ep.retiredReason !== 'credit_exhausted';

      if (isDead && prevDead?.state !== 'dead') {
        const message = [
          `💀 ${vendor} key chết / tạm ngưng: Solana RPC #${ep.endpointIndex} (${shortId(ep.endpointId)})`,
          `Lý do: ${ep.retiredReason ?? 'unknown'}`,
          `Tạm ngưng đến: ${formatTime(ep.retiredUntil!, this.config.timezone)}`,
          `Failures: ${ep.failures} | Successes: ${ep.successes}`,
        ].join('\n');
        const sent = await this.trySend(deadKey, message, prevDead?.state ?? 'active', prevDead?.sentAt ?? null, now);
        if (sent) {
          this.store.setNotificationState(deadKey, 'dead', now, null);
        }
      } else if (!isDead && prevDead?.state === 'dead') {
        const message = [
          `✅ ${vendor} key phục hồi: Solana RPC #${ep.endpointIndex} (${shortId(ep.endpointId)})`,
          `Thời gian: ${formatTime(now, this.config.timezone)}`,
        ].join('\n');
        const sent = await this.trySend(deadKey, message, 'dead', prevDead.sentAt, now);
        if (sent) {
          this.store.setNotificationState(deadKey, 'active', now, null);
        }
      } else if (prevDead === null && !isDead) {
        this.store.setNotificationState(deadKey, 'active', null, null);
      }
    }
  }

  private async checkFomoServices(services: readonly ServiceSample[], now: number): Promise<void> {
    const watched = services.filter(svc => WATCHED_FOMO_SERVICE_IDS.some(id => id === svc.id));
    const down = watched.filter(svc => svc.status === 'down' && svc.checkedAt !== null && Date.parse(svc.checkedAt) <= now);
    // A new aggregate key: old per-service and swaps alerts do not qualify for recovery.
    const key = `ops-fomo-outage:${this.config.telegramOpsChatId}`;
    const previous = this.store.notificationState(key);
    if (previous?.state === 'down') {
      if (!WATCHED_FOMO_SERVICE_IDS.every(id => watched.some(svc => svc.id === id && svc.status === 'healthy'))) return;
      const message = `🟢 FOMO đã hoạt động trở lại: bridge và watcher đều healthy.\nThời gian: ${formatTime(now, this.config.timezone)}`;
      if (await this.trySend(key, message, 'down', previous.sentAt, now)) {
        this.store.setNotificationState(key, 'healthy', now, null);
      }
      return;
    }

    if (!down.length) {
      if (previous?.state.startsWith('pending:')) this.store.setNotificationState(key, 'healthy', null, null);
      return;
    }
    const checkedAt = Math.max(...down.map(svc => Date.parse(svc.checkedAt!)));
    const [, start, last] = previous?.state.split(':') ?? [];
    const since = last !== undefined && checkedAt >= Number(last) && checkedAt - Number(last) <= this.config.sampleIntervalMs * 3
      ? Number(start) : checkedAt;
    const pending = `pending:${since}:${checkedAt}`;
    // Delivery backoff must not look like a gap in the health samples.
    if (previous?.state !== pending) this.store.setNotificationState(key, pending, null, since === Number(start) ? previous?.error ?? null : null);
    if (checkedAt - since < FOMO_DOWN_MS) return;
    const message = [
      '🔴 FOMO đã ngừng hoạt động ít nhất 30 phút.',
      `Đang DOWN: ${down.map(svc => svc.name).join(', ')}`,
      `Ghi nhận từ: ${formatTime(since, this.config.timezone)}`,
    ].join('\n');
    if (await this.trySend(key, message, pending, null, now)) this.store.setNotificationState(key, 'down', now, null);
  }

  private async checkSolanaFwHealth(health: SolanaFwHealth | undefined, now: number): Promise<void> {
    if (!health || health.checkedAt > now || now - health.checkedAt > this.config.sampleIntervalMs * 3) return;
    const key = `ops-solana-fw-outage:${this.config.telegramOpsChatId}`;
    const previous = this.store.notificationState(key);

    if (previous?.state === 'down') {
      const recovered = health.mode === 'prefer' && (
        health.due === 0 ||
        (health.lastPublishedAt !== null && health.checkedAt - health.lastPublishedAt <= SOLANA_FW_RECOVER_MAX_AGE_MS)
      );
      if (!recovered) return;
      const stalePct = health.tracked > 0 ? Math.round((health.staleCount / health.tracked) * 100) : 0;
      const lastLine = health.lastPublishedAt !== null
        ? `Publish gần nhất: ${formatTime(health.lastPublishedAt, this.config.timezone)}`
        : 'Hàng đợi quá hạn: 0 CA';
      const message = [
        '🟢 Solana FW đã hoạt động trở lại (mode=prefer).',
        lastLine,
        `Còn quá hạn: ${health.due}/${health.tracked} CA | Đang stale/fallback: ${health.staleCount}/${health.tracked} CA (${stalePct}%)`,
        `Thời gian: ${formatTime(now, this.config.timezone)}`,
      ].join('\n');
      if (await this.trySend(key, message, 'down', previous.sentAt, now)) {
        this.store.setNotificationState(key, 'healthy', now, null);
      }
      return;
    }

    if (health.tracked === 0) {
      if (previous?.state.startsWith('pending:')) this.store.setNotificationState(key, 'healthy', null, null);
      return;
    }

    const stalePct = Math.round((health.staleCount / health.tracked) * 100);
    if (health.mode !== 'prefer') {
      const message = [
        `🔴 Solana FW đang fallback sang nguồn khác (mode=${health.mode}, không phải prefer).`,
        'Dashboard Solana FW sẽ dùng GMGN/Nansen thay vì Solana RPC.',
        `Đang stale/fallback: ${health.staleCount}/${health.tracked} CA (${stalePct}%)`,
        `Thời gian: ${formatTime(now, this.config.timezone)}`,
      ].join('\n');
      if (await this.trySend(key, message, previous?.state ?? 'healthy', previous?.sentAt ?? null, now)) {
        this.store.setNotificationState(key, 'down', now, null);
      }
      return;
    }

    if (health.due === 0) {
      if (previous?.state.startsWith('pending:')) this.store.setNotificationState(key, 'healthy', null, null);
      return;
    }

    let stallMs: number;
    let fallbackState = previous?.state ?? 'healthy';
    if (health.lastPublishedAt !== null) {
      stallMs = Math.max(0, health.checkedAt - health.lastPublishedAt);
      if (stallMs < SOLANA_FW_STALL_MS) {
        if (previous?.state.startsWith('pending:')) this.store.setNotificationState(key, 'healthy', null, null);
        return;
      }
    } else {
      const [, start, last] = previous?.state.split(':') ?? [];
      const since = last !== undefined && health.checkedAt >= Number(last) && health.checkedAt - Number(last) <= this.config.sampleIntervalMs * 3
        ? Number(start) : health.checkedAt;
      const pending = `pending:${since}:${health.checkedAt}`;
      if (previous?.state !== pending) {
        this.store.setNotificationState(key, pending, null, since === Number(start) ? previous?.error ?? null : null);
      }
      stallMs = health.checkedAt - since;
      if (stallMs < SOLANA_FW_STALL_MS) return;
      fallbackState = pending;
    }

    const intervalLabel = formatDuration(health.intervalMs);
    const lastPublishLine = health.lastPublishedAt !== null
      ? `Lần publish cuối: ${formatTime(health.lastPublishedAt, this.config.timezone)} (${formatDuration(stallMs)} trước)`
      : `Lần publish cuối: chưa có (${formatDuration(stallMs)} kể từ lúc theo dõi)`;
    const message = [
      '🔴 Solana FW đã ngừng cập nhật — nguy cơ / đang fallback sang GMGN/Nansen.',
      lastPublishLine,
      `Hàng đợi quá hạn: ${health.due}/${health.tracked} CA`,
      `Đang stale/fallback (>${intervalLabel}): ${health.staleCount}/${health.tracked} CA (${stalePct}%)`,
      `Thời gian: ${formatTime(now, this.config.timezone)}`,
    ].join('\n');
    if (await this.trySend(key, message, fallbackState, previous?.sentAt ?? null, now)) {
      this.store.setNotificationState(key, 'down', now, null);
    }
  }

  private async trySend(
    stateKey: string,
    message: string,
    fallbackState: string,
    fallbackSentAt: number | null,
    now: number,
  ): Promise<boolean> {
    if ((this.retryAfter.get(stateKey) ?? 0) > now) return false;
    try {
      await this.bot.sendOpsAlert(message);
      this.retryAfter.delete(stateKey);
      return true;
    } catch (error) {
      this.store.setNotificationState(
        stateKey,
        fallbackState,
        fallbackSentAt,
        sanitizeError(error, this.config.telegramBotToken),
      );
      const retryDelayMs = telegramRetryDelay(error);
      if (retryDelayMs !== null) this.retryAfter.set(stateKey, now + retryDelayMs);
      return false;
    }
  }
}

/** Merge URL-era latches before replacing them with redirects. Only billing can close an open Helius latch. */
function foldCreditRows(rows: readonly { state: string; sentAt: number | null }[], group: SolanaCreditGroup) {
  let sentAt: number | null = null;
  let notifiedAt = -1;
  let pendingRecoveryAt = -1;
  let rpcAt = 0;
  let billedAt = -1;
  let project = '';
  let billingOnly = group.vendor === 'Helius';
  for (const row of rows) {
    const [phase, timestamp, evidence, boundProject] = row.state.split(':');
    const at = Number(timestamp);
    if (row.sentAt !== null) sentAt = Math.max(sentAt ?? 0, row.sentAt);
    if (phase === 'notified' && evidence === 'billing') {
      billingOnly = true;
      notifiedAt = Math.max(notifiedAt, at);
      if (boundProject) project = !project || project === boundProject ? boundProject : '!';
    } else if (phase === 'recovered' && evidence === 'billing') {
      billingOnly = true;
      billedAt = Math.max(billedAt, at);
    } else if (phase === 'recovered') rpcAt = Math.max(rpcAt, at);
    else if (phase === 'notified') notifiedAt = Math.max(notifiedAt, at);
    else if (phase === 'recovering') pendingRecoveryAt = Math.max(pendingRecoveryAt, at);
    else if ((phase === 'exhausted' || phase === 'ok') && row.sentAt !== null) {
      notifiedAt = Math.max(notifiedAt, row.sentAt); // Counter-era latch: cooldown expiry was not a confirmed recovery.
    }
  }
  const rpcAllowed = !billingOnly && (group.vendor === 'Alchemy' || group.vendor === 'RPC');
  if (billingOnly) notifiedAt = Math.max(notifiedAt, pendingRecoveryAt); // Old pending RPC sends are not billing evidence.
  const recovering = !billingOnly && pendingRecoveryAt > notifiedAt && (!rpcAllowed || pendingRecoveryAt > rpcAt);
  // Preserve closed cutover watermarks, but do not let an RPC baseline on another alias close a delivered outage.
  const successAt = billedAt >= 0 ? billedAt : !rpcAllowed && notifiedAt >= 0 ? 0 : rpcAt;
  const notified = recovering || notifiedAt >= successAt;
  if (!notified) project = '';
  const state = recovering ? `recovering:${pendingRecoveryAt}` : notified
    ? notifiedCreditState(notifiedAt, billingOnly, project)
    : billedAt >= 0 ? `recovered:${billedAt}:billing` : `recovered:${successAt}`;
  return { state, notified, notifiedAt, sentAt, successAt, pendingRecoveryAt, project, billingOnly, rpcAllowed };
}

// Rollbacks read the first two fields; the evidence suffix is only needed by the billing-aware monitor.
function notifiedCreditState(at: number, billingOnly: boolean, project: string): string {
  return billingOnly ? `notified:${at}:billing:${project}` : `notified:${at}`;
}

function shortId(endpointId: string): string {
  return endpointId.slice(0, 8);
}

function formatTime(ms: number, timezone: string): string {
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: timezone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(ms);
}

function formatDuration(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes} phút`;
  return minutes === 0 ? `${hours}h` : `${hours}h${minutes}p`;
}

function telegramRetryDelay(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('retryDelayMs' in error)) return null;
  const delay = (error as TelegramSendError).retryDelayMs;
  return typeof delay === 'number' && Number.isFinite(delay) && delay > 0 ? delay : null;
}

function sanitizeError(error: unknown, token: string): string {
  const message = error instanceof Error ? error.message : 'Ops alert send failed';
  return (token ? message.replaceAll(token, '[redacted]') : message).slice(0, 200);
}
