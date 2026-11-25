import type { MonitorConfig } from './config.js';
import type { MonitorStore } from './store.js';
import type { MetricSample } from './types.js';
import type { TelegramBot, TelegramSendError } from './telegram.js';

/**
 * Sends a daily credit summary at 00:00 UTC (configurable hour) to the Telegram resource channel.
 * Reports current remaining credits and credits consumed yesterday (UTC day).
 */
export class NansenDailyReport {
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
      const date = new Date(now);
      const targetUtcHour = this.config.nansenDailyReportUtcHour ?? 0;
      if (date.getUTCHours() !== targetUtcHour) return;

      const todayUtc = date.toISOString().slice(0, 10);
      const stateKey = `resource-alert:daily:${this.config.telegramResourceChatId}:${todayUtc}`;
      const previous = this.store.notificationState(stateKey);
      if (previous?.state === 'sent' || previous?.state === 'sending') return;
      if ((this.retryAfter.get(stateKey) ?? 0) > now) return;

      const credits = this.store.snapshot(now, this.config.sampleIntervalMs * 3).credits;
      const sample = credits.find((item) => item.provider === 'Nansen' && item.key === 'account-balance');
      if (!sample || !isUsable(sample, now)) return;

      const yesterdayEnd = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0);
      const yesterdayStart = yesterdayEnd - 86_400_000;
      const yesterdayDateStr = new Date(yesterdayStart).toISOString().slice(0, 10);
      const consumedYesterday = this.store.nansenUsageBetween(yesterdayStart, yesterdayEnd);

      const text = formatDailyReport({
        balance: sample.remaining as number,
        consumedYesterday,
        yesterdayDateStr,
        checkedAt: sample.updatedAt as string,
        timezone: this.config.timezone,
        warnThreshold: 1000,
      });

      try {
        await this.bot.sendResourceAlert(text);
        this.store.setNotificationState(stateKey, 'sent', now, null);
        this.retryAfter.delete(stateKey);
      } catch (error) {
        this.store.setNotificationState(
          stateKey,
          'failed',
          previous?.sentAt ?? null,
          sanitizeError(error, this.config.telegramBotToken),
        );
        const retryDelayMs = telegramRetryDelay(error);
        if (retryDelayMs !== null) this.retryAfter.set(stateKey, now + retryDelayMs);
      }
    } finally {
      this.ticking = false;
    }
  }
}

function isUsable(sample: MetricSample, now: number): boolean {
  if (
    sample.status === 'unknown' ||
    sample.status === 'stale' ||
    sample.remaining === null ||
    !Number.isFinite(sample.remaining) ||
    sample.remaining < 0 ||
    sample.updatedAt === null
  ) {
    return false;
  }
  const checkedAt = Date.parse(sample.updatedAt);
  return Number.isFinite(checkedAt) && checkedAt <= now;
}

export function formatDailyReport(params: {
  balance: number;
  consumedYesterday: number;
  yesterdayDateStr: string;
  checkedAt: string;
  timezone: string;
  warnThreshold?: number;
}): string {
  const { balance, consumedYesterday, yesterdayDateStr, checkedAt, timezone, warnThreshold = 1000 } = params;
  const checked = new Intl.DateTimeFormat('vi-VN', {
    timeZone: timezone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(checkedAt));

  const parts = yesterdayDateStr.split('-');
  const formattedYesterday = parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : yesterdayDateStr;

  const lines = [
    '📊 Báo cáo Nansen Credit (00:00 UTC)',
    '',
    `• Còn lại: ${balance.toLocaleString('en-US')} credits`,
    `• Tiêu thụ hôm qua (${formattedYesterday} UTC): ${consumedYesterday.toLocaleString('en-US')} credits`,
    `• Thời gian kiểm tra: ${checked}`,
  ];

  if (balance === 0) {
    lines.push('', '⚠️ Cảnh báo: Tài khoản Nansen đã hết credits! Vui lòng nạp thêm.');
  } else if (balance <= warnThreshold) {
    lines.push('', `⚠️ Cảnh báo: Credits còn lại dưới ngưỡng cảnh báo (${warnThreshold.toLocaleString('en-US')} credits). Vui lòng nạp thêm.`);
  }

  return lines.join('\n');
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
