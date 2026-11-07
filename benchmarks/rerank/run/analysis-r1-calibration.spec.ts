import { expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import * as D1 from '@/lib/ai/agent-context';
import { CASES } from '../src/cases';
import { loadVerifiedPool, pathIn, readJson, type Manifest } from '../src/io';
import { assemble, labelIndex, measure, type Measurement } from '../src/metrics';
import { fallbackKeywords, type FrozenPool } from '../src/pools';
import { cohereDocuments, variantContext } from '../src/ranking';

// OFFLINE ANALYSIS of the R1 calibration selection. Reconstructs C from the
// calibration's rendered order and contrasts it with D1 and one allocation
// counterfactual. Reads artifacts only; changes no label, rule or result.

type Rendered = Measurement['rendered'][number];
type Calibration = { results: Array<{ C: { rendered: Rendered[] } }> };
const rows = (m: { rendered: Rendered[] }) => m.rendered.map((r) => [r.state, r.passage_chars, r.provenance.title.slice(0, 60)]);

it('traces the R1 calibration selection (offline, analysis only)', () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const c = CASES.find((x) => x.id === 'R1-q3r1-frozen')!;
  const pool = loadVerifiedPool<FrozenPool>(c.id, readJson<Manifest>(pathIn('frozen/manifest.json')));
  const cal = readJson<Calibration>(pathIn('out/calibration.json')).results[0]!;
  const byUrl = new Map(pool.candidates.map((x, i) => [x.url, i]));
  const calIdx = cal.C.rendered.map((r) => byUrl.get(r.provenance.url)!);
  const terms = D1.buildRelevanceTerms(fallbackKeywords(c.question), c.question);
  const docs = cohereDocuments(pool);
  const labelOf = labelIndex(c);

  vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc));
  const d1ctx = variantContext(pool, 'D1');
  const d1m = measure(c, pool, d1ctx, assemble(d1ctx));
  const tierRank = (t?: string) => ({ local: 0, relevant: 1, out_of_area: 2 } as Record<string, number>)[t ?? ''] ?? 3;
  const d1Order = d1ctx.top_articles.map((a, i) => ({ a, i }))
    .sort((x, y) => tierRank(x.a.evidence_tier) - tierRank(y.a.evidence_tier) || (y.a.relevance_score ?? 0) - (x.a.relevance_score ?? 0) || x.i - y.i)
    .map((x) => x.i);
  // Calibration's rendered eight first, in rendered order; everything else after, in D1 order.
  const recon = [...calIdx, ...d1Order.filter((i) => !calIdx.includes(i))];
  const reconM = measure(c, pool, variantContext(pool, 'C', recon), assemble(variantContext(pool, 'C', recon)));
  // Counterfactual: the same eight, with the two short teasers moved just below the cut.
  const shortIdx = calIdx.filter((_, k) => cal.C.rendered[k]!.state === 'passage' && (cal.C.rendered[k]!.passage_chars ?? 0) < 200);
  const cf = [...calIdx.filter((i) => !shortIdx.includes(i)), ...shortIdx, ...d1Order.filter((i) => !calIdx.includes(i))];
  const cfM = measure(c, pool, variantContext(pool, 'C', cf), assemble(variantContext(pool, 'C', cf)));
  vi.useRealTimers();

  const describe = (i: number) => {
    const x = pool.candidates[i]!;
    const e = d1ctx.top_articles[i]!;
    return {
      id: x.id, title: x.row.title, source: x.row.source_name, geo: x.geo_focus, question_relevant: x.question_relevant,
      d1_tier: e.evidence_tier, d1_score: e.relevance_score, overlap: D1.scoreTermOverlap(x.row, terms),
      municipal_signal: D1.scoreMunicipalSignal(x.row), d1_candidate_position: d1Order.indexOf(i) + 1,
      c_rendered_position: calIdx.indexOf(i) + 1 || null, stored_body_chars: (x.row.content ?? '').length,
      label: labelOf(x.id), cohere_document: docs.texts[i],
    };
  };
  const tulbagh = pool.candidates.findIndex((x) => /Tulbagh/.test(x.row.title));
  const sewage = pool.candidates.flatMap((x, i) => (/sewage is still running/.test(x.row.title) ? [i] : []));
  const target = pool.candidates.findIndex((x) => x.id.startsWith('198505ac'));

  writeFileSync(pathIn('out/analysis-r1-calibration.json'), JSON.stringify({
    tulbagh: describe(tulbagh),
    sewage_copies: sewage.map(describe),
    target_passage_first_736: (D1.buildArticleExcerpt(pool.candidates[target]!.row, 1000).excerpt ?? '').slice(0, 736),
    d1_rendered: rows(d1m),
    calibration_rendered: rows(cal.C),
    reconstruction_rendered: rows(reconM),
    counterfactual_short_teasers_below_cut: rows(cfM),
  }, null, 1));

  // The trace is only meaningful if the reconstruction reproduces calibration exactly.
  expect(rows(reconM)).toEqual(rows(cal.C));
});
