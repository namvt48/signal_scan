import type { MonitorConfig } from './config.js';
import type { MonitorStore } from './store.js';
import type { MetricSample } from './types.js';
import type { TelegramBot, TelegramSendError } from './telegram.js';

type Severity = 'healthy' | 'low' | 'exhausted';
type ResourceRule = { provider: string; key: string; label: string; threshold: number };
type Balance = { remaining: number; checkedAt: number };
type TopUp = Balance & { added: number };
type BalanceJournal = Balance & { pending: readonly TopUp[]; retryAt: number };

const RESOURCE_RULES: readonly ResourceRule[] = [
  { provider: 'Nansen', key: 'account-balance', label: 'Nansen account', threshold: 1000 },
];

/**
 * Sends upstream resource-credit alerts. Run one monitor replica against a shared DB: state is persisted,
 * but there is intentionally no distributed lock. A crash/timeout after Telegram accepts a message but
 * before its acknowledgement/state write can cause at-least-once duplicate delivery.
 */
export class ResourceAlerts {
  private ticking = false;

  constructor(
    private readonly store: MonitorStore,
    private readonly config: MonitorConfig,
    private readonly bot: Pick<TelegramBot, 'sendResourceAlert'>,
    private readonly now: () => number = Date.now,
  ) {}

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (this.config.telegramBotToken === '' || this.config.telegramResourceChatId === '') return;
      const now = this.now();
      const maxAgeMs = this.config.sampleIntervalMs * 3;
      const credits = this.store.snapshot(now, maxAgeMs).credits;
      for (const rule of RESOURCE_RULES) {
        const sample = credits.find((item) => item.provider === rule.provider && item.key === rule.key);
        await this.checkRule(rule, readBalance(sample, now, maxAgeMs), now);
      }
    } finally {
      this.ticking = false;
    }
  }

  private async checkRule(rule: ResourceRule, balance: Balance | null, now: number): Promise<void> {
    const key = `resource-alert:${this.config.telegramResourceChatId}:${rule.provider}:${rule.key}`;
    const journalKey = `${key}:top-ups`;
    const saved = this.store.notificationState(journalKey);
    let journal = saved === null ? null : JSON.parse(saved.state) as BalanceJournal;
    const sentAt = saved?.sentAt ?? null;
    const lastError = saved?.error ?? null;

    if (balance !== null && (journal === null || balance.checkedAt > journal.checkedAt)) {
      const added = journal === null ? 0 : balance.remaining - journal.remaining;
      const pending = journal?.pending ?? [];
      // Commit the poll cursor and its event together, before attempting delivery.
      journal = {
        ...balance,
        pending: added > 0 ? [...pending, { ...balance, added }] : pending,
        retryAt: journal?.retryAt ?? 0,
      };
      this.saveJournal(journalKey, journal, sentAt, lastError);
    }
    if (journal === null) return;

    // An exact replay may retry an unacknowledged threshold; an older/conflicting poll must not rearm it.
    if (balance?.checkedAt === journal.checkedAt && balance.remaining === journal.remaining) {
      const retryAt = await this.notifyThreshold(rule, key, balance, now, journal.retryAt);
      if (retryAt !== null) {
        this.saveJournal(journalKey, { ...journal, retryAt }, sentAt, lastError);
        return;
      }
    }
    if (now >= journal.retryAt && journal.pending.length > 0) {
      await this.deliverTopUps(rule, journalKey, journal, sentAt);
    }
  }

  private async notifyThreshold(rule: ResourceRule, key: string, balance: Balance, now: number, retryAt: number): Promise<number | null> {
    const severity = severityFor(balance.remaining, rule.threshold);
    const previous = this.store.notificationState(key);
    if (severity === 'healthy') {
      if (previous?.state !== 'healthy' || previous.error !== null) this.store.setNotificationState(key, 'healthy', null, null);
      return null;
    }
    if (now < retryAt || previous?.state === 'exhausted' || (severity === 'low' && previous?.state === 'low')) return null;

    const failure = await this.send(formatMessage(rule, severity, balance, this.config.timezone));
    if (failure !== null) {
      this.store.setNotificationState(key, previous?.state ?? 'healthy', previous?.sentAt ?? null, failure.error);
      return failure.retryAt;
    }
    this.store.setNotificationState(key, severity, now, null);
    return null;
  }

  private async deliverTopUps(rule: ResourceRule, key: string, journal: BalanceJournal, sentAt: number | null): Promise<void> {
    let pending = journal.pending;
    while (pending.length > 0) {
      const { added, remaining, checkedAt } = pending[0];
      const message = `${rule.provider} được nạp thêm: +${added} credits\nSố dư mới: ${remaining} credits\nKiểm tra lúc: ${formatCheckedAt(checkedAt, this.config.timezone)}`;
      const failure = await this.send(message);
      if (failure !== null) {
        this.saveJournal(key, { ...journal, pending, retryAt: failure.retryAt ?? 0 }, sentAt, failure.error);
        return;
      }
      pending = pending.slice(1);
      sentAt = this.now();
      this.saveJournal(key, { ...journal, pending, retryAt: 0 }, sentAt, null);
    }
  }

  private saveJournal(key: string, journal: BalanceJournal, sentAt: number | null, error: string | null): void {
    this.store.setNotificationState(key, JSON.stringify(journal), sentAt, error);
  }

  private async send(message: string): Promise<{ error: string; retryAt: number | null } | null> {
    try {
      await this.bot.sendResourceAlert(message);
      return null;
    } catch (error) {
      const delay = telegramRetryDelay(error);
      return { error: sanitizeError(error, this.config.telegramBotToken), retryAt: delay === null ? null : this.now() + delay };
    }
  }
}

function readBalance(sample: MetricSample | undefined, now: number, maxAgeMs: number): Balance | null {
  if (!sample || sample.status === 'unknown' || sample.status === 'stale' || sample.remaining === null ||
      !Number.isSafeInteger(sample.remaining) || sample.remaining < 0 || sample.updatedAt === null) return null;
  const checkedAt = Date.parse(sample.updatedAt);
  if (!Number.isFinite(checkedAt) || checkedAt > now || now - checkedAt > maxAgeMs) return null;
  return { remaining: sample.remaining, checkedAt };
}

function severityFor(balance: number, threshold: number): Severity {
  if (balance === 0) return 'exhausted';
  return balance <= threshold ? 'low' : 'healthy';
}

function formatCheckedAt(checkedAt: number, timezone: string): string {
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: timezone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).format(checkedAt);
}

function formatMessage(rule: ResourceRule, severity: Exclude<Severity, 'healthy'>, sample: Balance, timezone: string): string {
  const heading = severity === 'exhausted' ? 'Đã hết credits' : 'Credits sắp hết';
  const threshold = severity === 'low' ? `\nNgưỡng cảnh báo: ${rule.threshold} credits` : '';
  const action = severity === 'exhausted'
    ? 'Vui lòng nạp thêm credits để tiếp tục sử dụng Nansen.'
    : 'Vui lòng nạp thêm credits vào tài khoản Nansen để tránh gián đoạn.';
  return `${heading}: ${rule.label} (${rule.provider}/${rule.key})\nCòn lại: ${sample.remaining} credits${threshold}\nKiểm tra lúc: ${formatCheckedAt(sample.checkedAt, timezone)}\n${action}`;
}

function telegramRetryDelay(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('retryDelayMs' in error)) return null;
  const delay = (error as TelegramSendError).retryDelayMs;
  return typeof delay === 'number' && Number.isFinite(delay) && delay > 0 ? delay : null;
}

function sanitizeError(error: unknown, token: string): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : 'Telegram resource alert failed';
  const sanitized = message.replace(/[\r\n\t]+/g, ' ').slice(0, 300);
  return token.length === 0 ? sanitized : sanitized.replaceAll(token, '[redacted]');
}
