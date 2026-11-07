import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import repairs from '../docs/rss/feed-url-repairs.json';
import { fetchFeed } from '../lib/ingestion/rss';
import { classifyFetchError } from '../lib/ingestion/feed-health';
import type { RssFeed } from '../types';

type Repair = (typeof repairs)[number];
const LOOKBACK_MS = 48 * 60 * 60 * 1000;
const USAGE = 'Usage: node --import tsx scripts/probe-rss-repairs.ts --probe';

function diagnosticFeed(repair: Repair, timestamp: string): RssFeed {
  // In-memory parser context only. This module has no database client or writer.
  return {
    id: '00000000-0000-0000-0000-000000000000',
    name: repair.source, url: repair.replacement_url, source_tier: 2,
    active: false, lifecycle_state: 'candidate',
    lifecycle_reason: 'Read-only public endpoint probe',
    lifecycle_actor: 'operator:probe', lifecycle_changed_at: timestamp,
    probation_success_count: 0, last_fetched_at: null,
    fetch_interval_minutes: 30, error_count: 0, last_error: null,
    circuit_breaker_tripped_at: null, reset_cycle_count: 0,
    metadata: {}, credibility_tier: 2, political_lean: 0, source_weight: 1,
    created_at: timestamp, updated_at: timestamp,
  };
}

export async function probeRepair(
  repair: Repair,
  fetch: typeof fetchFeed = fetchFeed,
  now: () => number = Date.now,
) {
  const checkedAt = now();
  const base = { key: repair.key, checked_at: new Date(checkedAt).toISOString() };
  try {
    const items = await fetch(diagnosticFeed(repair, base.checked_at));
    const dates = items.map((item) => Date.parse(item.published_at ?? ''))
      .filter(Number.isFinite);
    const newest = dates.length ? new Date(Math.max(...dates)).toISOString() : null;
    return {
      ...base, ok: true, items: items.length, dated_items: dates.length,
      // Publication freshness is not a claim about database novelty or relevance.
      recent_items: dates.filter((date) => date >= checkedAt - LOOKBACK_MS && date <= checkedAt).length,
      future_dated_items: dates.filter((date) => date > checkedAt).length,
      newest,
    };
  } catch (error) {
    return { ...base, ok: false, error_class: classifyFetchError(error) };
  }
}

export async function main(
  args: string[],
  probe: typeof probeRepair = probeRepair,
  write: (line: string) => void = console.log,
): Promise<number> {
  if (args.length !== 1 || args[0] !== '--probe') {
    write(USAGE);
    return args.length === 0 || (args.length === 1 && args[0] === '--help') ? 0 : 2;
  }
  let failed = false;
  // Two bounded, sequential requests avoid unnecessary publisher load.
  for (const repair of repairs) {
    const result = await probe(repair);
    write(JSON.stringify(result));
    failed ||= !result.ok;
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch(() => {
    console.error('RSS_PROBE_FAILED');
    process.exitCode = 1;
  });
}
