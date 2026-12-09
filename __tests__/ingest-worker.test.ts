import { describe, expect, it } from 'vitest';
import { inProcessFetch, IN_PROCESS_ORIGIN, parseJob, routesFor, runIngestJob, type Handlers, type RouteHandler } from '@/workers/ingest/core';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const handlersWith = (handler: RouteHandler): Handlers => ({ rss: async () => handler, scrapers: async () => handler, youtube: async () => handler });
const quiet = () => {};

describe('ingest worker', () => {
  it('maps each job to the routes its timers call today', () => {
    expect(routesFor('rss')).toEqual(['/api/ingest/rss']);
    expect(routesFor('scrapers')).toEqual(['/api/ingest/scrapers']);
    expect(routesFor('youtube')).toEqual([0, 1, 2, 3].map(s => `/api/ingest/youtube?shards=4&shard=${s}`));
    expect(parseJob('rss')).toBe('rss');
    expect(parseJob('narrative')).toBeNull();
    expect(parseJob(undefined)).toBeNull();
  });

  it('hands the request to the handler in process with the cron secret', async () => {
    const seen: Request[] = [];
    const result = await runIngestJob({ job: 'rss', cronSecret: 's3cret', log: quiet,
      handlers: handlersWith(async request => { seen.push(request); return json({ health: 'healthy' }); }) });
    expect(result.exitCode).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe(`${IN_PROCESS_ORIGIN}/api/ingest/rss`);
    const auth = [seen[0].headers.get('authorization'), seen[0].headers.get('x-cron-secret')].join(' ');
    expect(auth).toContain('s3cret');
  });

  it('logs scheduler_run lines without the secret', async () => {
    const result = await runIngestJob({ job: 'scrapers', cronSecret: 's3cret', log: quiet,
      handlers: handlersWith(async () => json({ health: 'warning', failedSources: [{ source: 'x', code: 'SCRAPER_SOURCE_FAILED' }] })) });
    expect(result.exitCode).toBe(0);
    const line = JSON.parse(result.lines[0]);
    expect(line).toMatchObject({ event: 'scheduler_run', runtime: 'container', job: 'scrapers', outcome: 'warning' });
    expect(result.lines.join('\n')).not.toContain('s3cret');
  });

  it('fails the execution when the route reports degraded or no health', async () => {
    const degraded = await runIngestJob({ job: 'rss', cronSecret: 's', log: quiet, handlers: handlersWith(async () => json({ health: 'degraded' })) });
    expect(degraded.exitCode).toBe(1);
    const missing = await runIngestJob({ job: 'rss', cronSecret: 's', log: quiet, handlers: handlersWith(async () => json({ ok: true })) });
    expect(missing.exitCode).toBe(1);
  });

  it('treats a duplicate window as covered', async () => {
    const result = await runIngestJob({ job: 'rss', cronSecret: 's', log: quiet,
      handlers: handlersWith(async () => json({ skipped: true, reason: 'already_succeeded' })) });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.lines[0]).outcome).toBe('skipped_completed');
  });

  it('keeps running the other YouTube shards when one throws', async () => {
    let calls = 0;
    const result = await runIngestJob({ job: 'youtube', cronSecret: 's', log: quiet,
      handlers: handlersWith(async request => {
        calls++;
        if (request.url.endsWith('shard=1')) throw new Error('boom');
        return json({ health: 'healthy' });
      }) });
    expect(result.lines).toHaveLength(4);
    expect(calls).toBeGreaterThanOrEqual(4);
    expect(result.exitCode).toBe(1);
    expect(result.lines.filter(l => JSON.parse(l).outcome === 'success')).toHaveLength(3);
  });

  it('refuses to run without a cron secret and when the handler cannot load', async () => {
    const noSecret = await runIngestJob({ job: 'rss', cronSecret: '', log: quiet, handlers: handlersWith(async () => json({ health: 'healthy' })) });
    expect(noSecret.exitCode).toBe(1);
    expect(JSON.parse(noSecret.lines[0]).outcome).toBe('config_missing');
    const broken: Handlers = { ...handlersWith(async () => json({})), rss: async () => { throw new Error('import'); } };
    const noLoad = await runIngestJob({ job: 'rss', cronSecret: 's', log: quiet, handlers: broken });
    expect(noLoad.exitCode).toBe(1);
    expect(JSON.parse(noLoad.lines[0]).outcome).toBe('load_failed');
  });

  it('never sends a request off the in-process origin', async () => {
    const fetchImpl = inProcessFetch(async () => json({}));
    await expect(fetchImpl('https://example.com/api/ingest/rss')).rejects.toThrow('IN_PROCESS_ORIGIN_MISMATCH');
  });
});
