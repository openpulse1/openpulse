import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

const budgetMs = 250;
const ms = z.int().nonnegative();
const ids = z.array(z.string().uuid()).max(10);
const search = z.object({
  postgres_ms: ms, index_ms: ms, postgres_ids: ids, index_ids: ids, postgres_failed: z.boolean(),
  fallback: z.enum(['auth', 'timeout', 'http', 'transport', 'bad_response', 'empty']).nullable(),
});
const rank = z.object({
  latency_ms: ms, shadow: z.boolean(), probabilities: z.array(z.number().min(0).max(1)).max(50),
  fallback: z.enum(['auth', 'timeout', 'http', 'transport', 'malformed', 'token_cap', 'invalid_input']).nullable(),
});
const rows = z.array(z.object({ TimeGenerated: z.iso.datetime({ offset: true }), ResultDescription: z.string() }));
function bucket() {
  return { searches: [] as z.infer<typeof search>[], ranks: [] as z.infer<typeof rank>[] };
}
type Bucket = ReturnType<typeof bucket>;
function percentiles(values: number[]) {
  values.sort((a, b) => a - b);
  const at = (p: number) => values[Math.ceil(values.length * p) - 1] ?? null;
  return { n: values.length, p50: at(.5), p95: at(.95) };
}
function fallbacks(events: { fallback: string | null }[]) {
  const counts: Record<string, number> = {};
  let count = 0;
  for (const { fallback } of events) {
    if (!fallback) continue;
    counts[fallback] = (counts[fallback] ?? 0) + 1;
    count++;
  }
  return { count, rate: events.length ? count / events.length : null,
    reasons: Object.entries(counts).map(([reason, n]) => ({ reason, n, rate: n / events.length })) };
}
function summarize({ searches, ranks }: Bucket) {
  const comparable = searches.filter(s => !s.postgres_failed && !s.fallback && s.postgres_ids.length && s.index_ids.length);
  const mean = (score: (row: typeof searches[number]) => number) =>
    comparable.length ? comparable.reduce((sum, r) => sum + score(r), 0) / comparable.length : null;
  const fallback = fallbacks(searches);
  const added = percentiles(searches.map(s => s.fallback ? s.index_ms : Math.max(0, s.index_ms - s.postgres_ms)));
  const spreads = ranks.filter(r => !r.fallback && r.probabilities.length)
    .map(r => Math.max(...r.probabilities) - Math.min(...r.probabilities));
  return {
    requests: searches.length, fallback, postgresFailures: searches.filter(s => s.postgres_failed).length,
    latencyMs: { postgres: percentiles(searches.map(s => s.postgres_ms)),
      index: percentiles(searches.map(s => s.index_ms)), projectedAdded: added,
      rerank: percentiles(ranks.map(r => r.latency_ms)) },
    comparisons: comparable.length,
    top1Agreement: mean(s => Number(s.postgres_ids[0] === s.index_ids[0])),
    top5Overlap: mean(s => {
      const pg = new Set(s.postgres_ids.slice(0, 5));
      const index = new Set(s.index_ids.slice(0, 5));
      return [...pg].filter(id => index.has(id)).length / Math.max(pg.size, index.size);
    }),
    rerankRequests: ranks.length, rerankFallback: fallbacks(ranks), probabilitySpread: percentiles(spreads),
    gates: { fallbackUnderOnePercent: fallback.rate !== null && fallback.rate < .01 ? 'PASS' : 'FAIL',
      projectedAddedP95: added.p95 !== null && added.p95 <= budgetMs ? 'PASS' : 'FAIL' },
  };
}
export function report(input: unknown) {
  const days = new Map<string, Bucket>();
  const overall = bucket();
  for (const { TimeGenerated, ResultDescription } of rows.parse(input)) {
    const day = new Date(Date.parse(TimeGenerated) + 7200000).toISOString().slice(0, 10);
    const group = days.get(day) ?? bucket();
    const searchTag = '[knowledge/search] shadow';
    const rankTag = '[knowledge/rerank]';
    const tag = ResultDescription.includes(searchTag) ? searchTag : rankTag;
    const offset = ResultDescription.indexOf(tag);
    if (offset < 0) throw new Error('Unexpected log format');
    const payload = JSON.parse(ResultDescription.slice(offset + tag.length));
    if (tag === searchTag) {
      const event = search.parse(payload);
      group.searches.push(event);
      overall.searches.push(event);
    } else {
      const event = rank.parse(payload);
      if (!event.shadow) continue;
      group.ranks.push(event);
      overall.ranks.push(event);
    }
    days.set(day, group);
  }
  return { budgetMs, overall: summarize(overall),
    daily: Object.fromEntries([...days.keys()].sort().map(day => [day, summarize(days.get(day)!)])) };
}

function markdown(result: ReturnType<typeof report>) {
  const lines = ['# Shadow retrieval (SAST)', '', 'Search fallback <1%, projected added p95 ≤250 ms. Missing search data fails both gates.',
    '', '| Period | Requests | Fallback | Added p95 ms | Fallback gate | Latency gate |',
    '|---|---:|---:|---:|---|---|'];
  const pct = (n: number | null) => n === null ? '—' : (100 * n).toFixed(3) + '%';
  const periods = Object.entries({ Overall: result.overall, ...result.daily });
  for (const [day, s] of periods) {
    lines.push(`| ${day} | ${s.requests} | ${pct(s.fallback.rate)} | ${s.latencyMs.projectedAdded.p95 ?? '—'} | ${s.gates.fallbackUnderOnePercent} | ${s.gates.projectedAddedP95} |`);
  }
  for (const [day, s] of periods) {
    lines.push('', '## ' + day, '',
      `- ${s.comparisons} comparisons, top-1 agreement ${pct(s.top1Agreement)}, top-5 overlap ${pct(s.top5Overlap)}, Postgres failures ${s.postgresFailures}`,
      `- ${s.rerankRequests} shadow reranks, fallback ${pct(s.rerankFallback.rate)}`);
    for (const [path, stats] of Object.entries({ search: s.fallback, rerank: s.rerankFallback })) {
      for (const r of stats.reasons) lines.push(`- ${path} / ${r.reason} — ${r.n} (${pct(r.rate)})`);
    }
    for (const [path, p] of Object.entries({ ...s.latencyMs, probabilitySpread: s.probabilitySpread })) {
      lines.push(`- ${path} ${path === 'probabilitySpread' ? '' : '(ms) '}p50 / p95 — ${p.p50 ?? '—'} / ${p.p95 ?? '—'} (n=${p.n})`);
    }
  }
  return lines.join('\n') + '\n';
}

export function writeReport(file: string, dir: string) {
  const raw = readFileSync(file);
  const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
  const result = report(JSON.parse(raw.toString('utf8')));
  const files = { 'report.json': JSON.stringify({ inputSha256: hash(raw), ...result }, null, 2) + '\n',
    'report.md': markdown(result) };
  mkdirSync(dir, { mode: 0o700 });
  const save = (name: string, body: string) => writeFileSync(join(dir, name), body, { mode: 0o600, flag: 'wx' });
  const sums = Object.entries(files).map(([name, body]) => {
    save(name, body);
    return hash(body) + '  ' + name + '\n';
  });
  save('SHA256SUMS', sums.join(''));
  return files['report.md'];
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 4) throw new Error();
    process.stdout.write(writeReport(process.argv[2], process.argv[3]));
  } catch {
    console.error('Report refused. Check the JSON export and use a new output directory.');
    process.exitCode = 1;
  }
}
