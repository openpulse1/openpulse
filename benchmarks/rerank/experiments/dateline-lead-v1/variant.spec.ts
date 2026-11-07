import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as D1 from '@/lib/ai/agent-context';
import { tagProvinces } from '@/lib/geo/tagger';
import type { Case } from '../../src/cases';
import { loadVerifiedPool, pathIn, readJson, writeJson, type Manifest } from '../../src/io';
import { assemble, measure, type ItemState } from '../../src/metrics';
import type { FrozenPool } from '../../src/pools';
import { variantContext } from '../../src/ranking';
import { readCapture } from '../../src/prospective/cases';
import { experimentalContext, type CeilingPolicy } from '../../src/experiments/geo-eligible-v1';
import { AUDIT_POOLS, auditedPairs, loadAuditedPool, PROSPECTIVE_POOLS, RUBRIC_ELIGIBLE, type AuditedPair, type LoadedPool } from '../../src/experiments/audited-pools';
import { datelineLeadFocus, findDatelines, LEAD_BODY_CHARS, leadParts, MAX_CAPTION_CHARS, withDatelineVariant, type AmbiguousReason } from '../../src/experiments/dateline-lead-v1';

// VARIANT dateline-lead-v1 — OFFLINE EVALUATION. Synthetic format examples are
// labelled SYNTHETIC; frozen examples are OBSERVED cases already seen in the
// geography audit, so nothing here is blind evidence. Assembly is real; rank
// orders are the existing synthetic orders; no model or network is called.
// Results go to variant-report.json; the audit's files are read, never written.

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

type Row = Parameters<typeof D1.classifyGeoFocus>[0];
const DIR = 'experiments/dateline-lead-v1';
const PROVINCES = ['eastern_cape', 'free_state', 'gauteng', 'kwazulu_natal', 'limpopo', 'mpumalanga', 'northern_cape', 'north_west', 'western_cape'];
const BYLINE = 'Reporter Name Sat, 09/12/2026 - 13:10 ';
const report: Record<string, unknown> = {};
const syn = (content: string, tags: string[], title = 'A headline naming no place'): Row => ({ title, content, summary: null, province_tags: tags });
const at = <T>(c: Case, fn: () => T): T => { vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc)); try { return fn(); } finally { vi.useRealTimers(); } };
const tally = (items: string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const item of [...items].sort()) out[item] = (out[item] ?? 0) + 1;
  return out;
};

/** Every distinct frozen row: both snapshot corpora, all 16 benchmark pools, the eight prospective pools and the prospective capture corpus. */
function allFrozenRows(): Row[] {
  const rows = new Map<string, Row>();
  for (const file of ['frozen/wc-2026-09-11.json', 'frozen/gauteng-2026-09-11.json']) for (const r of readJson<{ rows: Array<Row & { id: string }> }>(pathIn(file)).rows) rows.set(r.id, r);
  const manifest = readJson<Manifest>(pathIn('frozen/manifest.json'));
  for (const id of Object.keys(manifest.pools_sha256)) for (const x of loadVerifiedPool<FrozenPool>(id, manifest).candidates) rows.set(x.id, x.row);
  for (const id of PROSPECTIVE_POOLS) for (const x of loadAuditedPool(id).pool.candidates) rows.set(x.id, x.row);
  for (const side of Object.values(readCapture().provinces)) for (const r of side.rows) if (!rows.has(r.id)) rows.set(r.id, r as unknown as Row);
  return [...rows.values()];
}

describe('the replica and the boundary', () => {
  it('without a recognised dateline the variant is the production classifier: every frozen row × every province (and none), plus cleaning edge cases', () => {
    const rows = allFrozenRows();
    const edges: Row[] = [
      { title: null, content: `${'x'.repeat(396)} Pretoria and more`, summary: '   ', province_tags: ['gauteng'] },
      { title: 'T', content: `<p>${'y'.repeat(390)}</p>&nbsp;Johannesburg`, summary: '<br/>', province_tags: [] },
      { title: 'T', content: 'z'.repeat(5_000), summary: `\n\n Durban\tstory ${'w'.repeat(3_300)}`, province_tags: ['kwazulu_natal'] },
    ];
    let checked = 0;
    for (const row of [...rows, ...edges]) {
      for (const queried of [[], ...PROVINCES.map((p) => [p])]) {
        const result = datelineLeadFocus(row, queried);
        expect(result.baseline_focus, `${String(row.title)} ${queried}`).toBe(D1.classifyGeoFocus(row, queried));
        if (!result.findings.recognised?.place_has_gazetteer_alias) expect(result.focus).toBe(result.baseline_focus);
        checked += 1;
      }
    }
    expect(rows.length).toBeGreaterThanOrEqual(331);
    report.replica = { frozen_rows: rows.length, classifications_checked: checked };
  });

  it('never alters a stored row, title or tag, and blanks a dateline without moving any offset or admitting text beyond the window (SYNTHETIC)', () => {
    const filler = 'a'.repeat(LEAD_BODY_CHARS - BYLINE.length - 'JOHANNESBURG - W'.length);
    const row = syn(`${BYLINE}JOHANNESBURG - W${filler} Pretoria officials said`, ['gauteng']);
    const frozen = JSON.stringify(row);
    const { body } = leadParts(row);
    expect(body).toHaveLength(LEAD_BODY_CHARS);
    expect(D1.classifyGeoFocus(row, ['gauteng'])).toBe('primary');
    const result = datelineLeadFocus(row, ['gauteng']);
    expect(result.focus).toBe('incidental');
    expect(result.lead_provinces_after).toEqual([]);
    expect(JSON.stringify(row)).toBe(frozen);
    // A genuine mention just inside the window survives; one just outside is still excluded.
    const inside = syn(`${BYLINE}JOHANNESBURG - W${'a'.repeat(filler.length - 12)} Pretoria said`, ['gauteng']);
    expect(datelineLeadFocus(inside, ['gauteng']).focus).toBe('primary');
    const straddling = syn(`${BYLINE}JOHANNESBURG - W${'a'.repeat(filler.length - 4)} Pretoria said`, ['gauteng']);
    expect(datelineLeadFocus(straddling, ['gauteng']).focus).toBe('incidental');
  });

  it('the module\'s code names no publisher, article id, place or question wording', () => {
    const code = readFileSync(pathIn('src/experiments/dateline-lead-v1.ts'), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l)).join('\n');
    expect(code).not.toMatch(/\b[0-9a-f]{8}\b/);
    for (const word of ['eNCA', 'SABC', 'Citizen', 'TimesLive', 'News24', 'Reuters', 'Johannesburg', 'Pretoria', 'Cape Town', 'Durban', 'Gauteng', 'local government', 'today', 'Kouga']) {
      expect(code.toLowerCase(), word).not.toContain(word.toLowerCase());
    }
  });
});

describe('grammar — SYNTHETIC coverage', () => {
  it.each([
    ['hyphen, immediately after the byline', `${BYLINE}JOHANNESBURG - When residents met the minister`, 'JOHANNESBURG', '-', 0],
    ['en dash', `${BYLINE}JOHANNESBURG – When residents met the minister`, 'JOHANNESBURG', '–', 0],
    ['em dash', `${BYLINE}JOHANNESBURG — When residents met the minister`, 'JOHANNESBURG', '—', 0],
    ['after a short photo caption', `${BYLINE}A person named in a photo caption PRETORIA - An escapee was re-arrested`, 'PRETORIA', '-', 34],
    ['after a caption of exactly the maximum length', `${BYLINE}${'c'.repeat(MAX_CAPTION_CHARS - 1)} PRETORIA - An escapee was re-arrested`, 'PRETORIA', '-', MAX_CAPTION_CHARS],
    ['two-word place', `${BYLINE}CAPE TOWN - A committee asked for more time`, 'CAPE TOWN', '-', 0],
    ['hyphenated place', `${BYLINE}KWAZULU-NATAL - Officials confirmed the figures`, 'KWAZULU-NATAL', '-', 0],
    ['next character a digit', `${BYLINE}JOHANNESBURG - 1,787 firearms were destroyed`, 'JOHANNESBURG', '-', 0],
    ['next character an opening quotation mark', `${BYLINE}DURBAN - “We will not move,” residents said`, 'DURBAN', '-', 0],
  ])('recognised: %s', (_name, content, place, dash, caption) => {
    const province = tagProvinces(place)[0]!;
    const row = syn(content, [province]);
    const result = datelineLeadFocus(row, [province]);
    expect(result.findings.recognised).toMatchObject({ place, dash, caption_chars: caption, place_has_gazetteer_alias: true });
    expect([D1.classifyGeoFocus(row, [province]), result.focus]).toEqual(['primary', 'incidental']);
  });

  it('recognised but harmless: a non-gazetteer place changes nothing', () => {
    const row = syn(`${BYLINE}MADRID - A race was held in Gauteng this weekend`, ['gauteng']);
    const result = datelineLeadFocus(row, ['gauteng']);
    expect(result.findings.recognised).toMatchObject({ place: 'MADRID', place_has_gazetteer_alias: false });
    expect(result.focus).toBe(D1.classifyGeoFocus(row, ['gauteng']));
  });

  it.each([
    ['a bar label', 'WATCH | CAPE TOWN residents describe the flooding', 'western_cape'],
    ['a live label', `${BYLINE}LIVE | Johannesburg council sitting`, 'gauteng'],
    ['a breaking-news label', 'BREAKING NEWS | Johannesburg mayor elected', 'gauteng'],
    ['a colon label', 'READ: Durban council approves budget', 'kwazulu_natal'],
    ['a dash followed by a lower-case word', `${BYLINE}CAPE TOWN - based firms report growth`, 'western_cape'],
    ['an upper-case sentence without a dash', `${BYLINE}CAPE TOWN IS COUNTING THE COST`, 'western_cape'],
    ['fewer than three letters', `${BYLINE}SA - The country's figures, Pretoria said`, 'gauteng'],
  ])('not a dateline, not reported, classification unchanged: %s', (_name, content, province) => {
    const row = syn(content, [province]);
    const result = datelineLeadFocus(row, [province]);
    expect(result.findings).toEqual({ recognised: null, ambiguous: [] });
    expect(result.focus).toBe(D1.classifyGeoFocus(row, [province]));
  });

  const nearEdge = LEAD_BODY_CHARS - BYLINE.length - 'JOHANNESBURG'.length;
  it.each<[string, string, AmbiguousReason]>([
    ['a place at the start of the body (no byline)', 'JOHANNESBURG - Police said the suspect was arrested', 'no_byline_anchor'],
    ['mid-body without a byline', 'The court heard evidence. PRETORIA - Police said more arrests would follow', 'no_byline_anchor'],
    ['a caption over the maximum', `${BYLINE}${'c'.repeat(MAX_CAPTION_CHARS)} JOHANNESBURG - Police said`, 'caption_too_long'],
    ['a four-word upper-case run', `${BYLINE}THE CITY OF JOHANNESBURG - Police said`, 'run_too_long'],
    ['an unspaced dash', `${BYLINE}JOHANNESBURG-Police said`, 'unsupported_separator'],
    ['a half-spaced dash', `${BYLINE}JOHANNESBURG -Police said`, 'unsupported_separator'],
    ['a double dash', `${BYLINE}JOHANNESBURG -- Police said`, 'unsupported_separator'],
    ['a comma and date', `${BYLINE}JOHANNESBURG, 12 September - Police said`, 'unsupported_separator'],
    ['a colon', `${BYLINE}JOHANNESBURG: Police said`, 'unsupported_separator'],
    ['an agency in parentheses', `${BYLINE}JOHANNESBURG (Agency) - Police said`, 'unsupported_separator'],
    ['mixed case', `${BYLINE}Johannesburg - Police said`, 'mixed_case_after_byline'],
  ])('ambiguous, reported, classification unchanged: %s', (_name, content, reason) => {
    const row = syn(content, ['gauteng']);
    const result = datelineLeadFocus(row, ['gauteng']);
    expect(result.findings.recognised).toBeNull();
    expect(result.findings.ambiguous.map((a) => a.reason)).toContain(reason);
    expect(result.focus).toBe(D1.classifyGeoFocus(row, ['gauteng']));
  });

  it('a second dateline after the same byline is reported, and only the first is blanked', () => {
    const row = syn(`${BYLINE}DURBAN - Police said. JOHANNESBURG - Officials said`, ['gauteng', 'kwazulu_natal']);
    const result = datelineLeadFocus(row, ['gauteng']);
    expect(result.findings.recognised).toMatchObject({ place: 'DURBAN' });
    expect(result.findings.ambiguous.map((a) => a.reason)).toEqual(['not_first_after_byline']);
    expect([D1.classifyGeoFocus(row, ['gauteng']), result.focus]).toEqual(['shared', 'primary']);
  });

  it('ambiguous, reported, classification unchanged: a place cut by the 400-character window before its separator', () => {
    const row = syn(`${'p'.repeat(nearEdge - 1)} ${BYLINE}JOHANNESBURG - Police said`, ['gauteng']);
    const { body } = leadParts(row);
    expect(body.endsWith('JOHANNESBURG')).toBe(true);
    const result = datelineLeadFocus(row, ['gauteng']);
    expect(result.findings.recognised).toBeNull();
    expect(result.findings.ambiguous.map((a) => a.reason)).toEqual(['cut_by_window']);
    expect(result.focus).toBe(D1.classifyGeoFocus(row, ['gauteng']));
  });

  it('genuine mentions survive: in the title, later in the body, and for another province', () => {
    const title = syn(`${BYLINE}JOHANNESBURG - Residents queued for water`, ['gauteng'], 'Joburg residents queue for water');
    expect([D1.classifyGeoFocus(title, ['gauteng']), datelineLeadFocus(title, ['gauteng']).focus]).toEqual(['primary', 'primary']);
    const body = syn(`${BYLINE}JOHANNESBURG - Gauteng police confirmed the arrests`, ['gauteng']);
    expect(datelineLeadFocus(body, ['gauteng']).focus).toBe('primary');
    const other = syn(`${BYLINE}CAPE TOWN - Gauteng officials presented the plan`, ['gauteng', 'western_cape']);
    expect([D1.classifyGeoFocus(other, ['gauteng']), datelineLeadFocus(other, ['gauteng']).focus]).toEqual(['shared', 'primary']);
    const incidental = syn(`${BYLINE}DURBAN - A story about the harbour`, ['gauteng', 'kwazulu_natal']);
    expect([D1.classifyGeoFocus(incidental, ['gauteng']), datelineLeadFocus(incidental, ['gauteng']).focus]).toEqual(['incidental', 'incidental']);
  });
});

describe('observed frozen cases (OBSERVED in geography-audit-v1 — not blind)', () => {
  const pairs = () => auditedPairs();
  const rowOf = (p: AuditedPair): Row => loadAuditedPool(p.pools[0]!).pool.candidates.find((x) => x.id === p.article)!.row;
  const focusOf = (key: string) => { const p = pairs().get([...pairs().keys()].find((k) => k.startsWith(key))!)!; return { p, result: datelineLeadFocus(rowOf(p), [p.province]) }; };
  const summary = (key: string) => { const { p, result } = focusOf(key); return [key, p.classifier, result.focus, result.findings.recognised?.place ?? null]; };

  it('dateline-only false local: every one loses eligibility', () => {
    expect(['0b678220', '1d3169f0', '9da49cd2', 'b1736286', 'e545c30f-7fe4-4d17-ab35-53f9c0395e86|gauteng', '904c275c', '8b013e54', 'bbd64a10', 'b859d535'].map(summary)).toEqual([
      ['0b678220', 'primary', 'incidental', 'JOHANNESBURG'], ['1d3169f0', 'primary', 'incidental', 'PRETORIA'], ['9da49cd2', 'primary', 'incidental', 'JOHANNESBURG'],
      ['b1736286', 'primary', 'incidental', 'JOHANNESBURG'], ['e545c30f-7fe4-4d17-ab35-53f9c0395e86|gauteng', 'primary', 'incidental', 'JOHANNESBURG'],
      ['904c275c', 'shared', 'incidental', 'JOHANNESBURG'], ['8b013e54', 'shared', 'incidental', 'JOHANNESBURG'], ['bbd64a10', 'shared', 'incidental', 'PRETORIA'],
      ['b859d535', 'primary', 'incidental', 'CAPE TOWN'],
    ]);
  });

  it('dateline plus a genuine local mention, including after a caption and in the title: unchanged', () => {
    const cases = ['a1a59639', 'fcf258a5', '797ffdbd', '26711957', '04b66424', 'db8fde46', '8570282b', '37ad03f3', '255c1a6f', '94eacac2'].map(summary);
    expect(cases.every(([, before, after, place]) => before === after && RUBRIC_ELIGIBLE.has(after!) && place !== null), JSON.stringify(cases)).toBe(true);
    // 8570282b and 37ad03f3 also name the province in the title.
    for (const key of ['8570282b', '37ad03f3']) expect(tagProvinces(rowOf(focusOf(key).p).title ?? '')).toContain('gauteng');
  });

  it('non-gazetteer datelines are recognised and change nothing; the alias collision in 38aced26 is not addressed', () => {
    expect(['33da3b60', '3104600e', '38aced26', 'b8b43c09'].map(summary)).toEqual([
      ['33da3b60', 'primary', 'primary', 'UPHONGOLO'], ['3104600e', 'primary', 'primary', 'THOHOYANDOU'],
      ['38aced26', 'shared', 'shared', 'PHILIPSTOWN'], ['b8b43c09', 'incidental', 'incidental', 'MADRID'],
    ]);
  });

  it('previously incidental articles never change, with or without a dateline', () => {
    expect(['7fb7a71d', '961e60c3', 'f64b4a23', 'e545c30f-7fe4-4d17-ab35-53f9c0395e86|eastern_cape'].map(summary).map(([k, b, a]) => [k, b, a])).toEqual([
      ['7fb7a71d', 'incidental', 'incidental'], ['961e60c3', 'incidental', 'incidental'], ['f64b4a23', 'incidental', 'incidental'],
      ['e545c30f-7fe4-4d17-ab35-53f9c0395e86|eastern_cape', 'incidental', 'incidental'],
    ]);
    const incidental = [...pairs().values()].filter((p) => p.classifier === 'incidental');
    expect(incidental).toHaveLength(105);
    expect(incidental.filter((p) => datelineLeadFocus(rowOf(p), [p.province]).focus !== 'incidental')).toEqual([]);
  });

  it('the four uncertain dateline-only cases lose eligibility — an unverified change, not an accuracy improvement', () => {
    expect(['56d0f0a3', '5fab76e3', 'c3e48509', 'c56fa823'].map((k) => [...summary(k), focusOf(k).p.outcome])).toEqual([
      ['56d0f0a3', 'primary', 'incidental', 'PRETORIA', 'uncertain'], ['5fab76e3', 'primary', 'incidental', 'PRETORIA', 'uncertain'],
      ['c3e48509', 'primary', 'incidental', 'JOHANNESBURG', 'uncertain'], ['c56fa823', 'primary', 'incidental', 'PRETORIA', 'uncertain'],
    ]);
  });
});

describe('complete effect on the 295 audited pairs (OBSERVED; synthetic orders through real assembly)', () => {
  type Seen = { tier: string; state: ItemState; chars: number };
  type Snapshot = Map<string, Seen> & { tokens?: number; selection?: Array<{ id: string; excerpt_state: string; excerpt_chars: number }> };
  const standing = (s: Seen) => ({ passage: 2, without_passage: 1, not_in_request: 0, not_in_pool: 0 })[s.state] * 10_000 + s.chars;
  const certainty = (p: AuditedPair) => {
    if (p.outcome === 'false_local') return 'supported_correction: judged false local with certainty';
    if (p.outcome === 'uncertain') return 'unverified_removal: stored text cannot locate the event; not an accuracy improvement';
    if (p.outcome === 'correct_eligible') return 'regression: supported local reporting loses eligibility';
    return `other: ${p.outcome}`;
  };

  function snapshot(loaded: LoadedPool, pool: FrozenPool, build: (p: FrozenPool) => ReturnType<typeof variantContext>): Snapshot {
    const selections: Array<{ articles: Array<{ id: string; excerpt_state: string; excerpt_chars: number }> }> = [];
    vi.spyOn(console, 'log').mockImplementation((label: unknown, payload: unknown) => { if (label === '[agent-prompt] excerpt selection') selections.push(payload as (typeof selections)[number]); });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const context = at(loaded.c, () => build(pool));
    const m = measure(loaded.c, pool, context, at(loaded.c, () => assemble(context)));
    vi.restoreAllMocks();
    const out: Snapshot = new Map(pool.candidates.map((x, i) => [x.id, { tier: context.top_articles[i]!.evidence_tier ?? 'unknown', state: 'not_in_request' as ItemState, chars: 0 }]));
    for (const r of m.rendered) { const seen = out.get(r.id); if (seen) out.set(r.id, { ...seen, state: r.state, chars: r.passage_chars ?? 0 }); }
    out.tokens = m.prompt_estimated_tokens;
    out.selection = (selections.at(-1)?.articles ?? []).map((a) => ({ id: a.id.slice(0, 8), excerpt_state: a.excerpt_state, excerpt_chars: a.excerpt_chars }));
    return out;
  }

  /** The existing synthetic orders, built once from the unmodified pool so the same order is scored before and after. */
  function orders(loaded: LoadedPool, changed: number[]): Record<string, number[]> {
    const d1 = at(loaded.c, () => variantContext(loaded.pool, 'D1'));
    const rank: Record<string, number> = { local: 0, relevant: 1, out_of_area: 2 };
    const base = d1.top_articles.map((a, i) => ({ a, i }))
      .sort((p, q) => (rank[p.a.evidence_tier ?? ''] ?? 3) - (rank[q.a.evidence_tier ?? ''] ?? 3) || (q.a.relevance_score ?? 0) - (p.a.relevance_score ?? 0) || p.i - q.i)
      .map((p) => p.i);
    const eligible = (i: number) => RUBRIC_ELIGIBLE.has(loaded.pool.candidates[i]!.geo_focus);
    const out: Record<string, number[]> = { d1_order: base, reversed: [...base].reverse(), ineligible_first: [...base.filter((i) => !eligible(i)), ...base.filter(eligible)] };
    const topic = loaded.topic;
    if (topic) {
      const r = (i: number) => ({ relevant: 0, partial: 1, uncertain: 2, not_relevant: 3 })[topic.get(loaded.pool.candidates[i]!.id)!.relevance];
      out.aligned = [...base].sort((a, b) => r(a) - r(b) || base.indexOf(a) - base.indexOf(b));
    }
    for (const i of changed) out[`changed_article_first:${loaded.pool.candidates[i]!.id.slice(0, 8)}`] = [i, ...base.filter((k) => k !== i)];
    return out;
  }

  const contracts: Record<string, (order: number[]) => (p: FrozenPool) => ReturnType<typeof variantContext>> = {
    current_contract_C: (order) => (p) => variantContext(p, 'C', order),
    experiment_unchanged_arm: (order) => (p) => experimentalContext(p, order, { ceiling: 'unchanged' as CeilingPolicy }).context,
    experiment_eligibility_arm: (order) => (p) => experimentalContext(p, order, { ceiling: 'eligibility' as CeilingPolicy }).context,
  };

  it('changes exactly the 13 dateline-only pairs: 9 supported corrections, 4 unverified removals, 0 regressions; no ambiguous format occurs in the audited articles', () => {
    const changes: Array<Record<string, unknown>> = [];
    const ambiguous: Array<Record<string, unknown>> = [];
    for (const p of auditedPairs().values()) {
      const row = loadAuditedPool(p.pools[0]!).pool.candidates.find((x) => x.id === p.article)!.row;
      const result = datelineLeadFocus(row, [p.province]);
      for (const a of result.findings.ambiguous) ambiguous.push({ pair: p.key, ...a });
      if (result.focus === p.classifier) continue;
      const { body } = leadParts(row);
      const d = result.findings.recognised!;
      changes.push({
        pair: p.key, title: p.judgement.title, before: p.classifier, after: result.focus,
        eligibility_before: RUBRIC_ELIGIBLE.has(p.classifier), eligibility_after: RUBRIC_ELIGIBLE.has(result.focus),
        evidence: { dateline: body.slice(Math.max(0, d.start - 40), d.end + 30), place: d.place, dash: d.dash, caption_chars: d.caption_chars, lead_provinces_before: result.lead_provinces_before, lead_provinces_after: result.lead_provinces_after },
        audit: { outcome: p.outcome, judgement: certainty(p), eligibility_role: p.pair.eligibility_role, rationale: p.judgement.rationale, pools: p.pools },
      });
    }
    const category = tally(changes.map((c) => String((c.audit as { judgement: string }).judgement.split(':')[0])));
    expect(category).toEqual({ supported_correction: 9, unverified_removal: 4 });
    expect(changes.every((c) => c.eligibility_before === true && c.eligibility_after === false)).toBe(true);
    expect(ambiguous).toEqual([]);
    const corpusAmbiguous = allFrozenRows().flatMap((r) => findDatelines(leadParts(r).body).ambiguous.map((a) => ({ title: r.title, ...a })));
    report.classification_changes = changes;
    report.classification_change_summary = { pairs_changed: changes.length, of_audited_pairs: auditedPairs().size, by_category: category, caption_anchored: changes.filter((c) => (c.evidence as { caption_chars: number }).caption_chars > 0).map((c) => c.pair) };
    report.ambiguous_formats = { audited_pairs: ambiguous, all_frozen_rows: corpusAmbiguous };
  });

  type Measurements = Record<string, { before: Snapshot; after: Snapshot }>;
  type Diff = { key: string; before: Seen; after: Seen };
  type Totals = Record<string, { passages: number; chars: number }>;
  type Collected = {
    changedRows: Array<Record<string, unknown>>; otherRows: Array<Record<string, unknown>>;
    byMeasurement: Array<{ pool: string; measurement: string; tokens_before?: number; tokens_after?: number; passages_by_outcome_before: Totals; passages_by_outcome_after: Totals }>;
    selectionEvidence: Map<string, { tokens_before?: number; tokens_after?: number; selection_before?: unknown; selection_after?: unknown }>;
  };

  /** D1 in its own order, then every contract under every synthetic order, each before and after the variant. */
  function measurePool(loaded: LoadedPool, variantPool: FrozenPool, changed: number[]): Measurements {
    const measurements: Measurements = { D1: { before: snapshot(loaded, loaded.pool, (p) => variantContext(p, 'D1')), after: snapshot(loaded, variantPool, (p) => variantContext(p, 'D1')) } };
    for (const [name, order] of Object.entries(orders(loaded, changed))) {
      for (const [contract, build] of Object.entries(contracts)) {
        measurements[`${contract}|${name}`] = { before: snapshot(loaded, loaded.pool, build(order)), after: snapshot(loaded, variantPool, build(order)) };
      }
    }
    return measurements;
  }

  function passageTotals(snap: Snapshot, outcomeOf: (articleId: string) => string): Totals {
    const out: Totals = {};
    for (const [articleId, seen] of snap) {
      if (seen.state !== 'passage') continue;
      const t = out[outcomeOf(articleId)] ?? { passages: 0, chars: 0 };
      out[outcomeOf(articleId)] = { passages: t.passages + 1, chars: t.chars + seen.chars };
    }
    return out;
  }

  function collectArticle(into: Collected, poolId: string, pair: AuditedPair, relevance: string | null, measurements: Measurements, changed: boolean): void {
    const diffs: Diff[] = Object.entries(measurements)
      .map(([key, m]) => ({ key, before: m.before.get(pair.article)!, after: m.after.get(pair.article)! }))
      .filter((d) => JSON.stringify(d.before) !== JSON.stringify(d.after));
    for (const d of diffs.filter((x) => standing(x.after) < standing(x.before))) {
      const m = measurements[d.key]!;
      into.selectionEvidence.set(`${poolId}|${d.key}`, { tokens_before: m.before.tokens, tokens_after: m.after.tokens, selection_before: m.before.selection, selection_after: m.after.selection });
    }
    const base = { pool: poolId, article: pair.article, title: pair.judgement.title, audit_outcome: pair.outcome, topic_relevance: relevance };
    if (changed) {
      into.changedRows.push({ ...base, d1_before: measurements.D1!.before.get(pair.article), d1_after: measurements.D1!.after.get(pair.article), differences: diffs });
    } else if (diffs.length > 0) {
      into.otherRows.push({ ...base, gains: diffs.filter((d) => standing(d.after) > standing(d.before)), losses: diffs.filter((d) => standing(d.after) < standing(d.before)), tier_only: diffs.filter((d) => standing(d.after) === standing(d.before)).map((d) => d.key) });
    }
  }

  it('measures every tier, selection and passage change under D1 and the ranking contracts, for changed and unchanged articles alike', () => {
    const pairs = auditedPairs();
    const pools: Record<string, unknown> = {};
    const collected: Collected = { changedRows: [], otherRows: [], byMeasurement: [], selectionEvidence: new Map() };
    const { changedRows, otherRows, byMeasurement, selectionEvidence } = collected;
    for (const id of AUDIT_POOLS) {
      const loaded = loadAuditedPool(id);
      const variant = withDatelineVariant(loaded.pool);
      if (variant.changes.length === 0) {
        expect(variant.pool.candidates.every((x, i) => x === loaded.pool.candidates[i])).toBe(true);
        pools[id] = { changed_articles: 0 };
        continue;
      }
      const measurements = measurePool(loaded, variant.pool, variant.changes.map((c) => c.index));
      const outcomeOf = (articleId: string) => pairs.get(`${articleId}|${loaded.province}`)!.outcome;
      for (const [key, m] of Object.entries(measurements)) {
        byMeasurement.push({ pool: id, measurement: key, tokens_before: m.before.tokens, tokens_after: m.after.tokens, passages_by_outcome_before: passageTotals(m.before, outcomeOf), passages_by_outcome_after: passageTotals(m.after, outcomeOf) });
      }
      const changedIds = new Set(variant.changes.map((c) => c.id));
      for (const x of loaded.pool.candidates) {
        collectArticle(collected, id, pairs.get(`${x.id}|${loaded.province}`)!, loaded.topic?.get(x.id)?.relevance ?? null, measurements, changedIds.has(x.id));
      }
      pools[id] = { changed_articles: variant.changes.length, measurements: Object.keys(measurements).length };
    }

    const passageLost = (r: Record<string, unknown>) => (r.differences as Diff[]).filter((d) => d.before.state === 'passage' && d.after.state !== 'passage').map((d) => d.key);
    const d1Lost = changedRows.filter((r) => (r.d1_before as Seen).state === 'passage' && (r.d1_after as Seen).state !== 'passage');
    const lossesBy = (outcome: string) => otherRows.filter((r) => r.audit_outcome === outcome && (r.losses as Diff[]).length > 0);
    const gainsBy = (outcome: string) => otherRows.filter((r) => r.audit_outcome === outcome && (r.gains as Diff[]).length > 0);
    report.assembly = {
      pools,
      changed_articles: {
        occurrences: changedRows.length,
        d1_tier_before_after: tally(changedRows.map((r) => `${(r.d1_before as Seen).tier}->${(r.d1_after as Seen).tier}`)),
        d1_state_before_after: tally(changedRows.map((r) => `${(r.d1_before as Seen).state}->${(r.d1_after as Seen).state}`)),
        d1_passage_lost: d1Lost.map((r) => ({ pool: r.pool, article: r.article, audit_outcome: r.audit_outcome, chars_before: (r.d1_before as Seen).chars })),
        passage_lost_in_some_contract_or_order: changedRows.filter((r) => passageLost(r).length > 0).map((r) => ({ pool: r.pool, article: String(r.article).slice(0, 8), audit_outcome: r.audit_outcome, where: passageLost(r).length })),
      },
      other_articles: {
        with_any_difference: otherRows.length,
        gains_by_outcome: Object.fromEntries(['correct_eligible', 'correct_ineligible', 'false_local', 'missed_local', 'uncertain'].map((o) => [o, gainsBy(o).length])),
        losses_by_outcome: Object.fromEntries(['correct_eligible', 'correct_ineligible', 'false_local', 'missed_local', 'uncertain'].map((o) => [o, lossesBy(o).length])),
        losses: otherRows.filter((r) => (r.losses as Diff[]).length > 0).map((r) => ({
          pool: r.pool, article: r.article, title: r.title, audit_outcome: r.audit_outcome, topic_relevance: r.topic_relevance, losses: r.losses,
          selection_evidence: Object.fromEntries((r.losses as Diff[]).map((d) => [d.key, selectionEvidence.get(`${r.pool}|${d.key}`)])),
        })),
        gains_and_losses_by_contract: tally(otherRows.flatMap((r) => [...(r.gains as Diff[]).map((d) => `gain|${d.key.split('|')[0]}|${r.audit_outcome}`), ...(r.losses as Diff[]).map((d) => `loss|${d.key.split('|')[0]}|${r.audit_outcome}`)])),
      },
      supported_local_reporting: {
        note: 'Per pool × contract × order: passages and characters delivered to articles the audit judged correct_eligible, before and after the variant.',
        measurements: byMeasurement.length,
        fewer_correct_local_passages: byMeasurement.filter((m) => (m.passages_by_outcome_after.correct_eligible?.passages ?? 0) < (m.passages_by_outcome_before.correct_eligible?.passages ?? 0)).map((m) => `${m.pool}|${m.measurement}`),
        more_correct_local_passages: byMeasurement.filter((m) => (m.passages_by_outcome_after.correct_eligible?.passages ?? 0) > (m.passages_by_outcome_before.correct_eligible?.passages ?? 0)).length,
        fewer_correct_local_chars: byMeasurement.filter((m) => (m.passages_by_outcome_after.correct_eligible?.chars ?? 0) < (m.passages_by_outcome_before.correct_eligible?.chars ?? 0)).map((m) => `${m.pool}|${m.measurement}`),
        more_correct_local_chars: byMeasurement.filter((m) => (m.passages_by_outcome_after.correct_eligible?.chars ?? 0) > (m.passages_by_outcome_before.correct_eligible?.chars ?? 0)).length,
        d1: byMeasurement.filter((m) => m.measurement === 'D1'),
        by_measurement: byMeasurement,
      },
      changed_article_rows: changedRows,
      other_article_rows: otherRows,
    };
    expect(changedRows).toHaveLength(23);
  });

  it('reports what the experimental local tier would contain after the variant, beside the audit\'s figures', () => {
    const pairs = auditedPairs();
    const sets = { local: new Map<string, AuditedPair>(), promoted: new Map<string, AuditedPair>() };
    for (const id of AUDIT_POOLS) {
      const loaded = loadAuditedPool(id);
      const variant = withDatelineVariant(loaded.pool).pool;
      const d1 = at(loaded.c, () => variantContext(variant, 'D1'));
      variant.candidates.forEach((x, i) => {
        if (!RUBRIC_ELIGIBLE.has(x.geo_focus)) return;
        const pair = pairs.get(`${x.id}|${loaded.province}`)!;
        (d1.top_articles[i]!.evidence_tier === 'local' ? sets.local : sets.promoted).set(pair.key, pair);
      });
    }
    const describeSet = (m: Map<string, AuditedPair>): Record<string, number> => ({ denominator: m.size, ...tally([...m.values()].map((p) => p.outcome)) });
    report.local_tier_composition_after_variant = {
      note: 'Audit outcomes are the original judgements; eligibility is recomputed under the variant. The two sets overlap as in RECONCILIATION.md.',
      local_in_d1_in_some_pool: describeSet(sets.local), promoted_in_some_pool: describeSet(sets.promoted),
      audit_before: { local_in_d1_in_some_pool: { denominator: 141, correct_eligible: 116, false_local: 19, uncertain: 6 }, promoted_in_some_pool: { denominator: 59, correct_eligible: 35, false_local: 13, uncertain: 11 } },
    };
    expect(describeSet(sets.local).correct_eligible).toBe(116);
    expect(describeSet(sets.promoted).correct_eligible).toBe(35);
    writeJson(pathIn(DIR, 'variant-report.json'), {
      status: 'OFFLINE VARIANT dateline-lead-v1 — observed cases from geography-audit-v1 (not blind) and labelled synthetic format cases; synthetic rank orders through the real assembly; no model or network call; not approval of any change',
      variant: 'dateline-lead-v1',
      ...report,
    });
  });
});
