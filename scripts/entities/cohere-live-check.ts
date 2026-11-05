// Phase 3.7 milestone 1, Task 7: live check of rerankPassages against Cohere Rerank 3.5 on Bedrock.
// Calls the module directly with real questions and passages, capped at 50 calls. It does not run
// the full chat path. Output holds IDs, hashes and metrics, never question or passage text.
//   npx tsx scripts/entities/cohere-live-check.ts <input.json> <out-dir>
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rerankPassages } from '../../lib/ai/rerank-bedrock';

const MAX_CALLS = 50;
const SHADOW_DEADLINE_MS = 1500;
const [input, outDir] = process.argv.slice(2);
if (!input || !outDir) throw new Error('USAGE: input.json out-dir');
const queries = (JSON.parse(readFileSync(input, 'utf8')) as { query: string; passages: { id: string; text: string }[] }[])
  .filter(item => item.passages.length > 0)
  .slice(Number(process.env.COHERE_SKIP ?? 0), Number(process.env.COHERE_SKIP ?? 0) + Number(process.env.COHERE_LIMIT ?? MAX_CALLS));
const PACE_MS = Number(process.env.COHERE_PACE_MS ?? 0);
if (queries.length > MAX_CALLS) throw new Error('CALL_CAP_EXCEEDED');
const percentile = (values: number[], p: number) => { const s = [...values].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };

async function main() {
  const rows = [];
  for (const item of queries) {
    const passages = item.passages.slice(0, 100);
    const result = await rerankPassages(item.query, passages, { topN: Math.min(10, passages.length), deadlineMs: 5000 });
    const before = passages.slice(0, 5).map(passage => passage.id);
    rows.push({ queryHash: createHash('sha256').update(item.query).digest('hex'), passages: passages.length, ok: result !== null,
      latencyMs: result?.latencyMs ?? null, top: result?.order ?? null,
      topScore: result ? result.scores[result.order[0]] : null,
      top5OverlapWithKeywordOrder: result ? result.order.slice(0, 5).filter(id => before.includes(id)).length : null });
    if (PACE_MS) await new Promise(resolve => setTimeout(resolve, PACE_MS));
  }
  const ok = rows.filter(row => row.ok);
  const latencies = ok.map(row => row.latencyMs as number);
  const summary = { calls: rows.length, succeeded: ok.length, failed: rows.length - ok.length,
    latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95), max: latencies.length ? Math.max(...latencies) : null },
    withinShadowDeadline: latencies.filter(ms => ms <= SHADOW_DEADLINE_MS).length, shadowDeadlineMs: SHADOW_DEADLINE_MS,
    meanTop5Overlap: ok.length ? ok.reduce((n, row) => n + (row.top5OverlapWithKeywordOrder as number), 0) / ok.length : null };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'results.json'), JSON.stringify(rows, null, 1));
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 1));
  console.log(JSON.stringify(summary, null, 1));
}
void main();
