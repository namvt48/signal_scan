import { createHash } from 'node:crypto';
import { rpcEndpointCredential } from '../shared/rpc-key.js';

const HELIUS_ADMIN_URL = 'https://admin-api.helius.xyz/v0/admin/projects';
const PROJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POLL_INTERVAL_MS = 60_000;

type Fetcher = typeof fetch;

export interface HeliusProjectUsage {
  projectId: string | null;
  endpointIndexes: number[];
  creditsUsed: number | null;
  remaining: number | null;
  limit: number | null;
  cycleStart: string | null;
  cycleEnd: string | null;
  fetchedAtMs: number | null;
  attemptedAtMs: number;
  error: string | null;
}

class HeliusUsageError extends Error {
  constructor(tag: string) {
    super(tag);
    this.name = tag;
  }
}

interface ProjectGroup {
  projectId: string;
  endpointIndexes: number[];
  apiKey: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function cycleDate(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function copyUsage(rows: readonly HeliusProjectUsage[]): HeliusProjectUsage[] {
  return rows.map((row) => ({ ...row, endpointIndexes: [...row.endpointIndexes] }));
}

function unavailable(
  endpointIndexes: number[],
  attemptedAtMs: number,
  error: string,
): HeliusProjectUsage[] {
  return [{
    projectId: null,
    endpointIndexes,
    creditsUsed: null,
    remaining: null,
    limit: null,
    cycleStart: null,
    cycleEnd: null,
    fetchedAtMs: null,
    attemptedAtMs,
    error,
  }];
}

type ProjectPlan = { groups: ProjectGroup[] } | { error: string; endpointIndexes: number[] };

function projectPlan(endpoints: readonly string[], projectIds: readonly string[]): ProjectPlan {
  const helius: { index: number; apiKey: string | null }[] = [];
  for (const [index, endpoint] of endpoints.entries()) {
    const parts = rpcEndpointCredential(endpoint);
    if (parts?.vendor === 'Helius') helius.push({ index, apiKey: parts.credential });
  }
  if (helius.length === 0) return { groups: [] };
  // Preserve full-list positional IDs; in mixed pools IDs may also list only the Helius slots.
  const fullList = projectIds.length === endpoints.length;
  if (!fullList && projectIds.length !== helius.length) {
    const error = projectIds.length ? 'project_id_count_mismatch' : 'project_ids_not_configured';
    return { error, endpointIndexes: helius.map(({ index }) => index) };
  }
  const groups = new Map<string, ProjectGroup>();
  helius.forEach(({ index, apiKey }, i) => {
    const projectId = projectIds[fullList ? index : i]!;
    const group = groups.get(projectId) ?? { projectId, endpointIndexes: [], apiKey: null };
    group.endpointIndexes.push(index);
    group.apiKey ??= apiKey;
    groups.set(projectId, group);
  });
  return { groups: [...groups.values()] };
}

export class HeliusUsagePoller {
  private readonly fetcher: Fetcher;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private signature: string | null = null;
  private groups: ProjectGroup[] = [];
  private nextPollAt = 0;
  private pending: Promise<void> | null = null;
  private usage: HeliusProjectUsage[] = [];

  constructor(fetcher: Fetcher = fetch, now: () => number = Date.now, pollIntervalMs = POLL_INTERVAL_MS) {
    this.fetcher = fetcher;
    this.now = now;
    this.pollIntervalMs = pollIntervalMs;
  }

  snapshot(endpoints: readonly string[], projectIds: readonly string[]): HeliusProjectUsage[] {
    const now = this.now();
    const signature = this.configure(endpoints, projectIds, now);
    if (this.groups.length && now >= this.nextPollAt && this.pending === null) {
      this.nextPollAt = now + this.pollIntervalMs;
      this.pending = this.refresh(this.groups, signature).finally(() => {
        this.pending = null;
      });
    }
    return copyUsage(this.usage);
  }

  async refreshNow(endpoints: readonly string[], projectIds: readonly string[]): Promise<HeliusProjectUsage[]> {
    const now = this.now();
    const signature = this.configure(endpoints, projectIds, now);
    if (this.groups.length) await this.refresh(this.groups, signature);
    this.nextPollAt = now + this.pollIntervalMs;
    return copyUsage(this.usage);
  }

  private configure(endpoints: readonly string[], projectIds: readonly string[], now: number): string {
    const signature = createHash('sha256').update([...endpoints, '\0', ...projectIds].join('\0')).digest('hex');
    if (signature === this.signature) return signature;
    this.signature = signature;
    this.nextPollAt = 0;
    const plan = projectPlan(endpoints, projectIds);
    if ('error' in plan) {
      this.groups = [];
      this.usage = unavailable(plan.endpointIndexes, now, plan.error);
      return signature;
    }
    this.groups = plan.groups;
    this.usage = plan.groups.map((group) => ({
      projectId: group.projectId,
      endpointIndexes: [...group.endpointIndexes],
      creditsUsed: null,
      remaining: null,
      limit: null,
      cycleStart: null,
      cycleEnd: null,
      fetchedAtMs: null,
      attemptedAtMs: now,
      error: 'poll_pending',
    }));
    return signature;
  }

  private async refresh(groups: readonly ProjectGroup[], signature: string): Promise<void> {
    const previous = new Map(this.usage.filter((row) => row.projectId !== null).map((row) => [row.projectId!, row]));
    const fetched = await this.fetchProjects(groups, this.now(), previous);
    if (this.signature === signature) this.usage = fetched;
  }

  private async fetchProjects(
    groups: readonly ProjectGroup[],
    attemptedAtMs: number,
    previous: ReadonlyMap<string, HeliusProjectUsage>,
  ): Promise<HeliusProjectUsage[]> {
    return Promise.all(groups.map(async (group) => {
      const old = previous.get(group.projectId);
      try {
        return await this.fetchProject(group, attemptedAtMs);
      } catch (error) {
        return {
          ...(old ?? {
            projectId: group.projectId,
            endpointIndexes: group.endpointIndexes,
            creditsUsed: null,
            remaining: null,
            limit: null,
            cycleStart: null,
            cycleEnd: null,
            fetchedAtMs: null,
            attemptedAtMs,
          }),
          endpointIndexes: [...group.endpointIndexes],
          attemptedAtMs,
          error: error instanceof HeliusUsageError ? error.name : error instanceof Error ? error.name : 'Error',
        };
      }
    }));
  }

  private async fetchProject(group: ProjectGroup, attemptedAtMs: number): Promise<HeliusProjectUsage> {
    if (!PROJECT_ID_PATTERN.test(group.projectId)) throw new HeliusUsageError('invalid_project_id');
    if (group.apiKey === null || group.apiKey === '') throw new HeliusUsageError('rpc_api_key_missing');
    const url = `${HELIUS_ADMIN_URL}/${encodeURIComponent(group.projectId)}/usage`;
    const response = await this.fetcher(url, {
      headers: { 'X-Api-Key': group.apiKey, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new HeliusUsageError(`helius_http_${response.status}`);
    const raw: unknown = await response.json();
    const subscription = isRecord(raw) && isRecord(raw.subscriptionDetails) ? raw.subscriptionDetails : null;
    const cycle = isRecord(raw) && isRecord(raw.creditCycle) ? raw.creditCycle : null;
    const creditsRemaining = isRecord(raw) ? raw.creditsRemaining : undefined;
    const creditsUsed = isRecord(raw) ? raw.creditsUsed : undefined;
    const prepaidRemaining = isRecord(raw) ? raw.prepaidCreditsRemaining : undefined;
    const prepaidUsed = isRecord(raw) ? raw.prepaidCreditsUsed : undefined;
    const creditsLimit = subscription?.creditsLimit;
    if (!finiteNonNegative(creditsRemaining) || !finiteNonNegative(creditsUsed) ||
        !finiteNonNegative(prepaidRemaining) || !finiteNonNegative(prepaidUsed) ||
        (creditsLimit !== null && creditsLimit !== undefined && !finiteNonNegative(creditsLimit))) {
      throw new HeliusUsageError('invalid_usage_response');
    }
    return {
      projectId: group.projectId,
      endpointIndexes: [...group.endpointIndexes],
      creditsUsed,
      remaining: creditsRemaining + prepaidRemaining,
      limit: finiteNonNegative(creditsLimit) ? creditsLimit + prepaidRemaining + prepaidUsed : null,
      cycleStart: cycle === null ? null : cycleDate(cycle.start),
      cycleEnd: cycle === null ? null : cycleDate(cycle.end),
      fetchedAtMs: attemptedAtMs,
      attemptedAtMs,
      error: null,
    };
  }
}
