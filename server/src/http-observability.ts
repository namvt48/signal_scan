import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createLogger, parseLevel, type Logger } from './log.js';
import { config } from './config.js';

interface RequestContext {
  id: string;
  fields: Record<string, string | number | boolean>;
}
const requestContext = new AsyncLocalStorage<RequestContext>();
export const apiLog: Logger = createLogger({ level: parseLevel(config.logLevel), dedupeMs: 0 });

export function getRequestId(): string | undefined { return requestContext.getStore()?.id; }
const SAFE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function validatedRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_ID.test(value) ? value : undefined;
}

export function getRequestLogFields(): Readonly<Record<string, string | number | boolean>> {
  return requestContext.getStore()?.fields ?? {};
}
export function setRequestLogFields(fields: Record<string, string | number | boolean>): void {
  const context = requestContext.getStore();
  if (context) Object.assign(context.fields, fields);
}

export function runWithRequestId<T>(id: string, fn: () => T): T {
  return requestContext.run({ id, fields: {} }, fn);
}
export function newRequestId(): string { return randomUUID(); }
