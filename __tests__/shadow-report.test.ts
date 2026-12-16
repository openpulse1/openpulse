import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { report } from '../scripts/retrieval/shadow-report';

const a = randomUUID(), b = randomUUID();
const event = (overrides = {}) => ({
  TimeGenerated: '2026-12-16T22:00:00Z',
  ResultDescription: '[knowledge/search] shadow ' + JSON.stringify({
    postgres_ms: 20, index_ms: 270, postgres_ids: [a, b], index_ids: [a],
    postgres_failed: false, fallback: null, ...overrides,
  }),
});
const rank = (fallback: string | null, shadow = true) => ({
  TimeGenerated: '2026-12-16T21:59:59Z',
  ResultDescription: '[knowledge/rerank] ' + JSON.stringify({
    latency_ms: 500, probabilities: [.125, .875], shadow, fallback,
  }),
});

it('groups in SAST, separates paths and emits only aggregates', () => {
  const r = report([event({ question: 'private' }), rank(null), rank('auth'), rank(null, false)]);
  expect(r.daily['2026-12-16']).toMatchObject({ requests: 0, rerankRequests: 2,
    probabilitySpread: { n: 1, p95: .75 }, rerankFallback: { rate: .5 } });
  expect(r.daily['2026-12-17']).toMatchObject({ requests: 1, comparisons: 1, top1Agreement: 1,
    top5Overlap: .5, latencyMs: { projectedAdded: { p95: 250 } },
    gates: { fallbackUnderOnePercent: 'PASS', projectedAddedP95: 'PASS' } });
  expect(JSON.stringify(r)).not.toContain(a);
  expect(JSON.stringify(r)).not.toContain('private');
});

it('fails at exactly one percent and charges the full failed attempt', () => {
  const failed = event({ fallback: 'timeout', index_ms: 251, index_ids: [] });
  const rows = [failed, ...Array(99).fill(event())];
  expect(report(rows).overall).toMatchObject({ comparisons: 99, fallback: { rate: .01,
    reasons: [{ reason: 'timeout', n: 1, rate: .01 }] }, gates: { fallbackUnderOnePercent: 'FAIL' } });
  expect(report([...rows, event()]).overall.gates.fallbackUnderOnePercent).toBe('PASS');
  expect(report([failed]).overall.gates.projectedAddedP95).toBe('FAIL');
});

it('refuses fragmented lines and unknown reasons, and never passes empty data', () => {
  expect(() => report([{ ...event(), ResultDescription: '[knowledge/search] shadow {' }])).toThrow();
  expect(() => report([event({ fallback: 'private' })])).toThrow();
  expect(Object.values(report([]).overall.gates)).toEqual(['FAIL', 'FAIL']);
});
