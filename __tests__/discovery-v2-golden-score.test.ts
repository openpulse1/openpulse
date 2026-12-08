import { describe, expect, it } from 'vitest';
import { scoreGolden, type GoldenCheck } from '../lib/entities/discovery-v2/golden-score';
import type { Registry } from '../lib/entities/discovery-v2/resolve';

const registry: Registry = {
  offices: [],
  people: [
    { id: 'julius', name: 'Julius Mkhwanazi', context: ['empd', 'ekurhuleni'] },
    { id: 'nhlanhla', name: 'Nhlanhla Mkhwanazi', context: ['saps', 'kwazulu-natal'] },
  ],
};
const articles = new Map([
  ['a1', { id: 'a1', date: '2026-11-20', text: 'Former EMPD deputy chief Julius Mkhwanazi appeared in Ekurhuleni. Mkhwanazi denied it.' }],
  ['a3', { id: 'a3', date: '2026-11-20', text: 'Mkhwanazi said the matter was closed.' }],
  ['a2', { id: 'a2', date: '2026-11-20', text: 'Businessman Ulrich Roux spoke. (Photo by Gallo Images/Frennie Shivambu) The NPA said.' }],
]);
const cases = [{ id: 'X1', evidence: [{ article_id: 'a1' }] }, { id: 'X2', evidence: [{ article_id: 'a2' }] }, { id: 'X3', evidence: [] }, { id: 'X4', evidence: [{ article_id: 'a3' }] }];
const score = (checks: GoldenCheck[], reg = registry) => scoreGolden({ registry: reg, checks, cases, articles });

describe('discovery v2 golden scoring', () => {
  it('passes a check only when every occurrence of the surface meets the expectation', () => {
    const { results, metrics } = score([
      { case: 'X1', surface: 'Julius Mkhwanazi', expect: { person: 'Julius Mkhwanazi' } },
      { case: 'X1', surface: 'Mkhwanazi', expect: { person: 'Julius Mkhwanazi' } },
      { case: 'X2', surface: 'Ulrich Roux', expect: { newCandidate: true } },
      { case: 'X2', surface: 'Frennie Shivambu', expect: { kind: 'photo_credit' } },
      { case: 'X2', surface: 'NPA', expect: { kind: 'organisation' } },
    ]);
    expect(results.map(r => r.result)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
    expect(metrics).toMatchObject({ resolutions: 2, identityPrecision: 1, falseMerges: 0, missed: 0 });
  });

  it('counts a resolution to the wrong person as a false merge', () => {
    const { results, metrics } = score([{ case: 'X1', surface: 'Julius Mkhwanazi', expect: { person: 'Nhlanhla Mkhwanazi' } }]);
    expect(results[0]).toMatchObject({ result: 'FAIL', outcomes: ['WRONG_PERSON'] });
    expect(metrics).toMatchObject({ falseMerges: 1, identityPrecision: 0 });
  });

  it('separates a registered identity that was missed from one not yet registered', () => {
    // A bare surname with no full name or context in the record stays unresolved: a registered miss.
    const missed = score([{ case: 'X4', surface: 'Mkhwanazi', expect: { person: 'Julius Mkhwanazi' } }]);
    expect(missed.results[0].outcomes).toEqual(['MISSED']);
    expect(missed.metrics).toMatchObject({ missed: 1, missedRate: 1, falseMerges: 0 });
    const absent = score([{ case: 'X2', surface: 'Ulrich Roux', expect: { person: 'Ulrich Roux' } }]);
    expect(absent.results[0].outcomes).toEqual(['NOT_REGISTERED']);
  });

  it('reports a surface absent from the evidence, and a case without articles, instead of passing them', () => {
    const { results } = score([
      { case: 'X1', surface: 'Aiden McKenzie', expect: { self: true } },
      { case: 'X3', surface: 'Anyone', expect: { self: true } },
    ]);
    expect(results.map(r => r.result)).toEqual(['NOT_IN_EVIDENCE', 'NO_ARTICLE']);
  });

  it('refuses a check for an unknown case', () => {
    expect(() => score([{ case: 'NOPE', surface: 'x', expect: { self: true } }])).toThrow('GOLDEN_CASE_UNKNOWN');
  });
});
