import { afterEach, describe, expect, it, vi } from 'vitest';
import * as D1 from '@/lib/ai/agent-context';
import { tagProvinces } from '@/lib/geo/tagger';
import type { Case } from '../../../src/cases';
import { pathIn, readJson, writeJson } from '../../../src/io';
import { fallbackKeywords } from '../../../src/pools';
import { variantContext } from '../../../src/ranking';
import { AUDIT_DIR, AUDIT_POOLS, auditedPairs, loadAuditedPool, RUBRIC_ELIGIBLE, type AuditedPair } from '../../../src/experiments/audited-pools';

// RECONCILIATION of geography-audit-v1's tables. Recomputed here from the saved
// judgements and frozen pools through a separate loader, then compared with the
// audit's generated report. Judgements are read, never changed. Output goes to
// reconciliation.json; audit-report.json is not rewritten by this file.

afterEach(() => { vi.useRealTimers(); });

type Report = {
  counts: { outcomes: Record<string, number>; upstream_tag_unsupported: { pairs: number } };
  exposure_summary: { false_local: { occurrences: number; experiment: Record<string, number> }; uncertain_eligible: { occurrences: number; experiment: Record<string, number> } };
  local_tier_composition_unique_pairs: { local_in_d1_in_some_pool: Record<string, number>; promoted_in_some_pool: Record<string, number>; overlap: string[] };
};

const at = <T>(c: Case, fn: () => T): T => { vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc)); try { return fn(); } finally { vi.useRealTimers(); } };
const tally = (items: string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const item of [...items].sort()) out[item] = (out[item] ?? 0) + 1;
  return out;
};

const audit = readJson<Report>(pathIn(AUDIT_DIR, 'audit-report.json'));
const out: Record<string, unknown> = {};

/** D1 tier of every eligible pair occurrence, with the two inputs that decide it once geography qualifies. */
function eligibleOccurrences() {
  const pairs = auditedPairs();
  const rows: Array<{ pair: AuditedPair; pool: string; tier: string; question_relevant: boolean; overlap_score: number }> = [];
  for (const id of AUDIT_POOLS) {
    const { c, pool, province } = loadAuditedPool(id);
    const context = at(c, () => variantContext(pool, 'D1'));
    const terms = D1.buildRelevanceTerms(fallbackKeywords(pool.question), pool.question);
    const intent = D1.asksAboutLocalGovernment(pool.question);
    pool.candidates.forEach((x, i) => {
      if (!RUBRIC_ELIGIBLE.has(x.geo_focus)) return;
      rows.push({ pair: pairs.get(`${x.id}|${province}`)!, pool: id, tier: context.top_articles[i]!.evidence_tier!, question_relevant: x.question_relevant, overlap_score: D1.scoreQuestionRelevance(x.row, terms, intent) });
    });
  }
  return rows;
}

describe('reconciling the audit tables', () => {
  it('the 29 false-local pairs are the union of 19 local-under-D1 and 13 promoted pairs, which share 3; the same identity holds for every eligible outcome', () => {
    const rows = eligibleOccurrences();
    const pairsWhere = (outcome: string, tier: string) => new Set(rows.filter((r) => r.pair.outcome === outcome && r.tier === tier).map((r) => r.pair.key));
    const identity: Record<string, Record<string, number>> = {};
    for (const outcome of ['correct_eligible', 'false_local', 'uncertain']) {
      const local = pairsWhere(outcome, 'local');
      const promoted = pairsWhere(outcome, 'recency');
      const both = [...local].filter((k) => promoted.has(k));
      identity[outcome] = { local_in_d1_in_some_pool: local.size, promoted_in_some_pool: promoted.size, both: both.length, union: new Set([...local, ...promoted]).size, only_promoted_never_local: promoted.size - both.length };
    }
    expect(identity).toEqual({
      correct_eligible: { local_in_d1_in_some_pool: 116, promoted_in_some_pool: 35, both: 4, union: 147, only_promoted_never_local: 31 },
      false_local: { local_in_d1_in_some_pool: 19, promoted_in_some_pool: 13, both: 3, union: 29, only_promoted_never_local: 10 },
      uncertain: { local_in_d1_in_some_pool: 6, promoted_in_some_pool: 11, both: 3, union: 14, only_promoted_never_local: 8 },
    });
    // An eligible article is never out_of_area, so local and promoted cover every eligible pair.
    expect(rows.every((r) => r.tier === 'local' || r.tier === 'recency')).toBe(true);
    // The audit's generated tables agree with this independent recomputation.
    expect(audit.counts.outcomes).toMatchObject({ correct_eligible: 147, false_local: 29, uncertain: 17 });
    expect(audit.local_tier_composition_unique_pairs.local_in_d1_in_some_pool).toMatchObject({ denominator: 141, false_local: 19, uncertain: 6, correct_eligible: 116 });
    expect(audit.local_tier_composition_unique_pairs.promoted_in_some_pool).toMatchObject({ denominator: 59, false_local: 13, uncertain: 11, correct_eligible: 35 });
    expect(audit.local_tier_composition_unique_pairs.overlap).toHaveLength(10);

    // Per pool occurrence: the exposure table counts a pair once per pool it occurs in.
    const fl = rows.filter((r) => r.pair.outcome === 'false_local');
    expect({ occurrences: fl.length, local: fl.filter((r) => r.tier === 'local').length, recency: fl.filter((r) => r.tier === 'recency').length }).toEqual({ occurrences: 47, local: 28, recency: 19 });
    expect(audit.exposure_summary.false_local).toMatchObject({ occurrences: 47, experiment: { already_local_in_d1: 28, gains_local_tier: 19 } });
    const uncertainEligible = rows.filter((r) => r.pair.outcome === 'uncertain');
    expect(audit.exposure_summary.uncertain_eligible).toMatchObject({ occurrences: uncertainEligible.length, experiment: { already_local_in_d1: uncertainEligible.filter((r) => r.tier === 'local').length, gains_local_tier: uncertainEligible.filter((r) => r.tier === 'recency').length } });

    const overlap = fl.filter((r) => fl.some((o) => o.pair.key === r.pair.key && o.tier !== r.tier));
    out.identity = identity;
    out.false_local_pairs_in_both_sets = [...new Set(overlap.map((r) => r.pair.key))].sort().map((key) => ({
      pair: key, title: overlap.find((r) => r.pair.key === key)!.pair.judgement.title,
      pools: overlap.filter((r) => r.pair.key === key).map((r) => ({ pool: r.pool, question: loadAuditedPool(r.pool).pool.question, tier: r.tier, question_relevant: r.question_relevant, overlap_score: r.overlap_score })),
    }));
    expect(out.false_local_pairs_in_both_sets).toHaveLength(3);
  });

  it('separates unsupported upstream tags from classification errors: the tag admits an article to the pool; only the lead decides eligibility', () => {
    const pairs = [...auditedPairs().values()];
    const rows: Array<{ tag_unsupported: boolean; eligible: boolean; outcome: string }> = pairs.map((p) => ({ tag_unsupported: p.judgement.upstream_tag_unsupported.includes(p.province), eligible: RUBRIC_ELIGIBLE.has(p.classifier), outcome: p.outcome }));
    const crossTab = tally(rows.map((r) => `${r.tag_unsupported ? 'tag_unsupported' : 'tag_supported'}|${r.eligible ? 'eligible' : 'not_eligible'}|${r.outcome}`));
    expect(crossTab).toEqual({
      'tag_supported|eligible|correct_eligible': 147, 'tag_supported|eligible|false_local': 12, 'tag_supported|eligible|uncertain': 13,
      'tag_supported|not_eligible|correct_ineligible': 51, 'tag_supported|not_eligible|missed_local': 22, 'tag_supported|not_eligible|uncertain': 3,
      'tag_unsupported|eligible|false_local': 17, 'tag_unsupported|eligible|uncertain': 1, 'tag_unsupported|not_eligible|correct_ineligible': 29,
    });
    expect(audit.counts.upstream_tag_unsupported.pairs).toBe(47);

    // Retrieval: every audited pair's stored row carries its province tag — the province filter admitted it on that tag alone.
    const byPool = new Map(AUDIT_POOLS.map((id) => [id, loadAuditedPool(id)]));
    const rowOf = (p: AuditedPair) => byPool.get(p.pools[0]!)!.pool.candidates.find((x) => x.id === p.article)!.row;
    expect(pairs.filter((p) => !(rowOf(p).province_tags ?? []).includes(p.province))).toEqual([]);

    // Eligibility: test-only copies with the tag removed. An eligible article stays eligible (the lead decides);
    // an incidental article becomes none (the tag only separated incidental from none). Neither becomes local.
    const flips = tally(pairs.map((p) => {
      const row = rowOf(p);
      const untagged = { ...row, province_tags: (row.province_tags ?? []).filter((t) => t !== p.province) };
      return `${p.classifier}->${D1.classifyGeoFocus(untagged, [p.province])}`;
    }));
    expect(flips).toEqual({ 'incidental->none': 105, 'primary->primary': 165, 'shared->shared': 25 });

    // How the stored tags relate to the ingestion tagger (title + content) today: reported, not asserted.
    const reproduced = pairs.filter((p) => { const r = rowOf(p); return tagProvinces(`${r.title ?? ''} ${r.content ?? ''}`).includes(p.province); }).length;
    out.upstream_tags = { cross_tab: crossTab, tag_removed_classification: flips, pairs_whose_tag_the_current_tagger_reproduces_from_title_and_content: { reproduced, of: pairs.length } };
    writeJson(pathIn(AUDIT_DIR, 'reconciliation.json'), {
      status: 'RECONCILIATION of geography-audit-v1 tables — recomputed from the saved judgements and frozen pools; no judgement or audit result changed',
      ...out,
    });
  });
});
