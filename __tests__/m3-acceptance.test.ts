import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { acceptance } from '../scripts/m3-acceptance';
import { encodeCompactRecord, type CompactEntry } from '../lib/entities/discovery-v2/compact';
import cases from '../docs/phase-3/entity-intelligence/golden-set/cases-v1.json';

const revision = 'b'.repeat(64), authorityKey = 'a'.repeat(64);
const correct = 'f1fb22dd-3ddd-40a7-9288-b8a5d76b18cb';
const wrong = '24b94367-98dc-47ce-8bc9-22957dd67703';
const name = 'Nhlanhla Mkhwanazi';
const day = '2026-12-15';
const registry = {
  revision, policeReviewUntil: day,
  input: {
    members: [{ authorityKey, officialName: name, rosterName: name, party: 'Example' }],
    cabinet: [{ name, office: 'minister', portfolio: 'Example', personKey: authorityKey }],
    police: [{ personName: 'Acting Example', office: 'Minister of Police', status: 'acting',
      personKey: null, effectiveDate: null, departureDate: null }],
    heads: [], cabinetCapturedOn: day, policeVerifiedOn: day, headsVerifiedOn: day,
  },
  canonicalIds: { ['mp:' + authorityKey]: correct, 'office:acting-example': wrong },
};

function fixture(level: CompactEntry['level'] | 'empty' = 'resolved', ref: string | null = correct) {
  const evidence = cases.cases.find(c => c.id === 'A1')!.evidence![0];
  if (!('article_id' in evidence)) throw Error('GOLDEN_ARTICLE_REQUIRED');
  const recordId = evidence.article_id;
  const text = name + ' spoke at a synthetic hearing.';
  const payload = encodeCompactRecord({ source: 'articles', recordId, sourceDate: day, extraction: 'test',
    sourceSha256: createHash('sha256').update(text).digest('hex'), dropped: {}, entries: level === 'empty' ? [] : [
      { surface: name, kind: 'person', level, ref, reasons: ['NAME_SHARED'], spans: [[0, name.length]] },
    ] });
  const input = { registries: [registry], rows: [{ job: '1', day, bytes: 8388608, revision, payload }] };
  const texts = [{ job: '1', source: 'articles', recordId, text }];
  return { input, texts };
}

describe('stored M3 acceptance', () => {
  it('scores stored identities, preserves missing evidence and reports actual daily charges', () => {
    const { input, texts } = fixture();
    const { report, markdown } = acceptance(input, texts, 'freeze');
    expect(report.golden.results).toContainEqual(expect.objectContaining({ case: 'A1', outcome: 'OK' }));
    expect(report.golden.results.some(r => r.outcome === 'NO_ARTICLE')).toBe(true);
    expect(report.daily[0].withinBudget).toBe(true);
    expect(report.sample).toBeNull();
    expect(markdown).toContain('NAME_SHARED');
    expect(markdown).toContain(texts[0].text);
    input.rows[0].bytes++;
    expect(acceptance(input, texts, 'freeze').report.daily[0].withinBudget).toBe(false);
  });

  it.each([
    ['resolved', wrong, correct, 'critical'],
    ['ambiguous', correct + '|' + wrong, 'ambiguous', 'ambiguity'],
    ['empty', null, correct, 'missed'],
  ] as const)('scores founder labels for %s records', (level, ref, expected, metric) => {
    const { input, texts } = fixture(level, ref);
    const { template, report } = acceptance(input, texts, 'seed');
    const review = { freeze: template.freeze, records: [{ job: '1', complete: true,
      labels: [{ start: 0, end: name.length, expected, allegation: true }] }] };
    const result = acceptance(input, texts, 'seed', review).report.sample!;
    if (metric === 'critical') {
      expect(result.critical).toBe(1);
      expect(report.golden.metrics.critical).toBeGreaterThan(0);
      expect(result.precision.rate).toBe(0);
      expect(result.falseMerge.rate).toBe(1);
    } else expect(result[metric].rate).toBe(1);
    expect(() => acceptance(input, texts, 'changed', review)).toThrow('REVIEW_DRIFT');
    expect(() => acceptance(input, texts, 'seed', { ...review, records: [] })).toThrow('INCOMPLETE');
  });

  it('counts an omitted repetition even when the first mention was correct', () => {
    const { input, texts } = fixture();
    texts[0].text += ' ' + name;
    input.rows[0].payload = { ...input.rows[0].payload,
      sourceSha256: createHash('sha256').update(texts[0].text).digest('hex') };
    const result = acceptance(input, texts, 'repeat').report.golden;
    expect(result.results.filter(r => r.case === 'A1').map(r => r.outcome)).toEqual(['OK', 'MISSED']);
  });

  it('fails closed on stale text, unsafe passages, duplicate sources and impossible offsets', () => {
    const { input, texts } = fixture();
    expect(() => acceptance(input, [...texts, ...texts], 's')).toThrow('CARDINALITY');
    expect(() => acceptance(input, [{ ...texts[0], text: 'changed' }], 's')).toThrow('SOURCE_MISMATCH');
    expect(() => acceptance(input, [{ ...texts[0], text: '0'.repeat(13) }], 's')).toThrow('PRIVATE_NUMBER');
    input.rows[0].payload.entries[0][5][1] = 999;
    expect(() => acceptance(input, texts, 's')).toThrow('BAD_SPAN');
  });
});
