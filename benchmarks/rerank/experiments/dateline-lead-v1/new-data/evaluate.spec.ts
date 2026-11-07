import { describe, expect, it } from 'vitest';
import * as D1 from '@/lib/ai/agent-context';
import { fileSha, pathIn, readJson, writeJson } from '../../../src/io';
import { auditOutcome, RUBRIC_ELIGIBLE, type ArticleJudgement } from '../../../src/experiments/audited-pools';
import { datelineLeadFocus, findDatelines, leadParts } from '../../../src/experiments/dateline-lead-v1';

// NEW-DATA EVALUATION (SELECTION.md §5). Runs only against judgements that were
// hashed before any classifier touched the snapshot. The pre-correction
// classification is the benchmark replica's baseline_focus (equal to the
// unmodified classifier on 3,860 frozen classifications); the corrected one is
// the application's classifyGeoFocus, required to equal the reviewed variant.
// Nothing here changes the grammar, the judgements or the snapshot.

type Row = Parameters<typeof D1.classifyGeoFocus>[0] & { id: string; source_name?: string | null };
const DIR = 'experiments/dateline-lead-v1/new-data';

describe('new-data evaluation (after judgements were hashed)', () => {
  it('classifies every judged pair before and after, and reports formats across all new rows', () => {
    const manifest = readJson<{ snapshot_file: string; snapshot_sha256: string; judgements_sha256: string; judged_set_sha256: string }>(pathIn(DIR, 'manifest.json'));
    expect(fileSha(pathIn(DIR, manifest.snapshot_file))).toBe(manifest.snapshot_sha256);
    expect(fileSha(pathIn(DIR, 'judgements.json'))).toBe(manifest.judgements_sha256);
    expect(fileSha(pathIn(DIR, 'judged-set.json'))).toBe(manifest.judged_set_sha256);
    const snapshot = readJson<{ provinces: Record<string, { rows: Row[] }> }>(pathIn(DIR, manifest.snapshot_file));
    const rows = new Map<string, Row>();
    for (const side of Object.values(snapshot.provinces)) for (const r of side.rows) rows.set(r.id, r);
    const judgements = readJson<{ articles: ArticleJudgement[] }>(pathIn(DIR, 'judgements.json')).articles;

    const pairs = judgements.flatMap((j) => Object.entries(j.pairs).map(([province, view]) => {
      const row = rows.get(j.article_id)!;
      const variant = datelineLeadFocus(row, [province]);
      const after = D1.classifyGeoFocus(row, [province]);
      expect(after, `${j.article_id} ${province}`).toBe(variant.focus);
      const before = variant.baseline_focus;
      const outcomeBefore = auditOutcome(j, province, before);
      const outcomeAfter = auditOutcome(j, province, after);
      let change = 'unchanged';
      if (before !== after) {
        if (RUBRIC_ELIGIBLE.has(before) === RUBRIC_ELIGIBLE.has(after)) change = 'reclassified_within_eligibility';
        else if (outcomeBefore === 'false_local') change = 'supported_correction';
        else if (outcomeBefore === 'uncertain') change = 'unverified_removal';
        else if (outcomeBefore === 'correct_eligible') change = 'regression';
        else change = `other:${outcomeBefore}->${outcomeAfter}`;
      }
      return {
        pair: `${j.article_id}|${province}`, title: row.title, lead_view: view.lead_view, event_provinces: j.event_provinces, scope: j.scope,
        before, after, outcome_before: outcomeBefore, outcome_after: outcomeAfter, change,
        dateline: variant.findings.recognised, ambiguous: variant.findings.ambiguous, rationale: j.rationale,
      };
    }));

    const earlier = readJson<{ snapshot_rows: number; new_rows: number }>(pathIn(DIR, 'judged-set.json'));
    // Formats across every snapshot row; judged rows are the new rows that passed the screen.
    const formats = [...rows.values()].map((r) => ({ id: r.id, source: r.source_name ?? null, ...findDatelines(leadParts(r).body) }));
    const tally = (items: string[]) => items.reduce<Record<string, number>>((acc, k) => ({ ...acc, [k]: (acc[k] ?? 0) + 1 }), {});
    const report = {
      status: 'NEW-DATA EVALUATION of the dateline correction on a select-only snapshot frozen before evaluation; judgements hashed before classification; not blind (the reviewer knows the grammar); sample is small',
      snapshot_rows: earlier.snapshot_rows, new_rows: earlier.new_rows, judged_articles: judgements.length, judged_pairs: pairs.length,
      changes: tally(pairs.map((p) => p.change)),
      outcomes_before: tally(pairs.map((p) => p.outcome_before)), outcomes_after: tally(pairs.map((p) => p.outcome_after)),
      recognised_datelines_all_snapshot_rows: formats.filter((f) => f.recognised).length,
      recognised_gazetteer_datelines_all_snapshot_rows: formats.filter((f) => f.recognised?.place_has_gazetteer_alias).length,
      ambiguous_formats_all_snapshot_rows: formats.flatMap((f) => f.ambiguous.map((a) => ({ id: f.id, source: f.source, ...a }))),
      informative: pairs.some((p) => p.change !== 'unchanged'),
      pairs,
    };
    writeJson(pathIn(DIR, 'evaluation.json'), report);
    expect(pairs).toHaveLength(10);
  });
});
