export interface MonitorConfig {
  port: number;
  apiToken: string;
  dbPath: string;
  sampleIntervalMs: number;
  apiAUrl: string;
  apiBUrl: string;
  alertANotBeforeMs: number;
  gatewayUrl: string;
  webAUrl: string;
  webBUrl: string;
  chromeAUrl: string;
  chromeBUrl: string;
  gatewayChromeUrl: string;
  publicSiteUrl: string;
  fomoProdUrl: string;
  fomoHeartbeatPath: string;
  walletHeartbeatPath: string;
  nansenWarnRemaining: number;
  dailyReportHour: number;
  nansenDailyReportUtcHour: number;
  timezone: string;
  discordBotToken: string;
  discordChannelId: string;
  telegramBotToken: string;
  telegramChatId: string;
  telegramPeriodicChatId: string;
  telegramResourceChatId: string;
  telegramOpsChatId: string;
  telegramAlertThreadId?: number;
}

function integer(raw: string | undefined, fallback: number, name: string, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer in ${min}..${max}`);
  }
  return value;
}

function nonNegative(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a finite number >= 0`);
  return value;
}

function required(raw: string | undefined, name: string): string {
  if (raw === undefined || raw.trim() === '') throw new Error(`${name} is required`);
  return raw;
}

function optionalThreadId(raw: string | undefined, name: string): number | undefined {
  return raw === undefined || raw.trim() === ''
    ? undefined
    : integer(raw, 0, name, 1, Number.MAX_SAFE_INTEGER);
}

export function readMonitorConfig(env: NodeJS.ProcessEnv = process.env): MonitorConfig {
  const timezone = env.MONITOR_TIMEZONE?.trim() || 'Asia/Ho_Chi_Minh';
  new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(0);
  const telegramChatId = env.TELEGRAM_CHAT_ID?.trim() || '';
  const telegramPeriodicChatId = env.TELEGRAM_PERIODIC_CHAT_ID?.trim() || '';
  const telegramResourceChatId = env.TELEGRAM_RESOURCE_CHAT_ID?.trim() || '';
  const telegramOpsChatId = env.TELEGRAM_OPS_CHAT_ID?.trim() || '';
  const telegramBotToken = env.TELEGRAM_BOT_TOKEN?.trim() || '';
  const telegramAlertThreadId = optionalThreadId(env.TELEGRAM_ALERT_THREAD_ID, 'TELEGRAM_ALERT_THREAD_ID');
  if (telegramAlertThreadId !== undefined && telegramChatId === '') {
    throw new Error('TELEGRAM_CHAT_ID is required when Telegram alert topics are configured');
  }
  if (telegramPeriodicChatId !== '' && telegramPeriodicChatId.toLowerCase() === telegramChatId.toLowerCase()) {
    throw new Error('TELEGRAM_PERIODIC_CHAT_ID must differ from TELEGRAM_CHAT_ID');
  }
  if (telegramResourceChatId !== '' && telegramResourceChatId.toLowerCase() === telegramChatId.toLowerCase()) {
    throw new Error('TELEGRAM_RESOURCE_CHAT_ID must differ from TELEGRAM_CHAT_ID');
  }
  if (telegramResourceChatId !== '' &&
      telegramPeriodicChatId.toLowerCase() === telegramResourceChatId.toLowerCase()) {
    throw new Error('TELEGRAM_RESOURCE_CHAT_ID must differ from TELEGRAM_PERIODIC_CHAT_ID');
  }
  if (telegramResourceChatId !== '' && telegramBotToken === '') {
    throw new Error('TELEGRAM_BOT_TOKEN is required when TELEGRAM_RESOURCE_CHAT_ID is configured');
  }
  if (telegramOpsChatId !== '' && telegramBotToken === '') {
    throw new Error('TELEGRAM_BOT_TOKEN is required when TELEGRAM_OPS_CHAT_ID is configured');
  }

  return {
    apiToken: required(env.MONITOR_API_TOKEN, 'MONITOR_API_TOKEN'),
    port: integer(env.MONITOR_PORT, 8126, 'MONITOR_PORT', 1, 65535),
    dbPath: env.MONITOR_DB_PATH?.trim() || '/data/monitor.sqlite3',
    sampleIntervalMs: integer(env.MONITOR_SAMPLE_INTERVAL_MS, 60_000, 'MONITOR_SAMPLE_INTERVAL_MS', 5_000, 3_600_000),
    apiAUrl: env.MONITOR_API_A_URL?.trim() || 'http://signal-scan-api-a:3001',
    apiBUrl: env.MONITOR_API_B_URL?.trim() || '',
    alertANotBeforeMs: integer(env.MONITOR_ALERT_A_NOT_BEFORE_MS, 0, 'MONITOR_ALERT_A_NOT_BEFORE_MS', 0, Number.MAX_SAFE_INTEGER),
    gatewayUrl: env.MONITOR_GATEWAY_URL?.trim() || 'http://gateway:8130',
    webAUrl: env.MONITOR_WEB_A_URL?.trim() || 'http://signal-scan-web-a/',
    webBUrl: env.MONITOR_WEB_B_URL?.trim() || '',
    chromeAUrl: env.MONITOR_CHROME_A_URL?.trim() || 'http://signal-scan-chrome-a:3000/pressure',
    chromeBUrl: env.MONITOR_CHROME_B_URL?.trim() || '',
    gatewayChromeUrl: env.MONITOR_GATEWAY_CHROME_URL?.trim() || 'http://signal-scan-gateway-chrome:3000/pressure',
    publicSiteUrl: env.MONITOR_PUBLIC_SITE_URL?.trim() || 'http://167.86.101.228:8443/healthz',
    fomoProdUrl: env.MONITOR_FOMO_PROD_URL?.trim() || 'http://signal-scan-fomo-a:8080/health',
    fomoHeartbeatPath: env.MONITOR_FOMO_HEARTBEAT_PATH?.trim() || '/run/watcher-heartbeats/fomo',
    walletHeartbeatPath: env.MONITOR_WALLET_HEARTBEAT_PATH?.trim() || '/run/watcher-heartbeats/wallet',
    nansenWarnRemaining: nonNegative(env.MONITOR_NANSEN_WARN_REMAINING, 2, 'MONITOR_NANSEN_WARN_REMAINING'),
    dailyReportHour: integer(env.MONITOR_DAILY_REPORT_HOUR, 8, 'MONITOR_DAILY_REPORT_HOUR', 0, 23),
    nansenDailyReportUtcHour: integer(env.MONITOR_NANSEN_DAILY_REPORT_UTC_HOUR, 0, 'MONITOR_NANSEN_DAILY_REPORT_UTC_HOUR', 0, 23),
    timezone,
    discordBotToken: env.DISCORD_BOT_TOKEN?.trim() || '',
    discordChannelId: env.DISCORD_CHANNEL_ID?.trim() || '',
    telegramBotToken,
    telegramChatId,
    telegramPeriodicChatId,
    telegramResourceChatId,
    telegramOpsChatId,
    ...(telegramAlertThreadId !== undefined ? { telegramAlertThreadId } : {}),
  };
}
