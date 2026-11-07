import { afterEach, describe, expect, it, vi } from 'vitest';
import * as D1 from '@/lib/ai/agent-context';
import { tagProvinces } from '@/lib/geo/tagger';
import { pathIn, readJson } from '../src/io';
import { assemble, measure } from '../src/metrics';
import { fallbackKeywords, type FrozenPool } from '../src/pools';
import { variantContext } from '../src/ranking';
import { prospectiveCase, readCapture } from '../src/prospective/cases';

// CAUSAL TRACE of the two undelivered municipal articles, through the real code
// on the frozen prospective pools: stored text, geography, topic score, tier,
// candidate cut, the reranking boundary and final passage allocation. Each stage
// is observed, not inferred from absence: the final state comes from the
// request's own `[agent-prompt] excerpt selection` record.
//
// File references:
//   lib/ai/agent-context.ts  classifyGeoFocus (GEO_LEAD_CHARS = 400), scoreTermOverlap,
//                            scoreMunicipalSignal (MUNICIPAL_CUES), classifyEvidenceTier
//   lib/ai/agent-prompt.ts   tier-first sort and slice(0, 8); allocateExcerpts (primary by
//                            rank, non-primary shortest-first); shedExcerptsToFit (non-primary
//                            shed first, floor MIN_RENDERED_PASSAGES = 3, soft target 5,000)
//   benchmarks/rerank/src/ranking.ts  variantContext: C keeps D1's tier

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

type Selection = { articles: Array<{ id: string; excerpt_state: string; excerpt_chars: number }> };
const TIER_RANK: Record<string, number> = { local: 0, relevant: 1, out_of_area: 2 };

function setup(caseId: string, prefix: string) {
  const province = caseId.split('-')[1]!;
  const c = prospectiveCase(province, readCapture());
  const pool = readJson<FrozenPool>(pathIn('prospective-v1/pools', `${caseId}.json`));
  const index = pool.candidates.findIndex((x) => x.id.startsWith(prefix));
  return { province, c, pool, index, x: pool.candidates[index]! };
}

/** Assembles at the case instant and returns the measurement plus the request's own excerpt-selection record. */
function assembleAt(c: ReturnType<typeof setup>['c'], pool: FrozenPool, context: ReturnType<typeof variantContext>) {
  const records: Selection[] = [];
  vi.spyOn(console, 'log').mockImplementation((label: unknown, payload: unknown) => { if (label === '[agent-prompt] excerpt selection') records.push(payload as Selection); });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const m = measure(c, pool, context, assemble(context));
  vi.restoreAllMocks();
  return { m, selection: records.at(-1)! };
}

function d1CandidateOrder(context: ReturnType<typeof variantContext>): number[] {
  return context.top_articles.map((a, i) => ({ a, i }))
    .sort((p, q) => (TIER_RANK[p.a.evidence_tier ?? ''] ?? 3) - (TIER_RANK[q.a.evidence_tier ?? ''] ?? 3) || (q.a.relevance_score ?? 0) - (p.a.relevance_score ?? 0) || p.i - q.i)
    .map((p) => p.i);
}

describe('Pikitup (Gauteng): a primary-geography municipal article stopped by the lexical topic gate', () => {
  const s = setup('P-gauteng-20260912T2311Z', '5f4743d6');

  it('stored text carries the reportable facts; nothing is missing at source', () => {
    const excerpt = D1.buildArticleExcerpt(s.x.row, D1.RELEVANT_ARTICLE_EXCERPT_MAX_CHARS).excerpt!;
    expect(excerpt).toHaveLength(251);
    expect(excerpt).toMatch(/Pikitup board chair .* Johannesburg's ongoing waste collection crisis .* city's centralized financial management system/);
  });

  it('geography is classified correctly: primary Gauteng', () => {
    expect(tagProvinces(`${s.x.row.title} ${s.x.row.content}`)).toEqual(['gauteng']);
    expect(D1.classifyGeoFocus(s.x.row, ['gauteng'])).toBe('primary');
    expect(s.x.geo_focus).toBe('primary');
  });

  it('every lexical topic signal is zero: no question term, no municipal cue, not returned as question-relevant', () => {
    const terms = D1.buildRelevanceTerms(fallbackKeywords(s.c.question), s.c.question);
    expect(terms).toEqual(['local', 'government', 'issues', 'reported', 'gauteng', 'today']);
    expect(D1.scoreTermOverlap(s.x.row, terms)).toBe(0);
    expect(D1.scoreMunicipalSignal(s.x.row)).toBe(0);   // "city", "Pikitup", "waste collection" are not cues
    expect(s.x.question_relevant).toBe(false);
  });

  it('so the tier is recency, not local: the topic gate, not geography, decides it', () => {
    expect(D1.classifyEvidenceTier({ provinceScoped: true, geoFocus: 'primary', questionRelevant: false, overlapScore: 0 })).toBe('recency');
    expect(D1.classifyEvidenceTier({ provinceScoped: true, geoFocus: 'primary', questionRelevant: true, overlapScore: 0 })).toBe('local');
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(s.c.instantUtc));
    const context = variantContext(s.pool, 'D1');
    expect(context.top_articles[s.index]!.evidence_tier).toBe('recency');
  });

  it('candidate cut: retrieved, but 28th of 40 behind 12 local and 7 out-of-area articles; only 8 enter the request', () => {
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(s.c.instantUtc));
    const context = variantContext(s.pool, 'D1');
    const tiers = context.top_articles.map((a) => a.evidence_tier);
    expect({ local: tiers.filter((t) => t === 'local').length, out_of_area: tiers.filter((t) => t === 'out_of_area').length }).toEqual({ local: 12, out_of_area: 7 });
    expect(d1CandidateOrder(context).indexOf(s.index) + 1).toBe(28);
    const { m, selection } = assembleAt(s.c, s.pool, context);
    expect(m.rendered.some((r) => r.id === s.x.id)).toBe(false);
    expect(selection.articles.some((a) => a.id === s.x.id)).toBe(false);
  });

  it('reranking boundary: ranked FIRST by C it is still outside the request, because C keeps D1\'s tier', () => {
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(s.c.instantUtc));
    const order = [s.index, ...d1CandidateOrder(variantContext(s.pool, 'D1')).filter((i) => i !== s.index)];
    const context = variantContext(s.pool, 'C', order);
    expect(context.top_articles[s.index]!.evidence_tier).toBe('recency');
    const { selection } = assembleAt(s.c, s.pool, context);
    expect(selection.articles.some((a) => a.id === s.x.id)).toBe(false);
  });

  it('budget is not the obstacle: with the topic gate lifted for this article only (test counterfactual) and C ranking it first, it is delivered whole', () => {
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(s.c.instantUtc));
    const counterfactual: FrozenPool = { ...s.pool, candidates: s.pool.candidates.map((x, i) => (i === s.index ? { ...x, question_relevant: true } : x)) };
    const order = [s.index, ...d1CandidateOrder(variantContext(s.pool, 'D1')).filter((i) => i !== s.index)];
    const { selection } = assembleAt(s.c, counterfactual, variantContext(counterfactual, 'C', order));
    expect(selection.articles.find((a) => a.id === s.x.id)).toMatchObject({ excerpt_state: 'rendered', excerpt_chars: 251 });
    // Under D1's own order the same counterfactual is not enough: a zero score sorts it last among 13 local articles.
    const d1Order = variantContext(counterfactual, 'D1');
    expect(assembleAt(s.c, counterfactual, d1Order).selection.articles.some((a) => a.id === s.x.id)).toBe(false);
  });
});

describe('Mangaung (Free State): a strongly municipal article stopped by geography, then by the soft token target', () => {
  const s = setup('P-free_state-20260912T2311Z', '8ca27cae');
  const body = () => (s.x.row.content ?? '').replace(/\s+/g, ' ');

  it('stored text is ample and municipal, but the province is named only after character 400', () => {
    expect(body()).toHaveLength(4064);
    expect(body().indexOf('Free State')).toBe(473);
    expect(body().indexOf('Northern Cape')).toBe(488);
    expect(body().indexOf('Mangaung')).toBe(786);
    expect(tagProvinces(s.x.row.title)).toEqual([]);   // "FS, NC" abbreviations are not recognised
  });

  it('topic signals are strong: overlap 4, municipal signal 4, returned as question-relevant', () => {
    const terms = D1.buildRelevanceTerms(fallbackKeywords(s.c.question), s.c.question);
    expect(D1.scoreTermOverlap(s.x.row, terms)).toBe(4);
    expect(D1.scoreMunicipalSignal(s.x.row)).toBe(4);
    expect(s.x.question_relevant).toBe(true);
  });

  it('geography is classified incidental: the 400-character lead names no province; the full text names three', () => {
    expect(tagProvinces(`${s.x.row.title} ${body().slice(0, 400)}`)).toEqual([]);
    expect(tagProvinces(`${s.x.row.title} ${body().slice(0, 520)}`).sort()).toEqual(['free_state', 'northern_cape']);
    expect(D1.classifyGeoFocus(s.x.row, ['free_state'])).toBe('incidental');
  });

  it('so the tier is out_of_area: in the request, but not primary evidence, with a 400-character excerpt ceiling', () => {
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(s.c.instantUtc));
    const context = variantContext(s.pool, 'D1');
    expect(context.top_articles[s.index]).toMatchObject({ evidence_tier: 'out_of_area' });
    expect(context.top_articles[s.index]!.excerpt!).toHaveLength(397);
    expect(s.pool.candidates).toHaveLength(7);   // the whole pool fits the eight-article cut
  });

  it('final allocation: the passage is omitted for budget; the three local passages use 1,448 of 3,000 excerpt characters, so the token target sheds it, not the excerpt budget', () => {
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(s.c.instantUtc));
    const { m, selection } = assembleAt(s.c, s.pool, variantContext(s.pool, 'D1'));
    expect(selection.articles.find((a) => a.id === s.x.id)).toMatchObject({ excerpt_state: 'omitted_for_budget' });
    const rendered = selection.articles.filter((a) => a.excerpt_state === 'rendered');
    expect(rendered.map((a) => a.excerpt_chars)).toEqual([226, 226, 996]);
    expect(m.prompt_estimated_tokens).toBeGreaterThan(5_000);
    // The excerpt allocator serves non-primary excerpts shortest-first into what primary evidence left.
    // Every non-primary excerpt no longer than this one, plus this one, fits the 3,000-character budget,
    // so the allocator rendered it; only the later soft-target shed can have omitted it.
    const context = variantContext(s.pool, 'D1');
    const own = context.top_articles[s.index]!.excerpt!.length;
    const nonPrimary = context.top_articles.filter((a) => a.evidence_tier !== 'local' && a.evidence_tier !== 'relevant').map((a) => (a.excerpt ?? '').length);
    const servedBefore = nonPrimary.filter((len) => len <= own).reduce((sum, len) => sum + len, 0);
    expect(1_448 + servedBefore).toBeLessThanOrEqual(3_000);
  });

  it('reranking boundary: ranked first by C it is still out_of_area and still shed', () => {
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(s.c.instantUtc));
    const order = [s.index, ...d1CandidateOrder(variantContext(s.pool, 'D1')).filter((i) => i !== s.index)];
    const { selection } = assembleAt(s.c, s.pool, variantContext(s.pool, 'C', order));
    expect(selection.articles.find((a) => a.id === s.x.id)).toMatchObject({ excerpt_state: 'omitted_for_budget' });
  });

  it('the same article IS delivered where fewer local passages exist: in the Northern Cape pool the floor of three keeps it', () => {
    const nc = setup('P-northern_cape-20260912T2311Z', '8ca27cae');
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(nc.c.instantUtc));
    const { selection } = assembleAt(nc.c, nc.pool, variantContext(nc.pool, 'D1'));
    expect(selection.articles.find((a) => a.id === nc.x.id)).toMatchObject({ excerpt_state: 'rendered', excerpt_chars: 397 });
  });

  it('geography, not ranking, is binding: classified shared (test counterfactual) it becomes local and is delivered', () => {
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(s.c.instantUtc));
    const counterfactual: FrozenPool = { ...s.pool, candidates: s.pool.candidates.map((x, i) => (i === s.index ? { ...x, geo_focus: 'shared' as const } : x)) };
    const context = variantContext(counterfactual, 'D1');
    expect(context.top_articles[s.index]!.evidence_tier).toBe('local');
    const { selection } = assembleAt(s.c, counterfactual, context);
    expect(selection.articles.find((a) => a.id === s.x.id)).toMatchObject({ excerpt_state: 'rendered' });
  });
});
