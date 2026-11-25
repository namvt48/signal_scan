import { AsyncLocalStorage } from 'node:async_hooks';
import type { Logger } from './log.js';
import { apiLog, getRequestId, getRequestLogFields, newRequestId, runWithRequestId, setRequestLogFields } from './http-observability.js';
import { runPublicApiWorkers } from './public-api-workers.js';
import { installGracefulShutdown } from './http-lifecycle.js';
import { createServer, type Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import express, { type Express, type Response as ExpressResponse } from 'express';
import { config } from './config.js';
import type { PublicAlert } from './public-api-contract.js';

const WINDOW_MS = 60_000;
const RESPONSE_CACHE_MAX_ENTRIES = 1_024;
const RESPONSE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const REQUESTS_PER_WINDOW = 240;
const MAX_QUOTA_CLIENTS = 4_096;
const TRUSTED_PUBLIC_API_PROXY_IP = '172.20.0.1';
const MAX_PAGE = 100;
const INTERNAL_TIMEOUT_MS = 10_000;
const WS_POLL_MS = 500;
const WS_MAX_BUFFERED_BYTES = 1_048_576;
const WS_PAGE_SIZE = 100;
const MAX_WS_CONNECTIONS = 64;
const MAX_CONCURRENT = 24;
const CHAINS = ['sol', 'base', 'bsc', 'robinhood'] as const;
/** FOMO data additionally tracks `eth`; token/watch endpoints stay on CHAINS. */
const FOMO_CHAINS = [...CHAINS, 'eth'] as const;
/** Backend returned 404; only surfaced when the caller opts in via `preserveNotFound`. */
const NOT_FOUND = Symbol('backend-not-found');
type InternalResponse = unknown | null | typeof NOT_FOUND;
interface AlertStream {
  path: string;
  baseUrl: string | undefined;
  origin: 'main' | 'fomo';
  clients: Map<WebSocket, { cursor: number; alive: boolean }>;
  polling: boolean;
  closing?: boolean;
}
interface WindowState { start: number; count: number }
const EXPORT_RESOURCES: Readonly<Record<string, true>> = {
  tokens: true, wallets: true, latestAlertId: true, alerts: true, token: true, detail: true, fomoToken: true,
  balance: true, activity: true, trades: true, fomoUsers: true, fomoTokens: true, fomoTokenStats: true,
  fomoTrades: true, fomoPositions: true, description: true, descriptionHistory: true,
};

function publicQueryLogFields(query: Record<string, string | number>, origin: 'main' | 'fomo'): Record<string, string | number> {
  const resource = typeof query.resource === 'string' && Object.hasOwn(EXPORT_RESOURCES, query.resource) ? query.resource : 'unknown';
  const fields: Record<string, string | number> = { resource, origin };
  const limit = query.limit;
  const afterId = query.afterId;
  if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 1 && limit <= 200) fields.limit = limit;
  if (typeof afterId === 'number' && Number.isSafeInteger(afterId) && afterId >= 0) {
    fields[resource === 'tokens' || resource === 'fomoTokens' ? 'offset' : 'afterId'] = afterId;
  }
  return fields;
}

function parsePage(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}
function parseTimeRange(fromRaw: unknown, toRaw: unknown): { from: number; to: number } | null {
  const now = fromRaw === undefined && toRaw === undefined ? Math.floor(Date.now() / 1000) * 1000 : Date.now();
  const from = parsePage(fromRaw, now - 86_400_000);
  const to = parsePage(toRaw, now);
  return from !== null && to !== null && from >= 0 && to > from && to - from <= 31 * 86_400_000 ? { from, to } : null;
}

export function createPublicApiServer(options: { internalUrl?: string; internalToken?: string; fomoInternalUrl?: string; heartbeatIntervalMs?: number; logger?: Logger } = {}): Server {
  const app = createPublicApiApp(options);
  const logger = options.logger ?? apiLog;
  const server = createServer(app);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const token = options.internalToken ?? config.publicApiExportToken;
  const streams: Record<string, AlertStream> = {
    '/api/v1/ws': { path: '/api/v1/ws', baseUrl: options.internalUrl ?? config.publicApiInternalUrl, origin: 'main', clients: new Map(), polling: false },
    '/api/v1/fomo/ws': { path: '/api/v1/fomo/ws', baseUrl: options.fomoInternalUrl ?? config.publicApiFomoInternalUrl, origin: 'fomo', clients: new Map(), polling: false },
  };
  const upgradeIds = new WeakMap<object, string>();
  const socketIds = new WeakMap<WebSocket, string>();
  const wsFailureLoggedAt = new Map<'main' | 'fomo', number>();
  sockets.on('headers', (headers, request) => {
    const requestId = upgradeIds.get(request);
    if (requestId) headers.push(`X-Request-ID: ${requestId}`);
  });
  let reservedConnections = 0;
  server.on('drain', () => {
    draining = true;
    app.locals.draining = true;
    for (const stream of Object.values(streams)) {
      for (const ws of stream.clients.keys()) ws.close(1012, 'service restarting');
      stream.clients.clear();
    }
  });

  let draining = false;
  server.on('upgrade', (request, socket, head) => {
    const requestId = newRequestId();
    upgradeIds.set(request, requestId);
    logger.info('public_api_websocket', { requestId, event: 'handshake', route: request.url?.startsWith('/api/v1/fomo/ws') ? '/api/v1/fomo/ws' : '/api/v1/ws', remoteIp: request.socket.remoteAddress ?? null });
    let pathname: string;
    let requestedCursor: number | undefined;
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      pathname = url.pathname;
      if (url.searchParams.has('after_id')) {
        const value = url.searchParams.get('after_id')!;
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
          logger.warn('public_api_websocket', { requestId, event: 'handshake_rejected', reason: 'invalid_cursor', status: 400 });
          socket.end(`HTTP/1.1 400 Bad Request\r\nX-Request-ID: ${requestId}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
          return;
        }
        requestedCursor = Number(value);
      }
    }
    catch {
      logger.warn('public_api_websocket', { requestId, event: 'handshake_rejected', reason: 'malformed_url', status: null });
      socket.destroy();
      return;
    }
    if (draining) {
      logger.warn('public_api_websocket', { requestId, event: 'handshake_rejected', reason: 'draining', status: 503 });
      socket.end(`HTTP/1.1 503 Service Unavailable\r\nX-Request-ID: ${requestId}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    if (streams[pathname] === undefined) {
      logger.warn('public_api_websocket', { requestId, event: 'handshake_rejected', reason: 'unknown_route', status: null });
      socket.destroy();
      return;
    }
    if (reservedConnections >= MAX_WS_CONNECTIONS) {
      logger.warn('public_api_websocket', { requestId, event: 'handshake_rejected', reason: 'connection_limit', status: 503 });
      socket.end(`HTTP/1.1 503 Service Unavailable\r\nX-Request-ID: ${requestId}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    reservedConnections++;
    const releaseReservation = () => { reservedConnections--; };
    socket.once('close', releaseReservation);
    sockets.handleUpgrade(request, socket, head, (ws) => {
      socketIds.set(ws, upgradeIds.get(request) ?? newRequestId());
      (ws as WebSocket & { requestedCursor?: number }).requestedCursor = requestedCursor;
      sockets.emit('connection', ws, request);
    });
  });
  sockets.on('connection', (ws, request) => {
    let stream: AlertStream | undefined;
    try { stream = streams[new URL(request.url ?? '/', 'http://localhost').pathname]; }
    catch { stream = undefined; }
    if (stream === undefined || draining) { ws.close(1012, 'service restarting'); return; }
    const clients = stream.clients;
    void (async () => {
      const requested = (ws as WebSocket & { requestedCursor?: number }).requestedCursor;
      const page = await fetchAlerts(stream!.baseUrl, { resource: 'latestAlertId', afterId: 0, limit: 1, origin: stream!.origin, requestId: socketIds.get(ws) });
      if (draining || ws.readyState !== WebSocket.OPEN) {
        ws.close(1012, 'service restarting');
        return;
      }
      if (page === null) { ws.close(1011, 'data source unavailable'); return; }
      const cursor = requested ?? page.nextId;
      const initial = requested === undefined ? page : await fetchAlerts(stream!.baseUrl, { resource: 'alerts', afterId: requested, limit: 1, origin: stream!.origin, requestId: socketIds.get(ws) });
      if (draining || ws.readyState !== WebSocket.OPEN) {
        ws.close(1012, 'service restarting');
        return;
      }
      if (initial === null) { ws.close(1011, 'data source unavailable'); return; }
      if (requested !== undefined && (requested > page.nextId || initial.gap)) {
        ws.send(JSON.stringify({ type: requested > page.nextId ? 'invalid_cursor' : 'cursor_gap', afterId: requested, oldestAvailableId: initial.oldestAvailableId ?? null }));
        ws.close(1008, 'cursor unavailable');
        return;
      }
      clients.set(ws, { cursor, alive: true });
      ws.send(JSON.stringify({ type: 'ready', afterId: cursor }));
    })();
    ws.on('error', (error) => logger.warn('public_api_websocket', { requestId: socketIds.get(ws), event: 'error', errorName: error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'UnknownError' }));
    ws.on('close', (code) => {
      clients.delete(ws);
      logger.info('public_api_websocket', { requestId: socketIds.get(ws), event: 'close', code });
    });
    ws.on('message', () => ws.close(1008, 'server-to-client stream only'));
    ws.on('pong', () => {
      const state = clients.get(ws);
      if (state) state.alive = true;
    });
  });
  const heartbeat = setInterval(() => {
    for (const stream of Object.values(streams)) {
      for (const [ws, state] of stream.clients) {
        if (!state.alive) {
          stream.clients.delete(ws);
          ws.terminate();
          continue;
        }
        state.alive = false;
        ws.ping();
      }
    }
  }, options.heartbeatIntervalMs ?? 25_000);
  heartbeat.unref();

  const timer = setInterval(() => {
    for (const stream of Object.values(streams)) {
      if (stream.polling || stream.clients.size === 0) continue;
      stream.polling = true;
      void pollStream(stream).finally(() => { stream.polling = false; });
    }
  }, WS_POLL_MS);
  timer.unref();
  server.once('close', () => { clearInterval(timer); clearInterval(heartbeat); sockets.close(); });

  async function pollStream(stream: AlertStream): Promise<void> {
    const clients = stream.clients;
    for (const [ws] of clients) {
      if (ws.readyState !== WebSocket.OPEN) clients.delete(ws);
      else if (ws.bufferedAmount > WS_MAX_BUFFERED_BYTES) {
        ws.close(1013, 'consumer too slow');
        clients.delete(ws);
      }
    }
    if (clients.size === 0 || draining) return;
    let afterId = Math.min(...Array.from(clients.values(), (state) => state.cursor));
    const firstClient = clients.keys().next().value as WebSocket | undefined;
    const requestId = firstClient === undefined ? undefined : socketIds.get(firstClient);
    const page = await fetchAlerts(stream.baseUrl, { resource: 'alerts', afterId, limit: WS_PAGE_SIZE, origin: stream.origin, requestId });
    if (page === null) {
      for (const ws of clients.keys()) ws.close(1011, 'data source unavailable');
      clients.clear();
      return;
    }
    for (const alert of page.data) {
      if (alert.metric !== 'trackerBuy' && alert.metric !== 'trackerSell') continue;
      for (const [ws, state] of clients) {
        if (alert.id <= state.cursor || ws.readyState !== WebSocket.OPEN) continue;
        if (ws.bufferedAmount > WS_MAX_BUFFERED_BYTES) {
          clients.delete(ws);
          ws.terminate();
          continue;
        }
        const eventType = alert.metric === 'trackerSell' ? 'outflow' : 'inflow';
        ws.send(JSON.stringify({ type: eventType, data: alert }));
      }
    }
    afterId = page.nextId;
    for (const [ws, state] of clients) {
      if (afterId <= state.cursor) continue;
      state.cursor = afterId;
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'cursor', afterId }));
    }
  }

  async function fetchAlerts(base: string | undefined, query: { resource: string; afterId: number; limit: number; origin?: 'main' | 'fomo'; requestId?: string }): Promise<{ data: PublicAlert[]; nextId: number; oldestAvailableId?: number | null; gap?: boolean } | null> {
    const origin = query.origin ?? 'main';
    const sharedFetchId = newRequestId();
    const started = performance.now();
    const logFailure = (status: number | null, errorName?: string, errorBodyDisposition?: 'no_body' | 'cancelled' | 'cancel_failed'): void => {
      const now = Date.now();
      const previous = wsFailureLoggedAt.get(origin);
      if (previous !== undefined && now - previous < 30_000) return;
      wsFailureLoggedAt.set(origin, now);
      logger.warn('public_api_upstream', { requestId: query.requestId, sharedFetchId, resource: query.resource, origin, status, durationMs: Math.round(performance.now() - started), ...(errorName ? { errorName } : {}), ...(errorBodyDisposition ? { errorBodyDisposition } : {}) });
    };
    if (!base || !token) {
      logFailure(null, 'ConfigurationError');
      return null;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), INTERNAL_TIMEOUT_MS);
    try {
      const url = new URL('/api/internal/public-export', base);
      url.searchParams.set('resource', query.resource);
      url.searchParams.set('afterId', String(query.afterId));
      url.searchParams.set('limit', String(query.limit));
      url.searchParams.set('origin', origin);
      const response = await fetch(url, { headers: { authorization: `Bearer ${token}`, ...(query.requestId ? { 'x-request-id': query.requestId } : {}) }, signal: controller.signal, redirect: 'error' });
      if (!response.ok) {
        let errorBodyDisposition: 'no_body' | 'cancelled' | 'cancel_failed' = 'no_body';
        if (response.body) {
          try {
            await response.body.cancel();
            errorBodyDisposition = 'cancelled';
          } catch {
            errorBodyDisposition = 'cancel_failed';
          }
        }
        logFailure(response.status, undefined, errorBodyDisposition);
        return null;
      }
      return await response.json() as { data: PublicAlert[]; nextId: number; oldestAvailableId?: number | null; gap?: boolean };
    } catch (error) {
      const errorName = error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'UnknownError';
      logFailure(null, errorName);
      return null;
    } finally { clearTimeout(timeout); }
  }
  return server;
}
export function createPublicApiApp(options: { internalUrl?: string; internalToken?: string; fomoInternalUrl?: string; logger?: Logger; trustedProxyIp?: string } = {}): Express {
  const internalUrl = options.internalUrl ?? config.publicApiInternalUrl;
  const logger = options.logger ?? apiLog;
  const internalToken = options.internalToken ?? config.publicApiExportToken;
  const fomoInternalUrl = options.fomoInternalUrl ?? config.publicApiFomoInternalUrl;
  const trustedProxyIp = options.trustedProxyIp ?? TRUSTED_PUBLIC_API_PROXY_IP;
  const quotaStates = new Map<string, WindowState>();
  const responseCache = new Map<string, { expiresAt: number; value: unknown; bytes: number }>();
  const cachedResponseBodies = new WeakMap<object, string>();
  interface Flight {
    controller: AbortController;
    promise: Promise<InternalResponse>;
    subscribers: number;
    settled: boolean;
    id: string;
  }
  const requestSignals = new AsyncLocalStorage<AbortSignal>();
  const pending = new Map<string, Flight>();
  let responseCacheBytes = 0;
  let inFlight = 0;
  const app = express();
  const sendJson = (res: ExpressResponse, value: unknown): void => {
    if (typeof value === 'object' && value !== null) {
      const body = cachedResponseBodies.get(value);
      if (body !== undefined) {
        res.type('json').send(body);
        return;
      }
    }
    res.json(value);
  };
  // Docker publishes the API to loopback; only Caddy reaches it via this gateway peer.
  app.set('trust proxy', (address: string) => address === trustedProxyIp || address === `::ffff:${trustedProxyIp}`);
  app.use((req, res, next) => {
    const requestId = newRequestId();
    const requestController = new AbortController();
    requestSignals.run(requestController.signal, () => {
      req.once('aborted', () => requestController.abort());
      res.once('close', () => { if (!res.writableFinished) requestController.abort(); });
      runWithRequestId(requestId, () => {
      res.setHeader('X-Request-ID', requestId);
      const started = performance.now();
      const collection = req.path === '/api/v1/tokens' ? 'tokens' : req.path === '/api/v1/fomo/tokens' ? 'fomoTokens' : undefined;
      if (collection) {
        const limit = parsePage(req.query.limit, 50);
        const offset = parsePage(req.query.offset, 0);
        const valid = limit !== null && limit >= 1 && limit <= MAX_PAGE && offset !== null && offset <= 1_000_000;
        setRequestLogFields({
          resource: collection,
          origin: collection === 'tokens' ? 'main' : 'fomo',
          paginationValid: valid,
          ...(valid ? { limit: limit!, offset: offset! } : {}),
        });
      }
      let finished = false;
      const logCompletion = (event: 'complete' | 'client_disconnect') => {
        if (finished) return;
        finished = true;
        const route = req.route?.path;
        const routeId = typeof route === 'string'
          ? route
          : req.path === '/api/v1/tokens' || req.path === '/api/v1/fomo/tokens' ? req.path : 'unmatched';
        const addressRoute = typeof route === 'string' && (/^\/api\/v1\/tokens\/:chain\/:address(?:\/|$)/.test(route) || /^\/api\/v1\/fomo\/tokens\/:chain\/:address(?:\/|$)/.test(route));
        const chain = addressRoute && typeof req.params.chain === 'string' && /^[a-z]{2,12}$/.test(req.params.chain) ? req.params.chain : undefined;
        const ca = addressRoute && typeof req.params.address === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(req.params.address) ? req.params.address : undefined;
        logger.info('public_api_request', {
          ...getRequestLogFields(),
          requestId,
          method: /^[A-Z]{1,12}$/.test(req.method) ? req.method : 'OTHER',
          route: routeId,
          ...(chain && ca ? { chain, ca } : {}),
          status: res.headersSent ? res.statusCode : null,
          durationMs: Math.round(performance.now() - started),
          responseBytes: res.getHeader('content-length') ?? null,
          event,
          remoteIp: req.socket.remoteAddress ?? null,
        });
      };
      res.once('finish', () => logCompletion('complete'));
      res.once('close', () => { if (!res.writableFinished) logCompletion('client_disconnect'); });
      next();
      });
    });
  });
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (req.path === '/readyz') { next(); return; }
    const now = Date.now();
    const clientIp = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    let clientWindow = quotaStates.get(clientIp);
    if (!clientWindow || now - clientWindow.start >= WINDOW_MS) {
      quotaStates.delete(clientIp);
      while (quotaStates.size >= MAX_QUOTA_CLIENTS) {
        const oldest = quotaStates.entries().next().value;
        if (!oldest || now - oldest[1].start < WINDOW_MS) break;
        quotaStates.delete(oldest[0]);
      }
      if (quotaStates.size >= MAX_QUOTA_CLIENTS) {
        const oldestIp = quotaStates.keys().next().value;
        if (oldestIp !== undefined) quotaStates.delete(oldestIp);
      }
      clientWindow = { start: now, count: 0 };
      quotaStates.set(clientIp, clientWindow);
    }
    if (clientWindow.count >= REQUESTS_PER_WINDOW) {
      logger.warn('public_api_rejected', { requestId: getRequestId(), ...getRequestLogFields(), reason: 'quota', status: 429 });
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((WINDOW_MS - (now - clientWindow.start)) / 1000))));
      res.status(429).json({ error: 'rate limit exceeded' }); return;
    }
    clientWindow.count += 1;
    if (inFlight >= MAX_CONCURRENT) {
      logger.warn('public_api_rejected', { requestId: getRequestId(), ...getRequestLogFields(), reason: 'busy', status: 503 });
      res.setHeader('Retry-After', '1');
      res.status(503).json({ error: 'service busy' }); return;
    }
    inFlight += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inFlight -= 1;
    };
    res.once('finish', release);
    res.once('close', release);
    next();
  });
  app.get('/readyz', async (_req, res) => {
    if (app.locals.draining) { res.status(503).json({ status: 'not_ready' }); return; }
    if (!internalUrl || !fomoInternalUrl || !internalToken) { res.status(503).json({ status: 'not_ready' }); return; }
    const [main, fomo] = await Promise.all([
      internal({ resource: 'tokens', limit: 1, afterId: 0 }, { cache: false }),
      internal({ resource: 'fomoTokens', limit: 1, afterId: 0 }, { baseUrl: fomoInternalUrl, origin: 'fomo', cache: false }),
    ]);
    if (main === null || fomo === null) { res.status(503).json({ status: 'not_ready' }); return; }
    res.json({ status: 'ready', release: process.env.RELEASE_ID ?? 'unknown' });
  });
  app.get('/api/v1/status', (_req, res) => res.json({ status: 'ok', version: 'v1' }));
  app.get('/api/v1/chains', (_req, res) => res.json({ data: CHAINS }));
  app.get('/api/v1/tiers', (_req, res) => res.json({ data: ['S+', 'S', 'A+', 'A', 'B+', 'B', 'P'] }));
  app.get('/api/v1/tokens', async (req, res) => {
    const limit = parsePage(req.query.limit, 50); const offset = parsePage(req.query.offset, 0);
    if (limit === null || limit < 1 || limit > MAX_PAGE || offset === null || offset > 1_000_000) { res.status(400).json({ error: 'invalid pagination' }); return; }
    const result = await internal({ resource: 'tokens', limit, afterId: offset });
    if (result === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, result);
  });
  app.get('/api/v1/tokens/:chain/:address', async (req, res) => {
    if (!CHAINS.includes(req.params.chain as typeof CHAINS[number]) || req.params.address.length > 128) { res.status(400).json({ error: 'invalid token identity' }); return; }
    const result = await internal({ resource: 'token', chain: req.params.chain, ca: req.params.address }, { preserveNotFound: true });
    if (result === NOT_FOUND) { res.status(404).json({ error: 'token not found' }); return; }
    if (result === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, result);
  });
  app.get('/api/v1/tokens/:chain/:address/description', async (req, res) => {
    if (!FOMO_CHAINS.includes(req.params.chain as typeof FOMO_CHAINS[number]) || req.params.address.length < 1 || req.params.address.length > 128) {
      res.status(400).json({ error: 'invalid token identity' });
      return;
    }
    const result = await internal({ resource: 'description', chain: req.params.chain, ca: req.params.address }, { preserveNotFound: true, cache: false });
    if (result === NOT_FOUND) { res.status(404).json({ error: 'description not found' }); return; }
    if (result === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, result);
  });
  app.get('/api/v1/tokens/:chain/:address/description/history', async (req, res) => {
    if (!FOMO_CHAINS.includes(req.params.chain as typeof FOMO_CHAINS[number]) || req.params.address.length < 1 || req.params.address.length > 128) {
      res.status(400).json({ error: 'invalid token identity' });
      return;
    }
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 50));
    const result = await internal({ resource: 'descriptionHistory', chain: req.params.chain, ca: req.params.address, limit: String(limit) }, { preserveNotFound: true, cache: false });
    if (result === NOT_FOUND) { res.status(404).json({ error: 'token not found' }); return; }
    if (result === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, result);
  });
  for (const resource of ['market', 'metrics', 'history'] as const) app.get(`/api/v1/tokens/:chain/:address/${resource}`, async (req, res) => {
    if (!CHAINS.includes(req.params.chain as typeof CHAINS[number]) || req.params.address.length > 128) { res.status(400).json({ error: 'invalid token identity' }); return; }
    const result = await internal({ resource: 'token', chain: req.params.chain, ca: req.params.address }, { preserveNotFound: true });
    if (result === NOT_FOUND) { res.status(404).json({ error: 'token not found' }); return; }
    if (result === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    const token = result as { market: unknown; metrics: unknown; history: unknown };
    res.json({ data: token[resource] });
  });
  app.get('/api/v1/tokens/:chain/:address/detail', async (req, res) => {
    if (!CHAINS.includes(req.params.chain as typeof CHAINS[number]) || req.params.address.length > 128) { res.status(400).json({ error: 'invalid token identity' }); return; }
    const result = await internal({ resource: 'detail', chain: req.params.chain, ca: req.params.address }, { preserveNotFound: true });
    if (result === NOT_FOUND) { res.status(404).json({ error: 'token not found' }); return; }
    if (result === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, result);
  });
  app.get('/api/v1/tokens/:chain/:address/balance-chart', async (req, res) => {
    if (!CHAINS.includes(req.params.chain as typeof CHAINS[number]) || req.params.address.length > 128) { res.status(400).json({ error: 'invalid token identity' }); return; }
    const window = req.query.window ?? 'day';
    if (typeof window !== 'string' || (window !== 'day' && window !== 'week' && window !== 'month')) { res.status(400).json({ error: 'invalid window' }); return; }
    const result = await internal({ resource: 'balance', chain: req.params.chain, ca: req.params.address, window }, { preserveNotFound: true });
    if (result === NOT_FOUND) { res.status(404).json({ error: 'token not found' }); return; }
    if (result === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, result);
  });
  app.get('/api/v1/tokens/:chain/:address/activity', async (req, res) => {
    const range = parseTimeRange(req.query.from, req.query.to);
    if (!CHAINS.includes(req.params.chain as typeof CHAINS[number]) || req.params.address.length > 128 || !range) { res.status(400).json({ error: 'invalid activity query' }); return; }
    const data = await internal({ resource: 'activity', chain: req.params.chain, ca: req.params.address, ...range }, { preserveNotFound: true });
    if (data === NOT_FOUND) { res.status(404).json({ error: 'token not found' }); return; }
    if (data === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, data);
  });
  app.get('/api/v1/alerts', async (req, res) => {
    const afterId = parsePage(req.query.after_id, 0); const limit = parsePage(req.query.limit, 50);
    if (afterId === null || afterId < 0 || limit === null || limit < 1 || limit > MAX_PAGE) { res.status(400).json({ error: 'invalid pagination' }); return; }
    const data = await internal({ resource: 'alerts', afterId, limit, origin: 'main' });
    if (data === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, data);
  });
  app.get('/api/v1/wallets', async (req, res) => {
    const limit = parsePage(req.query.limit, 50); const offset = parsePage(req.query.offset, 0);
    if (limit === null || limit < 1 || limit > MAX_PAGE || offset === null || offset > 1_000_000) { res.status(400).json({ error: 'invalid pagination' }); return; }
    const result = await internal({ resource: 'wallets', limit, afterId: offset });
    if (result === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, result);
  });
  app.get('/api/v1/wallets/:id/trades', async (req, res) => {
    const range = parseTimeRange(req.query.from, req.query.to); const afterId = parsePage(req.query.after_id, 0); const limit = parsePage(req.query.limit, 50);
    if (req.params.id.length > 128 || !range || afterId === null || afterId < 0 || limit === null || limit < 1 || limit > MAX_PAGE) { res.status(400).json({ error: 'invalid trade query' }); return; }
    const data = await internal({ resource: 'trades', walletId: req.params.id, ...range, afterId, limit });
    if (data === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, data);
  });
  // FOMO routes use a distinct private export upstream configured by
  // PUBLIC_API_FOMO_INTERNAL_URL; its data source is deployment-specific.
  app.get('/api/v1/fomo/users', async (req, res) => {
    const limit = parsePage(req.query.limit, 50); const offset = parsePage(req.query.offset, 0);
    if (limit === null || limit < 1 || limit > MAX_PAGE || offset === null || offset > 1_000_000) { res.status(400).json({ error: 'invalid pagination' }); return; }
    const result = await fomoInternal({ resource: 'fomoUsers', limit, afterId: offset });
    if (result === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, result);
  });
  app.get('/api/v1/fomo/users/:id/trades', async (req, res) => {
    const range = parseTimeRange(req.query.from, req.query.to); const afterId = parsePage(req.query.after_id, 0); const limit = parsePage(req.query.limit, 50);
    if (req.params.id.length < 1 || req.params.id.length > 128 || !range || afterId === null || afterId < 0 || limit === null || limit < 1 || limit > MAX_PAGE) { res.status(400).json({ error: 'invalid fomo trade query' }); return; }
    const data = await fomoInternal({ resource: 'fomoTrades', userId: req.params.id, ...range, afterId, limit });
    if (data === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, data);
  });
  app.get('/api/v1/fomo/users/:id/positions', async (req, res) => {
    if (req.params.id.length < 1 || req.params.id.length > 128) { res.status(400).json({ error: 'invalid fomo user id' }); return; }
    const data = await fomoInternal({ resource: 'fomoPositions', userId: req.params.id });
    if (data === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, data);
  });
  app.get('/api/v1/fomo/tokens', async (req, res) => {
    const limit = parsePage(req.query.limit, 50); const offset = parsePage(req.query.offset, 0);
    if (limit === null || limit < 1 || limit > MAX_PAGE || offset === null || offset > 1_000_000) { res.status(400).json({ error: 'invalid pagination' }); return; }
    const result = await fomoInternal({ resource: 'fomoTokens', limit, afterId: offset });
    if (result === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, result);
  });
  app.get('/api/v1/fomo/tokens/:chain/:address', async (req, res) => {
    if (!FOMO_CHAINS.includes(req.params.chain as typeof FOMO_CHAINS[number]) || req.params.address.length < 1 || req.params.address.length > 128) { res.status(400).json({ error: 'invalid token identity' }); return; }
    const result = await fomoInternal({ resource: 'fomoToken', chain: req.params.chain, ca: req.params.address }, { preserveNotFound: true });
    if (result === NOT_FOUND) { res.status(404).json({ error: 'token not found' }); return; }
    if (result === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, result);
  });
  app.get('/api/v1/fomo/alerts', async (req, res) => {
    const afterId = parsePage(req.query.after_id, 0); const limit = parsePage(req.query.limit, 50);
    if (afterId === null || afterId < 0 || limit === null || limit < 1 || limit > MAX_PAGE) { res.status(400).json({ error: 'invalid pagination' }); return; }
    const data = await fomoInternal({ resource: 'alerts', afterId, limit, origin: 'fomo' });
    if (data === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, data);
  });
  app.get('/api/v1/fomo/wallets', async (req, res) => {
    const limit = parsePage(req.query.limit, 50); const offset = parsePage(req.query.offset, 0);
    if (limit === null || limit < 1 || limit > MAX_PAGE || offset === null || offset > 1_000_000) { res.status(400).json({ error: 'invalid pagination' }); return; }
    const result = await fomoInternal({ resource: 'wallets', limit, afterId: offset });
    if (result === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, result);
  });
  app.get('/api/v1/fomo/wallets/:id/trades', async (req, res) => {
    const range = parseTimeRange(req.query.from, req.query.to); const afterId = parsePage(req.query.after_id, 0); const limit = parsePage(req.query.limit, 50);
    if (req.params.id.length < 1 || req.params.id.length > 128 || !range || afterId === null || afterId < 0 || limit === null || limit < 1 || limit > MAX_PAGE) { res.status(400).json({ error: 'invalid trade query' }); return; }
    const data = await fomoInternal({ resource: 'trades', walletId: req.params.id, ...range, afterId, limit });
    if (data === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, data);
  });
  app.get('/api/v1/fomo/tokens/:chain/:address/users', async (req, res) => {
    if (!FOMO_CHAINS.includes(req.params.chain as typeof FOMO_CHAINS[number]) || req.params.address.length < 1 || req.params.address.length > 128) { res.status(400).json({ error: 'invalid token identity' }); return; }
    const data = await fomoInternal({ resource: 'fomoTokenStats', chain: req.params.chain, ca: req.params.address });
    if (data === null) { res.status(502).json({ error: 'data source unavailable' }); return; }
    sendJson(res, data);
  });
  type InternalOptions = { preserveNotFound?: boolean; baseUrl?: string; cache?: boolean; origin?: 'main' | 'fomo' };
  async function internal(query: Record<string, string | number>, options: InternalOptions & { preserveNotFound: true }): Promise<InternalResponse>;
  async function internal(query: Record<string, string | number>, options?: InternalOptions): Promise<unknown | null>;
  async function internal(
    query: Record<string, string | number>,
    options: InternalOptions = {},
  ): Promise<InternalResponse> {
    const origin = options.origin ?? 'main';
    const logFields = publicQueryLogFields(query, origin);
    const base = options.baseUrl ?? internalUrl;
    const requestId = getRequestId();
    if (!base || !internalToken) {
      logger.warn('public_api_upstream', { requestId, ...logFields, status: null, durationMs: 0, outcome: 'config_error', errorStage: 'config', reason: 'config_unavailable' });
      return null;
    }
    const url = new URL('/api/internal/public-export', base);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value));
    const key = url.toString() + (options.preserveNotFound ? '#notfound' : '');
    const cacheTtl = options.cache === false ? 0 : responseCacheTtl(query.resource);
    const cacheFields = { requestId, ...logFields };
    const cached = cacheTtl > 0 ? responseCache.get(key) : undefined;
    if (cached !== undefined && cached.expiresAt > Date.now()) {
      responseCache.delete(key);
      responseCache.set(key, cached);
      logger.info('public_api_cache', { ...cacheFields, outcome: 'hit' });
      return cached.value;
    }
    if (cached !== undefined) {
      responseCache.delete(key);
      responseCacheBytes -= cached.bytes;
    }
    const signal = requestSignals.getStore();
    let running = pending.get(key);
    if (running?.controller.signal.aborted) {
      if (pending.get(key) === running) pending.delete(key);
      running = undefined;
    }
    if (running !== undefined) {
      const joinedAt = performance.now();
      logger.info('public_api_cache', { ...cacheFields, outcome: 'join', sharedFetchId: running.id });
      const value = await subscribe(running, signal);
      logger.info('public_api_cache', { ...cacheFields, outcome: 'joined', sharedFetchId: running.id, waitMs: Math.round(performance.now() - joinedAt) });
      return value;
    }
    if (cacheTtl > 0) logger.info('public_api_cache', { ...cacheFields, outcome: 'miss' });
    const sharedFetchId = newRequestId();
    
    const started = performance.now();
    let status: number | null = null;
    let errorName: string | undefined;
    let causeCode: string | undefined;
    let stage: 'headers' | 'http' | 'body' | 'parse' = 'headers';
    let outcome: 'success' | 'not_found' | 'http_error' | 'header_error' | 'body_error' | 'parse_error' = 'header_error';
    let headersMs: number | undefined;
    let bodyMs: number | undefined;
    let parseMs: number | undefined;
    let decodedBodyBytes: number | undefined;
    let errorBodyDisposition: 'not_applicable' | 'no_body' | 'cancelled' | 'cancel_failed' = 'not_applicable';
    const discardErrorBody = async (response: Response): Promise<void> => {
      if (!response.body) { errorBodyDisposition = 'no_body'; return; }
      try {
        await response.body.cancel();
        errorBodyDisposition = 'cancelled';
      } catch {
        errorBodyDisposition = 'cancel_failed';
      }
    };
    const controller = new AbortController();
    const flight: Flight = { controller, promise: Promise.resolve(null), subscribers: 0, settled: false, id: sharedFetchId };
    const timer = setTimeout(() => controller.abort(), INTERNAL_TIMEOUT_MS);
    const request = (async (): Promise<InternalResponse> => {
      try {
        const response = await fetch(url, { headers: { authorization: `Bearer ${internalToken}`, 'x-signal-scan-deadline': String(Date.now() + INTERNAL_TIMEOUT_MS), ...(requestId ? { 'x-request-id': requestId } : {}) }, signal: controller.signal, redirect: 'error' });
        headersMs = Math.round(performance.now() - started);
        status = response.status;
        if (response.status === 404 && options.preserveNotFound) {
          stage = 'http';
          outcome = 'not_found';
          await discardErrorBody(response);
          return NOT_FOUND;
        }
        if (!response.ok) {
          stage = 'http';
          outcome = 'http_error';
          await discardErrorBody(response);
          return null;
        }
        stage = 'body';
        const bodyStarted = performance.now();
        const body = await response.text();
        bodyMs = Math.round(performance.now() - bodyStarted);
        decodedBodyBytes = Buffer.byteLength(body, 'utf8');
        stage = 'parse';
        const parseStarted = performance.now();
        const value: unknown = JSON.parse(body);
        parseMs = Math.round(performance.now() - parseStarted);
        outcome = 'success';
        if (cacheTtl > 0 && !controller.signal.aborted) {
          const receivedAt = Date.now();
          const snapshotHeader = response.headers.get('x-signal-scan-snapshot-at');
          const snapshotAt = snapshotHeader !== null && /^\d+$/.test(snapshotHeader) ? Number(snapshotHeader) : null;
          const expiresAt = snapshotAt !== null && Number.isSafeInteger(snapshotAt)
            ? Math.min(receivedAt + cacheTtl, snapshotAt + 60_000)
            : receivedAt + cacheTtl;
          if (expiresAt > receivedAt) {
            const serialized = JSON.stringify(value);
            const bytes = Buffer.byteLength(serialized, 'utf8');
            if (bytes <= RESPONSE_CACHE_MAX_BYTES) {
              while (responseCache.size >= RESPONSE_CACHE_MAX_ENTRIES || responseCacheBytes + bytes > RESPONSE_CACHE_MAX_BYTES) {
                const oldest = responseCache.keys().next().value;
                if (oldest === undefined) break;
                const entry = responseCache.get(oldest);
                responseCache.delete(oldest);
                if (entry !== undefined) responseCacheBytes -= entry.bytes;
              }
              responseCache.set(key, { expiresAt, value, bytes });
              responseCacheBytes += bytes;
              if (typeof value === 'object' && value !== null) cachedResponseBodies.set(value, serialized);
            }
          }
        }
        return value;
      } catch (error) {
        outcome = stage === 'headers' ? 'header_error' : stage === 'body' ? 'body_error' : 'parse_error';
        errorName = error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'UnknownError';
        const code = error instanceof Error && typeof error.cause === 'object' && error.cause !== null && 'code' in error.cause ? error.cause.code : undefined;
        causeCode = typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : undefined;
        return null;
      } finally {
        logger.info('public_api_upstream', {
          ...cacheFields, sharedFetchId, status, durationMs: Math.round(performance.now() - started), outcome,
          ...(headersMs !== undefined ? { headersMs } : {}),
          ...(bodyMs !== undefined ? { bodyMs } : {}),
          ...(parseMs !== undefined ? { parseMs } : {}),
          ...(decodedBodyBytes !== undefined ? { decodedBodyBytes } : {}),
          ...(errorBodyDisposition !== 'not_applicable' ? { errorBodyDisposition } : {}),
          ...(outcome.endsWith('_error') ? { errorStage: stage } : {}),
          ...(errorName ? { errorName } : {}),
          ...(causeCode ? { causeCode } : {}),
        });
        clearTimeout(timer);
        flight.settled = true;
        if (pending.get(key) === flight) pending.delete(key);
      }
    })();
    flight.promise = request;
    pending.set(key, flight);
    return await subscribe(flight, signal);
  }
  async function subscribe(flight: Flight, signal?: AbortSignal): Promise<InternalResponse> {
    flight.subscribers++;
    let onAbort: (() => void) | undefined;
    try {
      if (!signal) return await flight.promise;
      if (signal.aborted) return null;
      const abortPromise = new Promise<InternalResponse>((resolve) => {
        const abort = () => resolve(null);
        onAbort = abort;
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      return await Promise.race([flight.promise, abortPromise]);
    } finally {
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      flight.subscribers--;
      if (flight.subscribers === 0 && !flight.settled) flight.controller.abort();
    }
  }
  function fomoInternal(query: Record<string, string | number>, options: { preserveNotFound: true }): Promise<InternalResponse>;
  function fomoInternal(query: Record<string, string | number>): Promise<unknown | null>;
  function fomoInternal(query: Record<string, string | number>, options: { preserveNotFound?: boolean } = {}): Promise<InternalResponse> {
    return internal(query, { ...options, baseUrl: fomoInternalUrl, origin: 'fomo' });
  }
  return app;
}

if (process.env.PUBLIC_API_RUN === '1') {
  runPublicApiWorkers(() => {
    const server = createPublicApiServer();
    server.listen(config.publicApiPort, '0.0.0.0', () => console.log(`[public-api] listening on ${config.publicApiPort}`));
    installGracefulShutdown(server, { drainTimeoutMs: 10_000, onDrain: () => server.emit('drain') });
  });
}
function responseCacheTtl(resource: string | number | undefined): number {
  switch (resource) {
    case 'tokens':
    case 'token':
    case 'detail':
    case 'fomoTokens':
    case 'fomoToken':
      return 5_000;
    case 'wallets':
    case 'fomoUsers':
    case 'balance':
      return 15_000;
    case 'fomoTokenStats':
      return 15_000;
    case 'activity':
    case 'trades':
    case 'fomoTrades':
    case 'fomoPositions':
      return 1_000;
    case 'alerts':
    case 'latestAlertId':
      return 500;
    default:
      return 0;
  }
}
