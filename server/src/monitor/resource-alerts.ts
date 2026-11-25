import type { MonitorConfig } from './config.js';
import type { MonitorStore } from './store.js';
import type { MetricSample } from './types.js';
import type { TelegramBot, TelegramSendError } from './telegram.js';

type Severity = 'healthy' | 'low' | 'exhausted';
type ResourceRule = { provider: string; key: string; label: string; threshold: number };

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
  private readonly retryAfter = new Map<string, number>();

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
      const credits = this.store.snapshot(now, this.config.sampleIntervalMs * 3).credits;
      for (const rule of RESOURCE_RULES) {
        const sample = credits.find((item) => item.provider === rule.provider && item.key === rule.key);
        if (!sample || !isUsable(sample, now)) continue;
        const severity = severityFor(sample.remaining as number, rule.threshold);
        const stateKey = `resource-alert:${this.config.telegramResourceChatId}:${rule.provider}:${rule.key}`;
        const previous = this.store.notificationState(stateKey);
        if (severity === 'healthy') {
          this.store.setNotificationState(stateKey, 'healthy', null, null);
          this.retryAfter.delete(stateKey);
          continue;
        }
        if (previous?.state === 'exhausted' || (severity === 'low' && previous?.state === 'low')) continue;
        if ((this.retryAfter.get(stateKey) ?? 0) > now) continue;

        try {
          await this.bot.sendResourceAlert(formatMessage(rule, severity, sample, this.config.timezone));
          this.store.setNotificationState(stateKey, severity, now, null);
          this.retryAfter.delete(stateKey);
        } catch (error) {
          this.store.setNotificationState(
            stateKey,
            previous?.state ?? 'healthy',
            previous?.sentAt ?? null,
            sanitizeError(error, this.config.telegramBotToken),
          );
          const retryDelayMs = telegramRetryDelay(error);
          if (retryDelayMs !== null) this.retryAfter.set(stateKey, now + retryDelayMs);
        }
      }
    } finally {
      this.ticking = false;
    }
  }
}

function isUsable(sample: MetricSample, now: number): boolean {
  if (sample.status === 'unknown' || sample.status === 'stale' || sample.remaining === null ||
      !Number.isFinite(sample.remaining) || sample.remaining < 0 || sample.updatedAt === null) return false;
  const checkedAt = Date.parse(sample.updatedAt);
  return Number.isFinite(checkedAt) && checkedAt <= now;
}

function severityFor(balance: number, threshold: number): Severity {
  if (balance === 0) return 'exhausted';
  return balance <= threshold ? 'low' : 'healthy';
}

function formatMessage(rule: ResourceRule, severity: Exclude<Severity, 'healthy'>, sample: MetricSample, timezone: string): string {
  const balance = sample.remaining as number;
  const checked = new Intl.DateTimeFormat('vi-VN', {
    timeZone: timezone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(sample.updatedAt as string));
  const heading = severity === 'exhausted' ? 'Đã hết credits' : 'Credits sắp hết';
  const threshold = severity === 'low' ? `\nNgưỡng cảnh báo: ${rule.threshold} credits` : '';
  const action = severity === 'exhausted'
    ? 'Vui lòng nạp thêm credits để tiếp tục sử dụng Nansen.'
    : 'Vui lòng nạp thêm credits vào tài khoản Nansen để tránh gián đoạn.';
  return `${heading}: ${rule.label} (${rule.provider}/${rule.key})\nCòn lại: ${balance} credits${threshold}\nKiểm tra lúc: ${checked}\n${action}`;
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
