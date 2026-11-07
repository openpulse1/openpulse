import { beforeAll, describe, expect, it, vi } from 'vitest';
import { FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';
import { CASES, type Case } from '../src/cases';
import { loadVerifiedPool, pathIn, readJson, writeJson, type Manifest } from '../src/io';
import { assemble, measure } from '../src/metrics';
import type { FrozenPool } from '../src/pools';
import { cohereDocuments, variantContext } from '../src/ranking';
import { rerankQuery } from '../src/request';
import { prospectiveCase, readCapture } from '../src/prospective/cases';
import { judgementsFor } from '../src/prospective/judgements';
import type { Judgement } from '../src/prospective/labels';
import { change, delivered, type Bounds } from '../src/prospective/protocol';
import { geographyBoundedContext, GEOGRAPHY_BOUNDED } from '../src/exploratory/geography-bounded';

// EXPLORATORY — NOT PROSPECTIVE ACCEPTANCE EVIDENCE.
// Synthetic rank orders stand in for a reranker; none is Cohere output and none
// predicts it. Proposed (unapproved) judgements are used only to describe what
// each order delivers. Run with `npm run -s exploratory`; not part of `validate`.
//
// Contracts compared on the SAME order, through the real assembly and budgets:
//   C   current: Cohere order within D1's evidence tier
//   GB  geography-bounded: primary/shared geography is local whatever its lexical
//       match; incidental and unscoped articles keep D1's tier

const POOLS = ['P-gauteng-20260912T2311Z', 'P-limpopo-20260912T2311Z', 'P-western_cape-20260912T2311Z', 'P-kwazulu_natal-20260912T2311Z',
  'P-eastern_cape-20260912T2311Z', 'P-free_state-20260912T2311Z', 'R2a-wc-snapshot-0730', 'R2c-wc-snapshot-1200', 'H1-broad-western-cape', 'J2-q1-with-distractors'] as const;
const ORDERS = ['aligned', 'wrong_province_first', 'incidental_first', 'unrelated_local_first', 'thin_text_first'] as const;
type OrderName = (typeof ORDERS)[number];
type Outcome = { passages: string[]; relevant: Bounds; noise: Bounds; wrong: Bounds; headline_only: number; passage_chars: number; tokens: number; tiers: string[] };
type PoolResult = { d1: { passages: string[]; tokens: number }; runs: Record<`${OrderName}/${'C' | 'GB'}`, Outcome>; request_identical: boolean; promoted: string[] };

const WRONG = new Set(['municipal_other_province', 'wrong_province_content']);
const results = new Map<string, PoolResult>();
const judgementsById = new Map<string, Map<string, Judgement>>();
const poolsById = new Map<string, FrozenPool>();

function load(id: string): { c: Case; pool: FrozenPool; j: Map<string, Judgement> } {
  const isNew = id.startsWith('P-');
  const c = isNew ? prospectiveCase(id.split('-')[1]!, readCapture()) : CASES.find((x) => x.id === id)!;
  const pool = isNew ? readJson<FrozenPool>(pathIn('prospective-v1/pools', `${id}.json`)) : loadVerifiedPool<FrozenPool>(id, readJson<Manifest>(pathIn('frozen/manifest.json')));
  return { c, pool, j: judgementsFor(id, pool.candidates.map((x) => x.id)).judgements };
}

const TIER_RANK: Record<string, number> = { local: 0, relevant: 1, out_of_area: 2 };

/** Synthetic orders: one aligned with the judgements, four adversarial, each putting one class of candidate first. */
function syntheticOrders(pool: FrozenPool, j: Map<string, Judgement>, base: number[]): Record<OrderName, number[]> {
  const J = (i: number) => j.get(pool.candidates[i]!.id)!;
  const localGeo = (i: number) => pool.candidates[i]!.geo_focus === 'primary' || pool.candidates[i]!.geo_focus === 'shared';
  const alignedRank = (i: number) => {
    const x = J(i);
    if (x.label === 'headline_only') return 9;
    if (x.relevance === 'relevant') return x.passage_window === 'yes' ? 0 : 1;
    if (x.relevance === 'partial') return 2;
    return x.relevance === 'uncertain' ? 3 : 4;
  };
  const first = (pred: (i: number) => boolean) => [...base.filter(pred), ...base.filter((i) => !pred(i))];
  return {
    aligned: [...base].sort((a, b) => alignedRank(a) - alignedRank(b) || base.indexOf(a) - base.indexOf(b)),
    wrong_province_first: first((i) => WRONG.has(J(i).label)),
    incidental_first: first((i) => pool.candidates[i]!.geo_focus === 'incidental'),
    unrelated_local_first: first((i) => localGeo(i) && J(i).relevance === 'not_relevant' && J(i).label !== 'headline_only'),
    thin_text_first: first((i) => J(i).label === 'headline_only' || J(i).relevance === 'uncertain' || (pool.candidates[i]!.row.content ?? '').length < 200),
  };
}

/** Every field a tier is computed from — geographic focus and the retrieval relevance flag — changed for every
 *  candidate, and the rerank request (query and documents) must come out byte-identical. */
function requestIgnoresTierInputs(c: Case, pool: FrozenPool): boolean {
  const flipped: FrozenPool = { ...pool, candidates: pool.candidates.map((x) => ({ ...x, geo_focus: x.geo_focus === 'primary' ? 'incidental' : 'primary', question_relevant: !x.question_relevant })) };
  const request = (p: FrozenPool) => JSON.stringify([rerankQuery(c.question), cohereDocuments(p).texts]);
  return request(pool) === request(flipped);
}

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const id of POOLS) {
    const { c, pool, j } = load(id);
    judgementsById.set(id, j);
    poolsById.set(id, pool);
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc));
    const d1Context = variantContext(pool, 'D1');
    const base = d1Context.top_articles.map((a, i) => ({ a, i }))
      .sort((p, q) => (TIER_RANK[p.a.evidence_tier ?? ''] ?? 3) - (TIER_RANK[q.a.evidence_tier ?? ''] ?? 3) || (q.a.relevance_score ?? 0) - (p.a.relevance_score ?? 0) || p.i - q.i)
      .map((p) => p.i);
    const d1m = measure(c, pool, d1Context, assemble(d1Context));
    const d1 = delivered(d1m, pool, j, true);
    const runs = {} as PoolResult['runs'];
    for (const [name, order] of Object.entries(syntheticOrders(pool, j, base)) as Array<[OrderName, number[]]>) {
      for (const [variant, context] of [['C', variantContext(pool, 'C', order)], ['GB', geographyBoundedContext(pool, order)]] as const) {
        const m = measure(c, pool, context, assemble(context));
        const d = delivered(m, pool, j, true);
        runs[`${name}/${variant}`] = {
          passages: d.passages, relevant: change(d1, d, 'relevant')!, noise: change(d1, d, 'noise')!, wrong: change(d1, d, 'wrong')!,
          headline_only: d.passages.filter((x) => j.get(x)!.label === 'headline_only').length,
          passage_chars: m.rendered.filter((r) => r.state === 'passage').reduce((s, r) => s + (r.passage_chars ?? 0), 0),
          tokens: m.prompt_estimated_tokens, tiers: context.top_articles.map((a) => a.evidence_tier ?? 'none'),
        };
      }
    }
    const gb = geographyBoundedContext(pool, base);
    results.set(id, {
      d1: { passages: d1.passages, tokens: d1m.prompt_estimated_tokens }, runs,
      // The rerank request is built from the pool alone, so one paid order serves both contracts.
      request_identical: requestIgnoresTierInputs(c, pool),
      promoted: pool.candidates.filter((_, i) => d1Context.top_articles[i]!.evidence_tier !== gb.top_articles[i]!.evidence_tier).map((x) => x.id),
    });
    vi.useRealTimers();
  }
  writeJson(pathIn('exploratory/geography-bounded-report.json'), {
    status: 'EXPLORATORY — synthetic rank orders, not model output; proposed judgements; not prospective acceptance evidence',
    variant: GEOGRAPHY_BOUNDED, generated_by: 'exploratory/geography-bounded.spec.ts',
    results: Object.fromEntries(results),
  });
});

const run = (id: string, key: `${OrderName}/${'C' | 'GB'}`) => results.get(id)!.runs[key];
const short = (ids: string[]) => ids.map((x) => x.slice(0, 8));

describe('exploratory: what the geography boundary still protects', () => {
  it('one paid order serves both contracts: the rerank request does not depend on tiers', () => {
    for (const id of POOLS) expect(results.get(id)!.request_identical, id).toBe(true);
  });

  it('only primary or shared geography is promoted, and only out of recency; incidental articles keep their tier', () => {
    for (const id of POOLS) {
      const pool = poolsById.get(id)!;
      for (const promoted of results.get(id)!.promoted) {
        const x = pool.candidates.find((c) => c.id === promoted)!;
        expect(['primary', 'shared'], `${id} ${promoted}`).toContain(x.geo_focus);
      }
      expect(run(id, 'incidental_first/GB').passages, id).toEqual(run(id, 'incidental_first/C').passages);
    }
  });

  it('the Mangaung case is unchanged in every order: topic does not buy geographic authority', () => {
    for (const order of ORDERS) {
      expect(run('P-free_state-20260912T2311Z', `${order}/GB`).passages).toEqual(run('P-free_state-20260912T2311Z', `${order}/C`).passages);
    }
  });
});

describe('exploratory: potential benefit', () => {
  it('with a relevance-aligned order, the geography-bounded contract delivers the Pikitup passage the current contract cannot', () => {
    const c = run('P-gauteng-20260912T2311Z', 'aligned/C');
    const gb = run('P-gauteng-20260912T2311Z', 'aligned/GB');
    expect(short(c.passages)).not.toContain('5f4743d6');
    expect(short(gb.passages)).toContain('5f4743d6');
    expect(gb.relevant.lo).toBe(1);
    expect(c.relevant).toEqual({ lo: 0, hi: 0 });
    // Not a clean gain under the prospective bounds: an uncertain teaser is delivered with it.
    expect(short(gb.passages)).toContain('5edf1993');
    expect(gb.noise.hi).toBeGreaterThan(0);
  });

  it('the benefit is narrow: in the other nine pools an aligned order delivers the same under both contracts', () => {
    const same = POOLS.filter((id) => id !== 'P-gauteng-20260912T2311Z').filter((id) => JSON.stringify(run(id, 'aligned/GB').passages) === JSON.stringify(run(id, 'aligned/C').passages));
    expect(same).toHaveLength(9);
  });
});

describe('exploratory: failure risks the lexical gate currently limits', () => {
  it('wrong-province material with a local place mention or dateline gains passages under a wrong-province-first order', () => {
    const worse = POOLS.filter((id) => run(id, 'wrong_province_first/GB').wrong.lo > run(id, 'wrong_province_first/C').wrong.hi);
    expect(worse).toEqual(['P-gauteng-20260912T2311Z', 'P-limpopo-20260912T2311Z', 'P-western_cape-20260912T2311Z', 'J2-q1-with-distractors']);
    for (const id of worse) {
      const pool = poolsById.get(id)!;
      const extra = run(id, 'wrong_province_first/GB').passages.filter((x) => !run(id, 'wrong_province_first/C').passages.includes(x) && WRONG.has(judgementsById.get(id)!.get(x)!.label));
      for (const x of extra) expect(['primary', 'shared'], `${id} ${x}`).toContain(pool.candidates.find((c) => c.id === x)!.geo_focus);
    }
  });

  it('unrelated local content can displace relevant evidence that the current contract protects', () => {
    const c = run('P-limpopo-20260912T2311Z', 'unrelated_local_first/C');
    const gb = run('P-limpopo-20260912T2311Z', 'unrelated_local_first/GB');
    expect(c.relevant).toEqual({ lo: 0, hi: 0 });
    expect(gb.relevant.hi).toBeLessThan(0);
    expect(gb.noise.lo).toBeGreaterThan(c.noise.hi);
  });

  it('headline-only and very short text can fill the passage slots cheaply', () => {
    const j2c = run('J2-q1-with-distractors', 'thin_text_first/C');
    const j2 = run('J2-q1-with-distractors', 'thin_text_first/GB');
    expect(j2c.relevant).toEqual({ lo: 0, hi: 0 });
    expect(j2.headline_only).toBe(2);
    expect(j2.relevant.hi).toBe(-2);
    const gp = run('P-gauteng-20260912T2311Z', 'thin_text_first/GB');
    expect(gp.passage_chars).toBeLessThan(600);
    expect(run('P-gauteng-20260912T2311Z', 'thin_text_first/C').passage_chars).toBeGreaterThanOrEqual(2_985);
  });

  it('the current contract is not safe either: a bad order inside the local tier already loses relevant evidence', () => {
    const lost = POOLS.filter((id) => run(id, 'unrelated_local_first/C').relevant.hi < 0);
    expect(lost).toHaveLength(8);
  });
});

describe('exploratory: existing budgets hold under both contracts', () => {
  it('every assembled request stays within the hard input ceiling and the 3,000-character excerpt budget', () => {
    for (const id of POOLS) {
      for (const outcome of Object.values(results.get(id)!.runs)) {
        expect(outcome.tokens).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
        expect(outcome.passage_chars).toBeLessThanOrEqual(3_000);
      }
    }
  });
});
