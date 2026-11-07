import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as D1 from '@/lib/ai/agent-context';
import { FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';
import { CASES, type Case } from '../../src/cases';
import { fileSha, loadVerifiedPool, pathIn, readJson, writeJson, type Manifest } from '../../src/io';
import { assemble, measure, type Measurement } from '../../src/metrics';
import type { FrozenPool } from '../../src/pools';
import { cohereDocuments, variantContext } from '../../src/ranking';
import { prospectiveCase, readCapture } from '../../src/prospective/cases';
import { judgementsFor } from '../../src/prospective/judgements';
import type { Judgement } from '../../src/prospective/labels';
import { experimentalContext, GEOGRAPHICALLY_ELIGIBLE, type CeilingPolicy } from '../../src/experiments/geo-eligible-v1';

// EXPERIMENT geo-eligible-ranking-v1 — OFFLINE PROTOTYPE. Synthetic rank orders,
// real assembly and budgets. Feasibility only: nothing here is model output, and
// nothing here is evidence that Cohere would rank any article this way. Pikitup
// and Mangaung are observed diagnostic cases; their recovery is not blind evidence.
// Article ids appear only in these assertions, never in the experimental logic.

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

type Selection = { articles: Array<{ id: string; excerpt_state: string; excerpt_chars: number }> };
type Loaded = { c: Case; pool: FrozenPool; j: Map<string, Judgement> };
type Assembled = { m: Measurement; selection: Selection; prompt: string };

const POOLS = ['P-gauteng-20260912T2311Z', 'P-western_cape-20260912T2311Z', 'P-kwazulu_natal-20260912T2311Z', 'P-eastern_cape-20260912T2311Z', 'P-free_state-20260912T2311Z',
  'P-limpopo-20260912T2311Z', 'P-mpumalanga-20260912T2311Z', 'P-northern_cape-20260912T2311Z', 'R2a-wc-snapshot-0730', 'R2c-wc-snapshot-1200', 'H1-broad-western-cape', 'J2-q1-with-distractors', 'N1-no-province'];
const CEILINGS: CeilingPolicy[] = ['unchanged', 'eligibility'];
const TIER_RANK: Record<string, number> = { local: 0, relevant: 1, out_of_area: 2 };
const cache = new Map<string, Loaded>();

function load(id: string): Loaded {
  if (!cache.has(id)) {
    const isNew = id.startsWith('P-');
    const c = isNew ? prospectiveCase(id.split('-')[1]!, readCapture()) : CASES.find((x) => x.id === id)!;
    const pool = isNew ? readJson<FrozenPool>(pathIn('prospective-v1/pools', `${id}.json`)) : loadVerifiedPool<FrozenPool>(id, readJson<Manifest>(pathIn('frozen/manifest.json')));
    const j = isNew && (id.includes('mpumalanga') || id.includes('northern_cape') || id.includes('free_state') || id.includes('limpopo'))
      ? new Map([...readJson<{ labels: Judgement[] }>(pathIn('prospective-v1/labels', `${id}.json`)).labels].map((r) => [r.id, r]))
      : judgementsFor(id, pool.candidates.map((x) => x.id)).judgements;
    cache.set(id, { c, pool, j });
  }
  return cache.get(id)!;
}

const at = <T>(c: Case, fn: () => T): T => { vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc)); try { return fn(); } finally { vi.useRealTimers(); } };

function assembleWith(c: Case, pool: FrozenPool, context: ReturnType<typeof variantContext>): Assembled {
  const records: Selection[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((label: unknown, payload: unknown) => { if (label === '[agent-prompt] excerpt selection') records.push(payload as Selection); });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const prompt = at(c, () => assemble(context));
    return { m: measure(c, pool, context, prompt), selection: records.at(-1)!, prompt };
  } finally { log.mockRestore(); warn.mockRestore(); }
}

const d1Order = ({ c, pool }: Loaded): number[] => {
  const context = at(c, () => variantContext(pool, 'D1'));
  return context.top_articles.map((a, i) => ({ a, i }))
    .sort((p, q) => (TIER_RANK[p.a.evidence_tier ?? ''] ?? 3) - (TIER_RANK[q.a.evidence_tier ?? ''] ?? 3) || (q.a.relevance_score ?? 0) - (p.a.relevance_score ?? 0) || p.i - q.i)
    .map((p) => p.i);
};
const indexOf = ({ pool }: Loaded, prefix: string) => pool.candidates.findIndex((x) => x.id.startsWith(prefix));
const first = (order: number[], index: number) => [index, ...order.filter((i) => i !== index)];

/** Synthetic orders, built from evaluation judgements in this test only. */
function orders(loaded: Loaded): Record<string, number[]> {
  const base = d1Order(loaded);
  const J = (i: number) => loaded.j.get(loaded.pool.candidates[i]!.id)!;
  const rank = (i: number) => ({ relevant: 0, partial: 1, uncertain: 2, not_relevant: 3 })[J(i).relevance];
  const ineligibleFirst = [...base.filter((i) => !GEOGRAPHICALLY_ELIGIBLE.has(loaded.pool.candidates[i]!.geo_focus)), ...base.filter((i) => GEOGRAPHICALLY_ELIGIBLE.has(loaded.pool.candidates[i]!.geo_focus))];
  return { d1: base, reversed: [...base].reverse(), aligned: [...base].sort((a, b) => rank(a) - rank(b) || base.indexOf(a) - base.indexOf(b)), ineligible_first: ineligibleFirst };
}

/** An article without the fields the experiment may change: its tier and, under the eligibility arm, its excerpt. */
function withoutTierFields(article: ReturnType<typeof variantContext>['top_articles'][number]): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...article };
  for (const key of ['evidence_tier', 'excerpt', 'excerpt_truncated', 'excerpt_source_chars']) delete copy[key];
  return copy;
}

const state = (a: Assembled, id: string) => a.selection.articles.find((x) => x.id === id) ?? null;
const report: Record<string, unknown> = {};

describe('the experimental boundary', () => {
  it('changes only the tier of geographically eligible recency articles; every other article, and every non-eligible article, is exactly as the current contract builds it', () => {
    for (const id of POOLS) {
      const loaded = load(id);
      for (const [name, order] of Object.entries(orders(loaded))) {
        for (const ceiling of CEILINGS) {
          const current = at(loaded.c, () => variantContext(loaded.pool, 'C', order));
          const { context, changes } = at(loaded.c, () => experimentalContext(loaded.pool, order, { ceiling }));
          expect(context.top_articles.map((a) => a.id), `${id} ${name}`).toEqual(loaded.pool.candidates.map((x) => x.id));
          context.top_articles.forEach((article, i) => {
            const before = current.top_articles[i]!;
            const change = changes.find((x) => x.index === i);
            if (!change) { expect(article, `${id} ${name} ${i}`).toEqual(before); return; }
            expect(GEOGRAPHICALLY_ELIGIBLE.has(loaded.pool.candidates[i]!.geo_focus)).toBe(true);
            expect([before.evidence_tier, article.evidence_tier]).toEqual(['recency', 'local']);
            expect(withoutTierFields(article)).toEqual(withoutTierFields(before));
            if (ceiling === 'unchanged') expect(article.excerpt).toBe(before.excerpt);
          });
        }
      }
    }
  });

  it('a question naming no province is left exactly as the current contract builds it', () => {
    const loaded = load('N1-no-province');
    for (const order of Object.values(orders(loaded))) {
      expect(at(loaded.c, () => experimentalContext(loaded.pool, order, { ceiling: 'eligibility' })).context).toEqual(at(loaded.c, () => variantContext(loaded.pool, 'C', order)));
    }
  });

  it('the experimental logic names no article, organisation, place or question wording', () => {
    // Code only: explanatory comments may describe D1's concepts; the logic may not depend on names.
    const source = readFileSync(pathIn('src/experiments/geo-eligible-v1.ts'), 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*\*)/.test(line)).join('\n');
    expect(source).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(source).not.toMatch(/\b[0-9a-f]{8}\b/);
    for (const word of ['Pikitup', 'Mangaung', 'Johannesburg', 'Gauteng', 'Free State', 'Western Cape', 'Cape Town', 'Tshwane', 'municipal', 'council', 'mayor', 'local government', 'issues', 'today']) {
      expect(source.toLowerCase(), word).not.toContain(word.toLowerCase());
    }
  });
});

describe('positive: Pikitup can receive its stored passage when ranked highly', () => {
  const gauteng = () => load('P-gauteng-20260912T2311Z');

  it('ranked first or third, it is delivered whole under either ceiling policy; the current contract cannot deliver it at any rank', () => {
    const loaded = gauteng();
    const pikitup = indexOf(loaded, '5f4743d6');
    const id = loaded.pool.candidates[pikitup]!.id;
    const stored = D1.buildArticleExcerpt(loaded.pool.candidates[pikitup]!.row, D1.ARTICLE_EXCERPT_MAX_CHARS).excerpt!;
    expect(stored).toHaveLength(251);
    const base = d1Order(loaded).filter((i) => i !== pikitup);
    for (const order of [[pikitup, ...base], [...base.slice(0, 2), pikitup, ...base.slice(2)]]) {
      for (const ceiling of CEILINGS) {
        const x = assembleWith(loaded.c, loaded.pool, at(loaded.c, () => experimentalContext(loaded.pool, order, { ceiling })).context);
        expect(state(x, id), ceiling).toMatchObject({ excerpt_state: 'rendered', excerpt_chars: 251 });
        expect(x.prompt).toContain(`excerpt: "${stored}"`);
      }
      const current = assembleWith(loaded.c, loaded.pool, at(loaded.c, () => variantContext(loaded.pool, 'C', order)));
      expect(state(current, id)).toBeNull();
    }
  });
});

describe('negative: geography is not bought by rank', () => {
  it('Mangaung ranked first keeps its incidental, out-of-area status and loses its passage exactly as before', () => {
    const loaded = load('P-free_state-20260912T2311Z');
    const mangaung = indexOf(loaded, '8ca27cae');
    const order = first(d1Order(loaded), mangaung);
    for (const ceiling of CEILINGS) {
      const { context, changes } = at(loaded.c, () => experimentalContext(loaded.pool, order, { ceiling }));
      expect(changes.some((ch) => ch.index === mangaung)).toBe(false);
      expect(context.top_articles[mangaung]).toMatchObject({ evidence_tier: 'out_of_area' });
      const x = assembleWith(loaded.c, loaded.pool, context);
      expect(state(x, loaded.pool.candidates[mangaung]!.id)).toMatchObject({ excerpt_state: 'omitted_for_budget' });
      expect(x.selection).toEqual(assembleWith(loaded.c, loaded.pool, at(loaded.c, () => variantContext(loaded.pool, 'C', order))).selection);
    }
  });

  it('wrong-province municipal reporting classified incidental cannot become local evidence, even ranked first', () => {
    const loaded = load('P-gauteng-20260912T2311Z');
    const wrong = loaded.pool.candidates.map((x, i) => ({ x, i }))
      .filter(({ x }) => loaded.j.get(x.id)!.label === 'municipal_other_province' && !GEOGRAPHICALLY_ELIGIBLE.has(x.geo_focus));
    expect(wrong.length).toBeGreaterThanOrEqual(2);
    for (const { x, i } of wrong) {
      const { context } = at(loaded.c, () => experimentalContext(loaded.pool, first(d1Order(loaded), i), { ceiling: 'eligibility' }));
      expect(context.top_articles[i]!.evidence_tier, x.id).toBe('out_of_area');
      const assembled = assembleWith(loaded.c, loaded.pool, context);
      const s = state(assembled, x.id);
      if (s?.excerpt_state === 'rendered') expect(s.excerpt_chars).toBeLessThanOrEqual(D1.ARTICLE_EXCERPT_MAX_CHARS);
    }
  });

  it('wrong-province material that geography already classifies primary (a dateline) is local in D1 too: the experiment does not create it, and cannot correct it', () => {
    const loaded = load('P-gauteng-20260912T2311Z');
    const kouga = indexOf(loaded, '0b678220');
    expect(loaded.pool.candidates[kouga]!.geo_focus).toBe('primary');
    expect(at(loaded.c, () => variantContext(loaded.pool, 'D1')).top_articles[kouga]!.evidence_tier).toBe('local');
    const { changes } = at(loaded.c, () => experimentalContext(loaded.pool, d1Order(loaded), { ceiling: 'unchanged' }));
    expect(changes.some((ch) => ch.index === kouga)).toBe(false);
  });

  it('headline-only material cannot become a passage, even ranked first: a stored headline with no body stays under RETRIEVED WITHOUT PASSAGE', () => {
    const loaded = load('R2a-wc-snapshot-0730');
    const headline = indexOf(loaded, 'e02f84fd');
    const candidate = loaded.pool.candidates[headline]!;
    expect(D1.buildArticleExcerpt(candidate.row, D1.RELEVANT_ARTICLE_EXCERPT_MAX_CHARS).excerpt).toBeNull();
    expect(cohereDocuments(loaded.pool).headlineOnly[headline]).toBe(true);
    for (const ceiling of CEILINGS) {
      const x = assembleWith(loaded.c, loaded.pool, at(loaded.c, () => experimentalContext(loaded.pool, first(d1Order(loaded), headline), { ceiling })).context);
      expect(state(x, candidate.id)).toMatchObject({ excerpt_state: 'none_stored', excerpt_chars: 0 });
      const without = x.prompt.slice(x.prompt.indexOf('RETRIEVED WITHOUT PASSAGE'));
      expect(without).toContain(candidate.row.title);
      expect(without.slice(without.indexOf(candidate.row.title))).toMatch(/derived_entities: withheld \(no passage rendered\)/);
    }
  });
});

describe('topic ranking can reject unrelated local material — within what allocation allows', () => {
  it('an aligned order removes the Western Cape pool\'s unrelated local passage that D1 delivers', () => {
    const loaded = load('P-western_cape-20260912T2311Z');
    const unrelated = (a: Assembled) => a.m.rendered.filter((r) => r.state === 'passage' && GEOGRAPHICALLY_ELIGIBLE.has(loaded.pool.candidates.find((x) => x.id === r.id)!.geo_focus) && loaded.j.get(r.id)!.relevance === 'not_relevant').map((r) => r.id.slice(0, 8));
    const d1 = assembleWith(loaded.c, loaded.pool, at(loaded.c, () => variantContext(loaded.pool, 'D1')));
    const x = assembleWith(loaded.c, loaded.pool, at(loaded.c, () => experimentalContext(loaded.pool, orders(loaded).aligned, { ceiling: 'unchanged' })).context);
    expect(unrelated(d1)).toEqual(['ec69ee47', 'ea8fdabe']);
    expect(unrelated(x)).toEqual(['ec69ee47']);
    expect(x.m.rendered.find((r) => r.id.startsWith('ec69ee47'))!.passage_chars).toBeLessThan(d1.m.rendered.find((r) => r.id.startsWith('ec69ee47'))!.passage_chars!);
  });

  it('rank orders passages but does not exclude them: where relevant evidence is short, leftover budget still reaches low-ranked unrelated and uncertain items', () => {
    const loaded = load('P-gauteng-20260912T2311Z');
    const x = assembleWith(loaded.c, loaded.pool, at(loaded.c, () => experimentalContext(loaded.pool, orders(loaded).aligned, { ceiling: 'unchanged' })).context);
    const passages = x.m.rendered.filter((r) => r.state === 'passage').map((r) => `${r.id.slice(0, 8)}:${loaded.j.get(r.id)!.relevance}`);
    expect(passages).toContain('5f4743d6:relevant');
    expect(passages).toContain('5edf1993:uncertain');
    expect(passages).toContain('0b678220:not_relevant');
    report.gauteng_aligned_passages = passages;
  });
});

describe('budgets, provenance and the ceiling interaction', () => {
  it('every assembly keeps the eight-article cut, the 3,000-character excerpt budget, the token ceiling, per-article ceilings and source provenance', () => {
    for (const id of POOLS) {
      const loaded = load(id);
      for (const [name, order] of Object.entries(orders(loaded))) {
        for (const ceiling of CEILINGS) {
          const { context } = at(loaded.c, () => experimentalContext(loaded.pool, order, { ceiling }));
          const x = assembleWith(loaded.c, loaded.pool, context);
          const label = `${id} ${name} ${ceiling}`;
          // Historical articles come from the context template through their own path, outside the
          // eight-article current cut; the experiment does not touch them, so they render as under C.
          const historicalUrls = new Set((context.relevant_historical_articles ?? []).map((a) => a.url));
          const current = x.m.rendered.filter((r) => !historicalUrls.has(r.provenance.url));
          const historical = (a: Assembled) => a.m.rendered.filter((r) => historicalUrls.has(r.provenance.url)).map((r) => [r.provenance.url, r.state, r.passage_chars]);
          expect(current.length, label).toBeLessThanOrEqual(8);
          // Historical articles share the 3,000-character budget with current articles, so a change could reach
          // them; on these pools it does not: the same historical articles, with the same passage states.
          const underC = historical(assembleWith(loaded.c, loaded.pool, at(loaded.c, () => variantContext(loaded.pool, 'C', order))));
          const statesOf = (h: Array<Array<unknown>>) => h.map((e) => JSON.stringify(e)).sort();
          expect(statesOf(historical(x)), label).toEqual(statesOf(underC));
          expect(x.selection.articles.reduce((s, a) => s + a.excerpt_chars, 0), label).toBeLessThanOrEqual(3_000);
          expect(x.m.prompt_estimated_tokens, label).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
          for (const r of current) {
            const i = loaded.pool.candidates.findIndex((c) => c.id === r.id);
            const row = loaded.pool.candidates[i]!.row;
            expect([r.provenance.url, r.provenance.source], `${label} ${r.id}`).toEqual([row.url, row.source_name]);
            if (r.state === 'passage') {
              expect(r.passage_chars!, `${label} ${r.id}`).toBeLessThanOrEqual((context.top_articles[i]!.excerpt ?? '').length);
              expect(context.top_articles[i]!.excerpt, `${label} ${r.id}`).not.toBeNull();
            }
          }
        }
      }
    }
  });

  it('the ceiling is a declared arm: under "unchanged" a promoted long article is capped at 400 characters; under "eligibility" it takes up to 1,000 and the extra comes out of the other passages', () => {
    const loaded = load('J2-q1-with-distractors');
    const base = at(loaded.c, () => variantContext(loaded.pool, 'D1'));
    const promotedLong = loaded.pool.candidates.findIndex((x, i) => GEOGRAPHICALLY_ELIGIBLE.has(x.geo_focus) && base.top_articles[i]!.evidence_tier === 'recency'
      && (D1.buildArticleExcerpt(x.row, D1.RELEVANT_ARTICLE_EXCERPT_MAX_CHARS).excerpt ?? '').length > 900);
    expect(promotedLong).toBeGreaterThanOrEqual(0);
    const order = first(d1Order(loaded), promotedLong);
    const id = loaded.pool.candidates[promotedLong]!.id;
    const narrow = assembleWith(loaded.c, loaded.pool, at(loaded.c, () => experimentalContext(loaded.pool, order, { ceiling: 'unchanged' })).context);
    const wide = assembleWith(loaded.c, loaded.pool, at(loaded.c, () => experimentalContext(loaded.pool, order, { ceiling: 'eligibility' })).context);
    const narrowChars = state(narrow, id)!.excerpt_chars;
    const wideChars = state(wide, id)!.excerpt_chars;
    expect(narrowChars).toBeLessThanOrEqual(D1.ARTICLE_EXCERPT_MAX_CHARS);
    expect(wideChars).toBeGreaterThan(900);
    const others = (a: Assembled) => a.selection.articles.filter((x) => x.id !== id).reduce((s, x) => s + x.excerpt_chars, 0);
    expect(others(wide)).toBeLessThan(others(narrow));
    report.ceiling_interaction = { article: id, unchanged: { own: narrowChars, others: others(narrow) }, eligibility: { own: wideChars, others: others(wide) } };
  });
});

describe('verification of the 2026-09-13 exclusion report', () => {
  it('reproduces its census: D1 leaves 10 relevant articles undelivered — 1 topic-gated, 2 geography-gated, 7 inside the local tier — and eligible recency articles number 12 in Gauteng and 25 in J2', () => {
    const ids = ['R2a-wc-snapshot-0730', 'R2b-wc-snapshot-0945', 'R2c-wc-snapshot-1200', 'H1-broad-western-cape', 'J2-q1-with-distractors', 'P-western_cape-20260912T2311Z', 'P-gauteng-20260912T2311Z',
      'P-kwazulu_natal-20260912T2311Z', 'P-eastern_cape-20260912T2311Z', 'P-free_state-20260912T2311Z', 'P-limpopo-20260912T2311Z', 'P-mpumalanga-20260912T2311Z', 'P-northern_cape-20260912T2311Z'];
    const blocked: Record<string, number> = {};
    const eligibleRecency: Record<string, number> = {};
    for (const id of ids) {
      const loaded = load(id);
      const context = at(loaded.c, () => variantContext(loaded.pool, 'D1'));
      const d1 = assembleWith(loaded.c, loaded.pool, context);
      loaded.pool.candidates.forEach((x, i) => {
        const tier = context.top_articles[i]!.evidence_tier!;
        if (GEOGRAPHICALLY_ELIGIBLE.has(x.geo_focus) && tier === 'recency') eligibleRecency[id] = (eligibleRecency[id] ?? 0) + 1;
        if (loaded.j.get(x.id)!.relevance !== 'relevant' || d1.m.rendered.some((r) => r.id === x.id && r.state === 'passage')) return;
        let kind = 'local_tier_cut_or_budget';
        if (!GEOGRAPHICALLY_ELIGIBLE.has(x.geo_focus)) kind = 'geography';
        else if (tier === 'recency') kind = 'topic_gate';
        blocked[kind] = (blocked[kind] ?? 0) + 1;
      });
    }
    expect(blocked).toEqual({ local_tier_cut_or_budget: 7, topic_gate: 1, geography: 2 });
    expect([eligibleRecency['P-gauteng-20260912T2311Z'], eligibleRecency['J2-q1-with-distractors']]).toEqual([12, 25]);
  });
});

describe('evaluation integrity', () => {
  it('Pikitup and Mangaung are recorded as observed diagnostic cases, and their frozen pools are untouched', () => {
    const record = readJson<{ cases: Array<{ article: string; pool: string; status: string }> }>(pathIn('experiments/geo-eligible-v1/observed-cases.json'));
    expect(record.cases.map((x) => [x.article.slice(0, 8), x.status])).toEqual([['5f4743d6', 'observed_diagnostic'], ['8ca27cae', 'observed_diagnostic']]);
    const pools = readJson<{ pools_sha256: Record<string, string> }>(pathIn('prospective-v1/pools/manifest.json')).pools_sha256;
    for (const { pool } of record.cases) expect(fileSha(pathIn('prospective-v1/pools', `${pool}.json`))).toBe(pools[pool]);
    writeJson(pathIn('experiments/geo-eligible-v1/prototype-report.json'), {
      status: 'OFFLINE PROTOTYPE — synthetic rank orders through real assembly; feasibility only; not model performance; not prospective acceptance evidence',
      experiment: 'geo-eligible-ranking-v1', observed_diagnostic_cases: record.cases, findings: report,
    });
  });
});
