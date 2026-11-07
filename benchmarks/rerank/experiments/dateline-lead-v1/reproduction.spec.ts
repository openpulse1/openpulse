import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyGeoFocus } from '@/lib/ai/agent-context';
import { tagProvinces } from '@/lib/geo/tagger';
import { REPO } from '../../src/cases';
import { fileSha, pathIn, writeJson } from '../../src/io';
import { auditedPairs, loadAuditedPool, RUBRIC_ELIGIBLE, type AuditedPair } from '../../src/experiments/audited-pools';

// REPRODUCTION, written and run before any dateline variant existed. It uses
// the EXISTING production classifier only (lib/ai/agent-context.ts, unmodified)
// to show that a province named only in a leading dateline is enough for local
// eligibility. The frozen cases are already observed in geography-audit-v1:
// this is a regression record, not blind evidence.

type Row = Parameters<typeof classifyGeoFocus>[0];
const synthetic = (content: string, tags: string[], title = 'Headline with no place'): Row => ({ title, content, summary: null, province_tags: tags });

describe('existing implementation: a dateline alone makes an article local (SYNTHETIC format examples)', () => {
  it.each([
    ['hyphen after a byline timestamp', 'Reporter Name Sat, 09/12/2026 - 13:10 JOHANNESBURG - When residents in a distant town met the minister, anger boiled over.'],
    ['en dash at the start of the body', 'CAPE TOWN – A national committee asked for more time to finish its report.'],
    ['em dash after a caption', 'Reporter Name Thu, 09/10/2026 - 17:00 A person in a photo caption PRETORIA — An escapee was re-arrested in another province.'],
  ])('%s', (_name, content) => {
    const province = tagProvinces(content)[0]!;
    expect(classifyGeoFocus(synthetic(content, [province]), [province])).toBe('primary');
  });
});

describe('existing implementation: frozen dateline-only cases (OBSERVED in geography-audit-v1)', () => {
  const datelineOnly = (): AuditedPair[] => [...auditedPairs().values()].filter((p) => p.pair.eligibility_role === 'dateline').sort((a, b) => a.key.localeCompare(b.key));

  it('13 audited pairs are eligible with a dateline recorded as the only basis: 9 judged false local and 4 uncertain', () => {
    const pairs = datelineOnly();
    expect(pairs.map((p) => [p.article.slice(0, 8), p.province, p.classifier, p.outcome])).toEqual([
      ['0b678220', 'gauteng', 'primary', 'false_local'], ['1d3169f0', 'gauteng', 'primary', 'false_local'],
      ['56d0f0a3', 'gauteng', 'primary', 'uncertain'], ['5fab76e3', 'gauteng', 'primary', 'uncertain'],
      ['8b013e54', 'gauteng', 'shared', 'false_local'], ['904c275c', 'gauteng', 'shared', 'false_local'],
      ['9da49cd2', 'gauteng', 'primary', 'false_local'], ['b1736286', 'gauteng', 'primary', 'false_local'],
      ['b859d535', 'western_cape', 'primary', 'false_local'], ['bbd64a10', 'gauteng', 'shared', 'false_local'],
      ['c3e48509', 'gauteng', 'primary', 'uncertain'], ['c56fa823', 'gauteng', 'primary', 'uncertain'],
      ['e545c30f', 'gauteng', 'primary', 'false_local'],
    ]);
    for (const p of pairs) expect(RUBRIC_ELIGIBLE.has(classifyGeoFocus(rowOf(p), [p.province])), p.key).toBe(true);
  });

  it('the dateline is the sole basis: on a test-only copy whose upper-case dateline word is replaced by a non-gazetteer word, each becomes incidental', () => {
    const results = datelineOnly().map((p) => {
      const row = rowOf(p);
      const edited = { ...row, content: replaceFirstUpperCaseDatelineWord(row.content ?? '') };
      return [p.article.slice(0, 8), classifyGeoFocus(row, [p.province]), classifyGeoFocus(edited, [p.province])];
    });
    expect(results.every(([, before, after]) => RUBRIC_ELIGIBLE.has(before!) && after === 'incidental'), JSON.stringify(results)).toBe(true);
    writeJson(pathIn('experiments/dateline-lead-v1/reproduction-record.json'), {
      status: 'REPRODUCTION against the existing production classifier, recorded before the dateline-lead-v1 variant was written. Observed cases, not blind evidence.',
      production_classifier: { file: 'lib/ai/agent-context.ts', sha256: fileSha(resolve(REPO, 'lib/ai/agent-context.ts')) },
      dateline_only_pairs: datelineOnly().map((p) => ({ pair: p.key, audit_outcome: p.outcome, classification: p.classifier })),
      counterfactual_edit: results.map(([id, before, after]) => ({ article: id, existing: before, with_dateline_word_replaced: after })),
    });
  });
});

function rowOf(p: AuditedPair): Row {
  return loadAuditedPool(p.pools[0]!).pool.candidates.find((x) => x.id === p.article)!.row;
}

/** Test-only edit for the reproduction: the first ALL-CAPS word run directly followed by " - " becomes "PLACENAME". */
function replaceFirstUpperCaseDatelineWord(content: string): string {
  return content.replace(/\b[A-Z]{3,}(?: [A-Z]{3,})*(?= [-–—] [A-Z"“‘'])/, 'PLACENAME');
}
