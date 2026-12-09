import { NextRequest } from 'next/server';
import { parseJob, runIngestJob, type Handlers, type RouteHandler } from './core';

type NextHandler = (request: NextRequest) => Promise<Response>;
// Route handlers read request.nextUrl, so each plain Request is wrapped as a NextRequest.
const adapt = (handler: NextHandler): RouteHandler => request => handler(new NextRequest(request));

// Each handler is loaded only when its job runs, so a scraper job never loads the RSS stack.
const handlers: Handlers = {
  rss: async () => adapt((await import('../../app/api/ingest/rss/route')).GET),
  scrapers: async () => adapt((await import('../../app/api/ingest/scrapers/route')).GET),
  youtube: async () => adapt((await import('../../app/api/ingest/youtube/route')).GET),
};

async function main() {
  const job = parseJob(process.argv[2] ?? process.env.INGEST_JOB);
  if (!job) {
    console.error(JSON.stringify({ event: 'scheduler_run', runtime: 'container', outcome: 'config_missing', missing: ['INGEST_JOB'] }));
    process.exit(2);
  }
  const { exitCode } = await runIngestJob({ job, cronSecret: process.env.CRON_SECRET ?? '', handlers });
  process.exit(exitCode);
}

void main();
