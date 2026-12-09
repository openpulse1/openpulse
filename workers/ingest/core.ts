import { randomUUID } from 'node:crypto';
import { BENIGN_OUTCOMES, invokeRoute, type InvokeTelemetry } from '../../azure/scheduler/src/lib/invoke-route';

/**
 * Ingestion worker for Azure Container Apps jobs.
 *
 * The job runs the ingestion route handlers IN THIS PROCESS, so the work (feed
 * fetching, parsing, keyword matching, persistence) uses this container's CPU and
 * memory instead of the App Service backend. It reuses the scheduler's
 * invokeRoute through an in-process fetch, so authorization, the execution
 * ledger, health classification and the scheduler_run telemetry stay identical
 * to the timers it replaces. No ingestion logic is duplicated here.
 */

export type IngestJob = 'rss' | 'scrapers' | 'youtube';
export type RouteHandler = (request: Request) => Promise<Response>;
export type Handlers = Record<IngestJob, () => Promise<RouteHandler>>;

/** Origin used only to build Request objects; nothing is sent over the network. */
export const IN_PROCESS_ORIGIN = 'https://ingest-worker.internal';
const YOUTUBE_SHARDS = 4;

export function routesFor(job: IngestJob): string[] {
  if (job === 'rss') return ['/api/ingest/rss'];
  if (job === 'scrapers') return ['/api/ingest/scrapers'];
  return Array.from({ length: YOUTUBE_SHARDS }, (_, shard) => `/api/ingest/youtube?shards=${YOUTUBE_SHARDS}&shard=${shard}`);
}

export function parseJob(value: string | undefined): IngestJob | null {
  return value === 'rss' || value === 'scrapers' || value === 'youtube' ? value : null;
}

/** A fetch that hands the request to the route handler instead of the network. */
export function inProcessFetch(handler: RouteHandler): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== IN_PROCESS_ORIGIN) throw new Error('IN_PROCESS_ORIGIN_MISMATCH');
    return handler(request);
  }) as typeof fetch;
}

export interface WorkerResult { exitCode: 0 | 1; lines: string[] }

export async function runIngestJob(options: {
  job: IngestJob;
  cronSecret: string;
  handlers: Handlers;
  log?: (line: string) => void;
  invocationId?: string;
}): Promise<WorkerResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  const invocationId = options.invocationId ?? randomUUID();
  const lines: string[] = [];
  const emit = (value: Record<string, unknown>) => { const line = JSON.stringify(value); lines.push(line); log(line); };
  if (!options.cronSecret) {
    emit({ event: 'scheduler_run', runtime: 'container', job: options.job, invocationId, outcome: 'config_missing', missing: ['CRON_SECRET'] });
    return { exitCode: 1, lines };
  }
  let handler: RouteHandler;
  try {
    handler = await options.handlers[options.job]();
  } catch {
    emit({ event: 'scheduler_run', runtime: 'container', job: options.job, invocationId, outcome: 'load_failed' });
    return { exitCode: 1, lines };
  }
  let failed = false;
  for (const route of routesFor(options.job)) {
    let telemetry: InvokeTelemetry | null = null;
    try {
      telemetry = await invokeRoute({
        baseUrl: IN_PROCESS_ORIGIN, cronSecret: options.cronSecret, route,
        invocationId, requireHealth: true, fetchImpl: inProcessFetch(handler),
        // In process there is no network to be transient: a thrown handler is a defect, not a blip.
        // The next scheduled execution is the retry, as the route's execution ledger expects.
        maxAttempts: 1,
      });
    } catch {
      failed = true;
      emit({ event: 'scheduler_run', runtime: 'container', job: options.job, invocationId, route, outcome: 'worker_failed' });
      continue;
    }
    if (!(BENIGN_OUTCOMES as readonly string[]).includes(telemetry.outcome)) failed = true;
    emit({ event: 'scheduler_run', runtime: 'container', job: options.job, ...telemetry });
  }
  return { exitCode: failed ? 1 : 0, lines };
}
