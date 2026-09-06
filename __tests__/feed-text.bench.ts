import { bench, describe } from 'vitest';
import { cleanFeedText } from '@/lib/ingestion/feed-text';

// ---------------------------------------------------------------------------
// Indicative wall-clock benchmarks for the decoding validation.
//
// OUTSIDE normal test discovery: Vitest's default `include` collects
// *.test.ts / *.spec.ts only, and benchmarks are collected by `vitest bench`
// via `benchmark.include` (*.bench.ts). So `npx vitest run` never runs this
// file, and a slow or loaded machine can never fail the correctness suite.
//
// Invoke explicitly:
//
//   npx vitest bench __tests__/feed-text.bench.ts --no-file-parallelism
//
// These numbers describe one machine under one load. They are consistent with
// the single-traversal, constant-work-per-element structure of the check; they
// do NOT establish an asymptotic bound, and nothing here asserts one.
// Correctness at these same sizes is asserted in feed-text-performance.test.ts.
// ---------------------------------------------------------------------------

const ITEM = 'Council approved the item.';
const siblings = (count: number) => `&lt;p&gt;${ITEM}&lt;/p&gt;`.repeat(count);
const nested = (depth: number) =>
  '&lt;div&gt;'.repeat(depth) + 'Deep text.' + '&lt;/div&gt;'.repeat(depth);

describe('repeated sibling elements', () => {
  for (const count of [250, 500, 1000, 2000]) {
    const input = siblings(count);
    bench(`siblings n=${count}`, () => { cleanFeedText(input); });
  }
});

describe('deep nesting', () => {
  for (const depth of [50, 100, 200, 400]) {
    const input = nested(depth);
    bench(`nesting depth=${depth}`, () => { cleanFeedText(input); });
  }
});

describe('bounded pathological input', () => {
  const input = siblings(20_000);
  bench(`input ${input.length} chars (over the parser bound)`, () => { cleanFeedText(input); });
});
