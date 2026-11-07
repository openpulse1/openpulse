import { afterEach, describe, expect, it, vi } from 'vitest';
import * as D1 from '@/lib/ai/agent-context';
import { tagProvinces } from '@/lib/geo/tagger';
import { CASES, type Case } from '../../../src/cases';
import { fileSha, loadVerifiedPool, pathIn, readJson, writeJson, type Manifest } from '../../../src/io';
import { assemble, measure, type ItemState } from '../../../src/metrics';
import type { FrozenPool } from '../../../src/pools';
import { variantContext } from '../../../src/ranking';
import { prospectiveCase, readCapture } from '../../../src/prospective/cases';
import { judgementsFor } from '../../../src/prospective/judgements';
import type { Judgement } from '../../../src/prospective/labels';
import { experimentalContext, GEOGRAPHICALLY_ELIGIBLE, type CeilingPolicy } from '../../../src/experiments/geo-eligible-v1';

// GEOGRAPHY AUDIT geography-audit-v1 — OFFLINE. Stored frozen text, one reviewer's
// judgements (judgements.json, under RUBRIC.md), the real classifier and the real
// assembly. Rank orders are synthetic: exposure here is POSSIBLE exposure under
// those orders, not a statement about how Cohere would rank anything. Counts
// describe these pools only, not production-wide accuracy. Topic labels are read
// only to build the aligned order, never to decide geography, and are not changed.

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const DIR = 'experiments/geo-eligible-v1/geography-audit';
const PROSPECTIVE = ['western_cape', 'gauteng', 'kwazulu_natal', 'eastern_cape', 'free_state', 'limpopo', 'mpumalanga', 'northern_cape'].map((p) => `P-${p}-20260912T2311Z`);
const AUDIT_POOLS = ['R1-q3r1-frozen', 'R2a-wc-snapshot-0730', 'R2b-wc-snapshot-0945', 'R2c-wc-snapshot-1200', 'H1-broad-western-cape', 'G1-gauteng-snapshot', 'J1-q1-fixture', 'J2-q1-with-distractors', ...PROSPECTIVE];
const UNSCOPED_POOLS = ['N1-no-province', 'K1-q2-message', 'K2-q2-with_previous'];
/** Observed before this audit (exclusion trace and prototype); reported, never counted as blind evidence. */
const OBSERVED_DIAGNOSTIC = { '8ca27cae-4ac0-4462-afaf-74b48076b0e7': 'Mangaung', '0b678220': 'Kouga' } as const;

const RUBRIC_ELIGIBLE: ReadonlySet<string> = new Set(['primary', 'shared']);
const CEILINGS: CeilingPolicy[] = ['unchanged', 'eligibility'];
const SCOPES = ['single_province', 'multi_province', 'national', 'international', 'uncertain'];
const ROLES = ['dateline', 'affiliation', 'past_role', 'related_link', 'name', 'comparison', 'quote_aside', 'boilerplate', 'not_a_reference'];
const FALSE_LOCAL_PRIMARY = ['alias_collision', 'classifier_role_blind', 'national_scope_mention', 'missing_place_knowledge', 'input_window_limitation'];
const MISSED_LOCAL_PRIMARY = ['missing_place_knowledge', 'input_window_limitation', 'upstream_tagging'];
const MECHANISMS = new Set([...FALSE_LOCAL_PRIMARY, ...MISSED_LOCAL_PRIMARY, 'ambiguous_source_text']);
const ADDENDUM_AFTER_SEQUENCE: Record<string, number> = { national_scope_mention: 14, alias_collision: 208 };

type LeadView = 'supports_local' | 'does_not_support' | 'uncertain';
type PairJudgement = { lead_view: LeadView; eligibility_role?: string; mechanisms?: string[] };
type ArticleJudgement = {
  sequence: number; article_id: string; title: string; event_provinces: string[]; scope: string; acting: string;
  incidental_places: Array<{ place: string; role: string }>; borderline: string | null; reviewer_place_knowledge: boolean;
  rationale: string; ambiguity: string | null; pairs: Record<string, PairJudgement>; upstream_tag_unsupported: string[];
};
type Outcome = 'correct_eligible' | 'false_local' | 'uncertain' | 'missed_local' | 'correct_ineligible';
type Loaded = { id: string; c: Case; pool: FrozenPool; province: string; topic: Map<string, Judgement> | null };
type Pair = { key: string; article: string; province: string; classifier: string; pools: string[]; judgement: ArticleJudgement; pair: PairJudgement; outcome: Outcome };

const record = readJson<{ articles: ArticleJudgement[] }>(pathIn(DIR, 'judgements.json'));
const cache = new Map<string, Loaded>();
const report: Record<string, unknown> = {};

function load(id: string): Loaded {
  const hit = cache.get(id);
  if (hit) return hit;
  const prospective = id.startsWith('P-');
  let pool: FrozenPool;
  if (prospective) {
    const path = pathIn('prospective-v1/pools', `${id}.json`);
    const expected = readJson<{ pools_sha256: Record<string, string> }>(pathIn('prospective-v1/pools/manifest.json')).pools_sha256[id];
    if (fileSha(path) !== expected) throw new Error(`POOL_CHANGED: ${id}`);
    pool = readJson<FrozenPool>(path);
  } else {
    pool = loadVerifiedPool<FrozenPool>(id, readJson<Manifest>(pathIn('frozen/manifest.json')));
  }
  const c = prospective ? prospectiveCase(id.split('-')[1]!, readCapture()) : CASES.find((x) => x.id === id)!;
  const provinces = tagProvinces(pool.question);
  let topic: Map<string, Judgement> | null = null;
  try { topic = judgementsFor(id, pool.candidates.map((x) => x.id)).judgements; } catch { topic = null; }
  const loaded = { id, c, pool, province: provinces.length === 1 ? provinces[0]! : '', topic };
  cache.set(id, loaded);
  return loaded;
}

const at = <T>(c: Case, fn: () => T): T => { vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc)); try { return fn(); } finally { vi.useRealTimers(); } };

function outcomeOf(j: ArticleJudgement, province: string, classifier: string): Outcome {
  if (j.scope === 'uncertain') return 'uncertain';
  const local = j.event_provinces.includes(province);
  if (RUBRIC_ELIGIBLE.has(classifier)) return local ? 'correct_eligible' : 'false_local';
  return local ? 'missed_local' : 'correct_ineligible';
}

/** Every article–query-province pair in the audit scope, rebuilt from the frozen pools. */
function inventory(): Map<string, Pair> {
  const byArticle = new Map(record.articles.map((a) => [a.article_id, a]));
  const pairs = new Map<string, Pair>();
  for (const id of AUDIT_POOLS) {
    const { pool, province } = load(id);
    for (const x of pool.candidates) {
      const key = `${x.id}|${province}`;
      const existing = pairs.get(key);
      if (existing) {
        if (existing.classifier !== x.geo_focus) throw new Error(`CLASSIFIER_DIFFERS_ACROSS_POOLS: ${key}`);
        existing.pools.push(id);
        continue;
      }
      const judgement = byArticle.get(x.id);
      const pair = judgement?.pairs[province];
      if (!judgement || !pair) throw new Error(`UNJUDGED_PAIR: ${key}`);
      pairs.set(key, { key, article: x.id, province, classifier: x.geo_focus, pools: [id], judgement, pair, outcome: outcomeOf(judgement, province, x.geo_focus) });
    }
  }
  return pairs;
}

const tally = <T extends string>(items: T[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const item of [...items].sort()) out[item] = (out[item] ?? 0) + 1;
  return out;
};
function groupBy<T>(items: T[], by: (item: T) => string): Record<string, T[]> {
  const out: Record<string, T[]> = {};
  for (const item of items) {
    const key = by(item);
    const group = out[key] ?? [];
    group.push(item);
    out[key] = group;
  }
  return out;
}
const groupTally = (pairs: Pair[], by: (p: Pair) => string, of: (p: Pair) => string) => {
  const out: Record<string, Record<string, number> & { denominator: number }> = {};
  for (const [group, members] of Object.entries(groupBy(pairs, by)).sort(([a], [b]) => a.localeCompare(b))) out[group] = { denominator: members.length, ...tally(members.map(of)) };
  return out;
};

function articleProblems(a: ArticleJudgement): string[] {
  const expectedCount: Record<string, (n: number) => boolean> = { single_province: (n) => n === 1, multi_province: (n) => n >= 2 };
  const countFits = (expectedCount[a.scope] ?? ((n: number) => n === 0))(a.event_provinces.length);
  return [
    SCOPES.includes(a.scope) ? '' : `${a.article_id}: scope`,
    countFits ? '' : `${a.article_id}: scope and event provinces`,
    a.rationale.trim().length > 0 && a.incidental_places.every((x) => ROLES.includes(x.role)) ? '' : `${a.article_id}: rationale or roles`,
    a.upstream_tag_unsupported.every((p) => p in a.pairs) ? '' : `${a.article_id}: upstream observation outside its pairs`,
  ].filter(Boolean);
}

/** Precedence rules for an error's primary mechanism, as RUBRIC.md and its addenda state them. */
function errorProblems(p: Pair, primary: string | undefined): string[] {
  const { eligibility_role: role, lead_view: lead } = p.pair;
  if (p.outcome === 'false_local') {
    return [
      FALSE_LOCAL_PRIMARY.includes(primary ?? '') ? '' : `${p.key}: false_local primary mechanism`,
      primary !== 'classifier_role_blind' || (role !== 'locating' && role !== 'not_a_reference' && lead === 'does_not_support') ? '' : `${p.key}: role-blind needs a non-locating role`,
      primary !== 'alias_collision' || role === 'not_a_reference' ? '' : `${p.key}: alias collision role`,
      primary !== 'national_scope_mention' || p.judgement.scope === 'national' ? '' : `${p.key}: national scope mention needs a national full view`,
    ];
  }
  return [
    MISSED_LOCAL_PRIMARY.includes(primary ?? '') ? '' : `${p.key}: missed_local primary mechanism`,
    primary !== 'missing_place_knowledge' || lead === 'supports_local' ? '' : `${p.key}: missing place knowledge needs the place in the input`,
    primary !== 'input_window_limitation' || lead !== 'supports_local' ? '' : `${p.key}: input window limitation needs the input not to locate it`,
  ];
}

function pairProblems(p: Pair): string[] {
  const { mechanisms = [], eligibility_role: role, lead_view: lead } = p.pair;
  const primary = mechanisms[0];
  const isError = p.outcome === 'false_local' || p.outcome === 'missed_local';
  const expectedNonError = p.outcome === 'uncertain' ? ['ambiguous_source_text'] : [];
  return [
    RUBRIC_ELIGIBLE.has(p.classifier) === (role !== undefined) && (role === undefined || role === 'locating' || ROLES.includes(role)) ? '' : `${p.key}: eligibility role`,
    mechanisms.every((m) => MECHANISMS.has(m)) ? '' : `${p.key}: unknown mechanism`,
    ...mechanisms.map((m) => (p.judgement.sequence > (ADDENDUM_AFTER_SEQUENCE[m] ?? 0) ? '' : `${p.key}: ${m} used before its addendum`)),
    ...(isError ? errorProblems(p, primary) : [JSON.stringify(mechanisms) === JSON.stringify(expectedNonError) ? '' : `${p.key}: mechanisms on a non-error`]),
    // A national product naming the province (addendum 1) is a locating mention of a subject the lead does not place there.
    role !== 'locating' || lead === 'supports_local' || primary === 'national_scope_mention' ? '' : `${p.key}: a locating alias must be in a supporting lead`,
  ].filter(Boolean);
}

describe('the experimental boundary, verified independently of the prototype', () => {
  const ordersFor = (pool: FrozenPool): Record<string, number[]> => {
    const ids = pool.candidates.map((_, i) => i);
    const eligible = (i: number) => RUBRIC_ELIGIBLE.has(pool.candidates[i]!.geo_focus);
    return { identity: ids, reversed: [...ids].reverse(), ineligible_first: [...ids.filter((i) => !eligible(i)), ...ids.filter(eligible)] };
  };

  it('uses the rubric\'s qualifying classifications, primary and shared, and no others', () => {
    expect([...GEOGRAPHICALLY_ELIGIBLE].sort()).toEqual([...RUBRIC_ELIGIBLE].sort());
  });

  it('a primary or shared article that D1 places in recency enters the local tier under every order and both arms; no other article changes tier', () => {
    const promotedByPool: Record<string, number> = {};
    for (const id of AUDIT_POOLS) {
      const { c, pool } = load(id);
      for (const [name, order] of Object.entries(ordersFor(pool))) {
        const current = at(c, () => variantContext(pool, 'C', order));
        for (const ceiling of CEILINGS) {
          const { context, changes } = at(c, () => experimentalContext(pool, order, { ceiling }));
          const expected = current.top_articles.map((a, i) => (RUBRIC_ELIGIBLE.has(pool.candidates[i]!.geo_focus) && a.evidence_tier === 'recency' ? 'local' : a.evidence_tier));
          expect(context.top_articles.map((a) => a.evidence_tier), `${id} ${name} ${ceiling}`).toEqual(expected);
          expect(changes.map((ch) => ch.index), `${id} ${name} ${ceiling}`).toEqual(expected.flatMap((t, i) => (t !== current.top_articles[i]!.evidence_tier ? [i] : [])));
          promotedByPool[id] = changes.length;
        }
      }
      pool.candidates.forEach((x, i) => {
        if (RUBRIC_ELIGIBLE.has(x.geo_focus)) expect(at(c, () => variantContext(pool, 'D1')).top_articles[i]!.evidence_tier, `${id} ${x.id}`).not.toBe('out_of_area');
      });
    }
    expect(Object.values(promotedByPool).reduce((s, n) => s + n, 0)).toBeGreaterThan(0);
    report.boundary_promotions_by_pool = promotedByPool;
  });

  it('an incidental article is exactly as the current contract builds it even when ranked first, and so is an article reclassified none (test-only copy)', () => {
    for (const id of AUDIT_POOLS) {
      const { c, pool } = load(id);
      const base = pool.candidates.map((_, i) => i);
      pool.candidates.forEach((x, i) => {
        if (RUBRIC_ELIGIBLE.has(x.geo_focus)) return;
        const order = [i, ...base.filter((k) => k !== i)];
        const current = at(c, () => variantContext(pool, 'C', order));
        for (const ceiling of CEILINGS) expect(at(c, () => experimentalContext(pool, order, { ceiling })).context.top_articles[i], `${id} ${x.id}`).toEqual(current.top_articles[i]);
      });
    }
    // No frozen candidate is classified none (every row carries its pool's province tag), so the none branch is exercised on copies.
    expect(AUDIT_POOLS.flatMap((id) => load(id).pool.candidates.filter((x) => x.geo_focus === 'none'))).toEqual([]);
    for (const id of ['P-gauteng-20260912T2311Z', 'J2-q1-with-distractors']) {
      const { c, pool } = load(id);
      const d1 = at(c, () => variantContext(pool, 'D1'));
      const target = pool.candidates.findIndex((x, i) => RUBRIC_ELIGIBLE.has(x.geo_focus) && d1.top_articles[i]!.evidence_tier === 'recency');
      expect(target, id).toBeGreaterThanOrEqual(0);
      const copy: FrozenPool = { ...pool, candidates: pool.candidates.map((x, i) => (i === target ? { ...x, geo_focus: 'none' } : x)) };
      const order = [target, ...pool.candidates.map((_, i) => i).filter((k) => k !== target)];
      for (const ceiling of CEILINGS) {
        const { context, changes } = at(c, () => experimentalContext(copy, order, { ceiling }));
        expect(changes.some((ch) => ch.index === target), id).toBe(false);
        expect(context.top_articles[target]).toEqual(at(c, () => variantContext(copy, 'C', order)).top_articles[target]);
      }
    }
  });

  it('the two ceiling arms stay separate: "unchanged" never alters an excerpt; "eligibility" alters only promoted articles, rebuilding them at the local ceiling', () => {
    let widened = 0;
    for (const id of AUDIT_POOLS) {
      const { c, pool } = load(id);
      const order = pool.candidates.map((_, i) => i);
      const current = at(c, () => variantContext(pool, 'C', order));
      const excerptOf = (a: (typeof current.top_articles)[number]) => [a.excerpt, a.excerpt_truncated, a.excerpt_source_chars];
      const narrow = at(c, () => experimentalContext(pool, order, { ceiling: 'unchanged' }));
      const wide = at(c, () => experimentalContext(pool, order, { ceiling: 'eligibility' }));
      expect(narrow.changes.map((ch) => ch.index)).toEqual(wide.changes.map((ch) => ch.index));
      current.top_articles.forEach((a, i) => {
        expect(excerptOf(narrow.context.top_articles[i]!), `${id} ${i} unchanged`).toEqual(excerptOf(a));
        const promoted = wide.changes.some((ch) => ch.index === i);
        const rebuilt = D1.buildArticleExcerpt(pool.candidates[i]!.row, D1.RELEVANT_ARTICLE_EXCERPT_MAX_CHARS);
        const expected = promoted ? [rebuilt.excerpt, rebuilt.truncated, rebuilt.sourceChars] : excerptOf(a);
        expect(excerptOf(wide.context.top_articles[i]!), `${id} ${i} eligibility`).toEqual(expected);
        if (promoted && (rebuilt.excerpt ?? '').length > (a.excerpt ?? '').length) widened += 1;
      });
    }
    expect(widened).toBeGreaterThan(0);
    report.boundary_promoted_articles_widened_under_eligibility_arm = widened;
  });

  it('a question naming no province is left exactly as the current contract builds it', () => {
    for (const id of UNSCOPED_POOLS) {
      const { c, pool } = load(id);
      expect(tagProvinces(pool.question), id).toEqual([]);
      const order = pool.candidates.map((_, i) => i).reverse();
      expect(at(c, () => experimentalContext(pool, order, { ceiling: 'eligibility' })).context).toEqual(at(c, () => variantContext(pool, 'C', order)));
    }
  });
});

describe('the audit record', () => {
  it('covers exactly the in-scope pools: every non-synthetic, province-scoped case; synthetic and unscoped pools are excluded', () => {
    const inScope = CASES.filter((c) => c.kind !== 'synthetic' && tagProvinces(c.question).length > 0).map((c) => c.id);
    expect([...inScope, ...PROSPECTIVE].sort()).toEqual([...AUDIT_POOLS].sort());
    expect(CASES.filter((c) => c.kind !== 'synthetic' && tagProvinces(c.question).length === 0).map((c) => c.id).sort()).toEqual([...UNSCOPED_POOLS].sort());
    for (const id of AUDIT_POOLS) expect(load(id).province, id).not.toBe('');
  });

  it('is hashed in the manifest after the rubric and both addenda, and judges every pair once', () => {
    const manifest = readJson<{ rubric_addenda: Array<{ rubric_sha256_after: string }>; judgements_sha256: string; inventory: Record<string, number> }>(pathIn(DIR, 'manifest.json'));
    expect(fileSha(pathIn(DIR, 'RUBRIC.md'))).toBe(manifest.rubric_addenda.at(-1)!.rubric_sha256_after);
    expect(fileSha(pathIn(DIR, 'judgements.json'))).toBe(manifest.judgements_sha256);
    const pairs = inventory();
    const judgedPairs = record.articles.flatMap((a) => Object.keys(a.pairs).map((p) => `${a.article_id}|${p}`));
    expect(new Set(judgedPairs).size).toBe(judgedPairs.length);
    expect([...judgedPairs].sort()).toEqual([...pairs.keys()].sort());
    expect(new Set(record.articles.map((a) => a.article_id)).size).toBe(record.articles.length);
    expect({ unique_articles: record.articles.length, unique_pairs: pairs.size }).toEqual({ unique_articles: manifest.inventory.unique_articles, unique_pairs: manifest.inventory.unique_pairs });
    expect(record.articles.map((a) => a.sequence)).toEqual(record.articles.map((_, i) => i + 1));
  });

  it('every frozen classification reproduces classifyGeoFocus on the stored row', () => {
    for (const pair of inventory().values()) {
      const { pool } = load(pair.pools[0]!);
      const row = pool.candidates.find((x) => x.id === pair.article)!.row;
      expect(D1.classifyGeoFocus(row, [pair.province]), pair.key).toBe(pair.classifier);
    }
  });

  it('follows the rubric: valid fields, mechanisms only on errors, precedence-consistent views, and added mechanisms only after their addenda', () => {
    const problems = [...record.articles.flatMap(articleProblems), ...[...inventory().values()].flatMap(pairProblems)];
    expect(problems).toEqual([]);
  });

  it('gives identical stored texts identical article-level facts', () => {
    const normal = (s: unknown) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().toLowerCase() : '');
    const texts = new Map<string, ArticleJudgement[]>();
    for (const pair of inventory().values()) {
      const row = load(pair.pools[0]!).pool.candidates.find((x) => x.id === pair.article)!.row;
      const key = `${normal(row.title)}|${normal(row.summary) || normal(row.content)}`;
      const group = texts.get(key) ?? [];
      if (!group.includes(pair.judgement)) group.push(pair.judgement);
      texts.set(key, group);
    }
    const duplicates = [...texts.values()].filter((g) => g.length > 1);
    for (const group of duplicates) {
      expect(group.map((a) => [a.scope, a.event_provinces]), group.map((a) => a.article_id.slice(0, 8)).join(' ')).toEqual(group.map(() => [group[0]!.scope, group[0]!.event_provinces]));
    }
    report.text_deduplication = { unique_article_ids: record.articles.length, unique_texts: texts.size, duplicate_text_groups: duplicates.map((g) => g.map((a) => a.article_id.slice(0, 8))) };
  });
});

describe('audit counts (this sample only)', () => {
  it('reports outcomes by classification, province and mechanism, with denominators, and the classifier-input view separately', () => {
    const pairs = [...inventory().values()];
    const eligibleOf = (p: Pair) => (RUBRIC_ELIGIBLE.has(p.classifier) ? 'eligible' : 'not_eligible');
    const errors = pairs.filter((p) => p.outcome === 'false_local' || p.outcome === 'missed_local');
    report.counts = {
      pairs: pairs.length,
      outcomes: tally(pairs.map((p) => p.outcome)),
      by_classification: groupTally(pairs, (p) => p.classifier, (p) => p.outcome),
      by_eligibility: groupTally(pairs, eligibleOf, (p) => p.outcome),
      by_province: groupTally(pairs, (p) => p.province, (p) => p.outcome),
      primary_mechanism_by_outcome: groupTally(errors, (p) => p.outcome, (p) => p.pair.mechanisms![0]!),
      contributing_mechanisms: tally(errors.flatMap((p) => p.pair.mechanisms!.slice(1))),
      eligibility_role_by_outcome: groupTally(pairs.filter((p) => RUBRIC_ELIGIBLE.has(p.classifier)), (p) => p.outcome, (p) => p.pair.eligibility_role!),
      classifier_input_view_by_eligibility: groupTally(pairs, eligibleOf, (p) => p.pair.lead_view),
      classifier_input_view_by_outcome: groupTally(pairs, (p) => p.outcome, (p) => p.pair.lead_view),
      borderline_by_outcome: groupTally(pairs.filter((p) => p.judgement.borderline), (p) => p.outcome, (p) => p.judgement.borderline!),
      reviewer_place_knowledge_by_outcome: groupTally(pairs.filter((p) => p.judgement.reviewer_place_knowledge), (p) => p.outcome, () => 'reviewer_place_knowledge'),
      flagged_ambiguity_by_outcome: groupTally(pairs.filter((p) => p.judgement.ambiguity), (p) => p.outcome, () => 'ambiguity_noted'),
      upstream_tag_unsupported: { pairs: pairs.filter((p) => p.judgement.upstream_tag_unsupported.includes(p.province)).length, by_classification: tally(pairs.filter((p) => p.judgement.upstream_tag_unsupported.includes(p.province)).map((p) => p.classifier)) },
      article_level: { articles: record.articles.length, scope: tally(record.articles.map((a) => a.scope)) },
    };
    report.errors = errors.concat(pairs.filter((p) => p.outcome === 'uncertain'))
      .sort((p, q) => p.outcome.localeCompare(q.outcome) || p.key.localeCompare(q.key))
      .map((p) => ({ article: p.article, title: p.judgement.title, province: p.province, classifier: p.classifier, outcome: p.outcome, lead_view: p.pair.lead_view, eligibility_role: p.pair.eligibility_role ?? null, mechanisms: p.pair.mechanisms ?? [], pools: p.pools, rationale: p.judgement.rationale }));
    // Pinned so FINDINGS.md cannot drift from the record.
    expect(report.counts).toMatchObject({
      pairs: 295,
      outcomes: { correct_eligible: 147, correct_ineligible: 80, false_local: 29, missed_local: 22, uncertain: 17 },
      by_eligibility: { eligible: { denominator: 190, correct_eligible: 147, false_local: 29, uncertain: 14 }, not_eligible: { denominator: 105, correct_ineligible: 80, missed_local: 22, uncertain: 3 } },
      primary_mechanism_by_outcome: { false_local: { denominator: 29, classifier_role_blind: 23, national_scope_mention: 5, alias_collision: 1 }, missed_local: { denominator: 22, missing_place_knowledge: 11, input_window_limitation: 11 } },
      eligibility_role_by_outcome: { false_local: { denominator: 29, dateline: 9, name: 7, locating: 5, affiliation: 4, comparison: 1, not_a_reference: 1, past_role: 1, quote_aside: 1 } },
    });
  });
});

describe('experimental exposure of geographic errors (synthetic orders, real assembly: possible exposure, not model behaviour)', () => {
  type Seen = { state: ItemState; chars: number };
  const measured = new Map<string, Map<string, Seen>>();

  function seen(loaded: Loaded, key: string, build: () => ReturnType<typeof variantContext>): Map<string, Seen> {
    const cacheKey = `${loaded.id}|${key}`;
    const hit = measured.get(cacheKey);
    if (hit) return hit;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const context = at(loaded.c, build);
    const m = measure(loaded.c, loaded.pool, context, at(loaded.c, () => assemble(context)));
    vi.restoreAllMocks();
    const out = new Map<string, Seen>(loaded.pool.candidates.map((x) => [x.id, { state: 'not_in_request' as ItemState, chars: 0 }]));
    for (const r of m.rendered) out.set(r.id, { state: r.state, chars: r.passage_chars ?? 0 });
    measured.set(cacheKey, out);
    return out;
  }

  const d1OrderOf = ({ c, pool }: Loaded): number[] => {
    const context = at(c, () => variantContext(pool, 'D1'));
    const rank: Record<string, number> = { local: 0, relevant: 1, out_of_area: 2 };
    return context.top_articles.map((a, i) => ({ a, i }))
      .sort((p, q) => (rank[p.a.evidence_tier ?? ''] ?? 3) - (rank[q.a.evidence_tier ?? ''] ?? 3) || (q.a.relevance_score ?? 0) - (p.a.relevance_score ?? 0) || p.i - q.i)
      .map((p) => p.i);
  };

  function ordersFor(loaded: Loaded, index: number): Record<string, number[]> {
    const d1 = d1OrderOf(loaded);
    const out: Record<string, number[]> = { d1_order: d1, reversed: [...d1].reverse(), this_article_first: [index, ...d1.filter((i) => i !== index)] };
    const topic = loaded.topic;
    if (topic) {
      const rank = (i: number) => ({ relevant: 0, partial: 1, uncertain: 2, not_relevant: 3 })[topic.get(loaded.pool.candidates[i]!.id)!.relevance];
      out.aligned = [...d1].sort((a, b) => rank(a) - rank(b) || d1.indexOf(a) - d1.indexOf(b));
    }
    return out;
  }

  function exposure(pair: Pair, poolId: string) {
    const loaded = load(poolId);
    const index = loaded.pool.candidates.findIndex((x) => x.id === pair.article);
    const d1Context = at(loaded.c, () => variantContext(loaded.pool, 'D1'));
    const d1Tier = d1Context.top_articles[index]!.evidence_tier!;
    const d1 = seen(loaded, 'D1', () => variantContext(loaded.pool, 'D1')).get(pair.article)!;
    const orders = Object.fromEntries(Object.entries(ordersFor(loaded, index)).map(([name, order]) => {
      const shared = name === 'this_article_first' ? `${name}:${index}` : name;
      const row = (arm: string, build: () => ReturnType<typeof variantContext>) => seen(loaded, `${shared}|${arm}`, build).get(pair.article)!;
      return [name, {
        current_contract: row('C', () => variantContext(loaded.pool, 'C', order)),
        unchanged_arm: row('unchanged', () => experimentalContext(loaded.pool, order, { ceiling: 'unchanged' }).context),
        eligibility_arm: row('eligibility', () => experimentalContext(loaded.pool, order, { ceiling: 'eligibility' }).context),
      }];
    })) as Record<string, Record<'current_contract' | 'unchanged_arm' | 'eligibility_arm', Seen>>;
    const promoted = RUBRIC_ELIGIBLE.has(pair.classifier) && d1Tier === 'recency';
    let eligibility = 'not_eligible_unchanged';
    if (RUBRIC_ELIGIBLE.has(pair.classifier)) eligibility = promoted ? 'gains_local_tier' : 'already_local_in_d1';
    const names = Object.keys(orders);
    const passage = (s: Seen) => s.state === 'passage';
    return {
      article: pair.article, title: pair.judgement.title, province: pair.province, pool: poolId, classifier: pair.classifier, outcome: pair.outcome,
      mechanisms: pair.pair.mechanisms ?? [], eligibility_role: pair.pair.eligibility_role ?? null,
      observed_diagnostic: Object.entries(OBSERVED_DIAGNOSTIC).find(([k]) => pair.article.startsWith(k))?.[1] ?? null,
      d1: { tier: d1Tier, ...d1 },
      already_exposed_under_d1: passage(d1),
      experiment: eligibility,
      gains_passage_under_unchanged_arm: names.filter((n) => passage(orders[n]!.unchanged_arm) && !passage(orders[n]!.current_contract)),
      gains_passage_only_under_eligibility_arm: names.filter((n) => passage(orders[n]!.eligibility_arm) && !passage(orders[n]!.unchanged_arm) && !passage(orders[n]!.current_contract)),
      gains_more_text_only_under_eligibility_arm: names.filter((n) => orders[n]!.eligibility_arm.chars > orders[n]!.unchanged_arm.chars && passage(orders[n]!.unchanged_arm)),
      loses_passage_under_either_arm: names.filter((n) => passage(orders[n]!.current_contract) && !(passage(orders[n]!.unchanged_arm) && passage(orders[n]!.eligibility_arm))),
      leaves_request_under_either_arm: names.filter((n) => orders[n]!.current_contract.state !== 'not_in_request' && [orders[n]!.unchanged_arm, orders[n]!.eligibility_arm].some((o) => o.state === 'not_in_request')),
      orders,
    };
  }

  it('measures every false-local, missed-local and uncertain-eligible pair in every pool it occurs in, including Mangaung and Kouga', () => {
    const pairs = [...inventory().values()];
    const observed = (p: Pair) => Object.keys(OBSERVED_DIAGNOSTIC).some((k) => p.article.startsWith(k));
    const target = pairs.filter((p) => p.outcome === 'false_local' || p.outcome === 'missed_local' || (p.outcome === 'uncertain' && RUBRIC_ELIGIBLE.has(p.classifier)) || observed(p));
    const rows = target.flatMap((p) => p.pools.map((poolId) => exposure(p, poolId)));
    type Row = (typeof rows)[number];
    const summarise = (subset: Row[]) => ({
      occurrences: subset.length,
      experiment: tally(subset.map((r) => r.experiment)),
      already_exposed_under_d1: subset.filter((r) => r.already_exposed_under_d1).length,
      gains_passage_under_unchanged_arm_in_some_order: subset.filter((r) => r.gains_passage_under_unchanged_arm.length > 0).length,
      gains_passage_only_under_eligibility_arm_in_some_order: subset.filter((r) => r.gains_passage_only_under_eligibility_arm.length > 0).length,
      gains_more_text_only_under_eligibility_arm_in_some_order: subset.filter((r) => r.gains_more_text_only_under_eligibility_arm.length > 0).length,
      gains_passage_by_order_unchanged_arm: tally(subset.flatMap((r) => r.gains_passage_under_unchanged_arm)),
      loses_passage_in_some_order: subset.filter((r) => r.loses_passage_under_either_arm.length > 0).length,
      leaves_request_in_some_order: subset.filter((r) => r.leaves_request_under_either_arm.length > 0).length,
    });
    report.exposure_summary = {
      false_local: summarise(rows.filter((r) => r.outcome === 'false_local')),
      false_local_by_primary_mechanism: Object.fromEntries(Object.entries(groupBy(rows.filter((r) => r.outcome === 'false_local'), (r) => r.mechanisms[0]!)).map(([k, v]) => [k, summarise(v)])),
      missed_local: summarise(rows.filter((r) => r.outcome === 'missed_local')),
      uncertain_eligible: summarise(rows.filter((r) => r.outcome === 'uncertain')),
    };
    report.exposure = rows.map(({ orders, ...rest }) => ({ ...rest, orders }));

    // Missed-local articles are not eligible: the experiment never improves their delivery under any order or arm.
    // It can worsen it: a larger local tier can push them out of the eight-article cut (reported, not asserted away).
    const standing = (o: Seen) => ({ passage: 2, without_passage: 1, not_in_request: 0, not_in_pool: 0 })[o.state] * 10_000 + o.chars;
    for (const r of rows.filter((x) => x.outcome === 'missed_local')) {
      expect(r.experiment, r.article).toBe('not_eligible_unchanged');
      for (const o of Object.values(r.orders)) {
        for (const arm of [o.unchanged_arm, o.eligibility_arm]) expect(standing(arm), `${r.article} ${r.pool}`).toBeLessThanOrEqual(standing(o.current_contract));
      }
    }
    const mangaung = rows.filter((r) => r.observed_diagnostic === 'Mangaung');
    const kouga = rows.filter((r) => r.observed_diagnostic === 'Kouga');
    expect(mangaung.map((r) => [r.province, r.outcome, r.experiment]).sort()).toEqual([
      ['free_state', 'missed_local', 'not_eligible_unchanged'], ['gauteng', 'correct_ineligible', 'not_eligible_unchanged'], ['northern_cape', 'missed_local', 'not_eligible_unchanged'],
    ]);
    expect(kouga.map((r) => [r.province, r.outcome, r.experiment, r.d1.tier, r.d1.state])).toEqual([['gauteng', 'false_local', 'already_local_in_d1', 'local', 'passage']]);
    // Mangaung keeps its Northern Cape floor passage under D1 and the current contract, and loses it under both arms in every order.
    const northernCape = mangaung.find((r) => r.province === 'northern_cape')!;
    expect(northernCape.d1.state).toBe('passage');
    expect(northernCape.loses_passage_under_either_arm).toEqual(Object.keys(northernCape.orders));
    expect(report.exposure_summary).toMatchObject({
      false_local: { occurrences: 47, experiment: { already_local_in_d1: 28, gains_local_tier: 19 }, already_exposed_under_d1: 4, gains_passage_under_unchanged_arm_in_some_order: 19, gains_passage_by_order_unchanged_arm: { reversed: 10, this_article_first: 19 } },
      missed_local: { occurrences: 32, gains_passage_under_unchanged_arm_in_some_order: 0 },
      uncertain_eligible: { occurrences: 26, experiment: { already_local_in_d1: 10, gains_local_tier: 16 }, gains_passage_under_unchanged_arm_in_some_order: 16 },
    });
  });

  it('reports what the experimental local tier would be made of in each pool, by audit outcome', () => {
    const pairs = inventory();
    const composition: Record<string, unknown> = {};
    for (const id of AUDIT_POOLS) {
      const loaded = load(id);
      const d1Context = at(loaded.c, () => variantContext(loaded.pool, 'D1'));
      const d1 = seen(loaded, 'D1', () => variantContext(loaded.pool, 'D1'));
      const eligible = loaded.pool.candidates.map((x, i) => ({ x, i, pair: pairs.get(`${x.id}|${loaded.province}`)! })).filter(({ x }) => RUBRIC_ELIGIBLE.has(x.geo_focus));
      const inD1Local = eligible.filter(({ i }) => d1Context.top_articles[i]!.evidence_tier === 'local');
      const promoted = eligible.filter(({ i }) => d1Context.top_articles[i]!.evidence_tier === 'recency');
      composition[id] = {
        d1_local_tier: { denominator: inD1Local.length, ...tally(inD1Local.map(({ pair }) => pair.outcome)) },
        d1_local_tier_delivered_a_passage: tally(inD1Local.filter(({ x }) => d1.get(x.id)!.state === 'passage').map(({ pair }) => pair.outcome)),
        promoted_by_experiment: { denominator: promoted.length, ...tally(promoted.map(({ pair }) => pair.outcome)) },
      };
    }
    report.local_tier_composition = composition;
    // The same pair can be local in one pool and promoted in another (the topic gate depends on the question), so the two sets can overlap.
    const d1LocalPairs = new Set<Pair>();
    const promotedPairs = new Set<Pair>();
    for (const id of AUDIT_POOLS) {
      const loaded = load(id);
      const d1Context = at(loaded.c, () => variantContext(loaded.pool, 'D1'));
      loaded.pool.candidates.forEach((x, i) => {
        if (!RUBRIC_ELIGIBLE.has(x.geo_focus)) return;
        const tier = d1Context.top_articles[i]!.evidence_tier;
        (tier === 'local' ? d1LocalPairs : promotedPairs).add(pairs.get(`${x.id}|${loaded.province}`)!);
      });
    }
    report.local_tier_composition_unique_pairs = {
      local_in_d1_in_some_pool: { denominator: d1LocalPairs.size, ...tally([...d1LocalPairs].map((p) => p.outcome)) },
      promoted_in_some_pool: { denominator: promotedPairs.size, ...tally([...promotedPairs].map((p) => p.outcome)) },
      promoted_non_correct_by_eligibility_role: tally([...promotedPairs].filter((p) => p.outcome !== 'correct_eligible').map((p) => `${p.outcome}:${p.pair.eligibility_role}`)),
      overlap: [...promotedPairs].filter((p) => d1LocalPairs.has(p)).map((p) => p.key),
    };
    expect(report.local_tier_composition_unique_pairs).toMatchObject({
      local_in_d1_in_some_pool: { denominator: 141, correct_eligible: 116, false_local: 19, uncertain: 6 },
      promoted_in_some_pool: { denominator: 59, correct_eligible: 35, false_local: 13, uncertain: 11 },
    });
    writeJson(pathIn(DIR, 'audit-report.json'), {
      status: 'OFFLINE GEOGRAPHY AUDIT — one reviewer\'s proposed judgements on stored frozen text; synthetic rank orders through the real assembly. Counts describe these pools only, not production accuracy. Exposure is possible exposure under synthetic orders, not Cohere behaviour.',
      audit: 'geography-audit-v1', experiment: 'geo-eligible-ranking-v1',
      judgements_sha256: fileSha(pathIn(DIR, 'judgements.json')), rubric_sha256: fileSha(pathIn(DIR, 'RUBRIC.md')),
      ...report,
    });
  });
});
