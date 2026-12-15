import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256, stableJson } from '@/lib/entities/discovery';
import { M2_PUBLICATION_VERSION } from '@/lib/entities/m2-publication-contract';
import { heldItems, reviewSheet, signDecision, verifyDecision, weeklyReport } from '../scripts/m4-review';

const pair = generateKeyPairSync('ed25519');
const hash = (x: unknown) => sha256(stableJson(x));
const at = '2026-12-15T10:00:00Z';
const person = randomUUID();
const decision = { reviewer: 'founder', version: 'm4-founder-v1', item: hash('item'), previous: null, reviewedAt: at,
  note: 'Distinct professional histories', evidence: 'Held directory page 3', accuracy: 'unscored',
  person, targets: [], changes: [], action: 'accept' };

describe('private founder decisions', () => {
  it('authenticates every field and rejects alternate signing keys', () => {
    const signed = signDecision(decision, pair.privateKey);
    expect(verifyDecision(signed, pair.publicKey)).toBe(hash(signed));
    expect(() => verifyDecision(signed, generateKeyPairSync('ed25519').publicKey)).toThrow('SIGNATURE_INVALID');
    for (const changes of [{ note: 'modified' }, { previous: hash('older') }, { action: 'reject' }, { item: hash('other') }]) {
      expect(() => verifyDecision({ ...signed, decision: { ...decision, ...changes } }, pair.publicKey)).toThrow();
    }
  });

  it('refuses duplicate or outside assignments and sensitive notes', () => {
    const targets = [{ id: randomUUID() }, { id: randomUUID() }];
    const c = { kind: 'mention', id: '1:1:0', evidence: 'passage 1', to: targets[0].id };
    const split = { ...decision, action: 'split', targets };
    for (const changes of [[c, c], [{ ...c, to: person }]]) {
      expect(() => signDecision({ ...split, changes }, pair.privateKey)).toThrow('INVALID_PLAN');
    }
    expect(() => signDecision({ ...decision, note: '0'.repeat(13) }, pair.privateKey)).toThrow('PRIVATE_NUMBER');
  });

  it('derives actual admission holds with alias candidates and source pointers', () => {
    const canonical = { entities: [{ id: person, type: 'person', name: 'Test Example',
      authorityKeys: [], aliases: ['Sample Example'] }], anchors: [], revisions: [] };
    const row = { kind: 'office_fact', source: { url: 'https://example.invalid', capturedAt: null,
      captureSha256: null, locator: 'page 3', revoked: false }, founderReview: null, dependencies: [],
      data: { identity: { canonicalId: person, authorityKey: null }, personName: 'Sample Example', office: 'Minister',
        status: 'acting', effectiveDate: null, departureDate: null, verifiedOn: '2026-12-14', reviewUntil: '2026-12-18' } };
    const payload = { version: M2_PUBLICATION_VERSION, canonicalSnapshotSha256: hash(canonical), rows: [row] };
    const evidence = { canonical, captures: [], founderDecisions: [] };
    expect(heldItems({ payload, packageSha256: hash(payload) }, evidence, at)).toMatchObject([{
      origin: 'held_m2', pointer: expect.stringContaining('page 3'), reason: expect.stringContaining('CAPTURE_MISSING'),
      candidates: [person],
    }]);
    expect(() => heldItems({ payload, packageSha256: hash('changed') }, evidence, at)).toThrow('INVALID_ADMISSION');
  });

  it('binds the displayed passage and blocks private numbers', () => {
    const item = { origin: 'ambiguous', pointer: 'articles/example#0-4', reason: 'Shared', candidates: [person],
      sourceSha256: sha256('Test spoke'), codes: [1] };
    const rows = [{ id: hash(item), previous: null, item, candidates: [{ id: person, name: 'Test Example' }] }];
    const source = { source: 'articles', recordId: 'example', text: 'Test spoke' };
    expect(reviewSheet(rows, [source])).toContain('NAME_SHARED');
    expect(() => reviewSheet(rows, [{ ...source, text: 'different' }])).toThrow('PASSAGE_DRIFT');
    expect(() => reviewSheet([{ ...rows[0], id: hash('bad') }])).toThrow('ITEM_DRIFT');
    expect(() => reviewSheet([{ ...rows[0], item: { ...item, reason: '0'.repeat(13) } }])).toThrow('PRIVATE_NUMBER');
  });
});

describe('weekly SAST accounting', () => {
  const week = { start: '2026-12-14', opening: 3, incoming: 2, outgoing: 1, remaining: 4,
    days: Array.from({ length: 7 }, (_, i) => ({ day: '2026-12-' + (14 + i), bytes: 8388608 + i })),
    decisions: [{ action: 'defer', digest: hash('d'), accuracy: 'unscored' }], impact: [],
    publicationCorrections: [{ action: 'supersede', digest: hash('old'), dependents: 4 }] };
  it('leaves absent denominators and telemetry unknown and checks the cap', () => {
    const report = weeklyReport(week, []);
    expect(report).toContain('4 dependents queued');
    expect(report).toContain('unmeasured');
    expect(report).toContain('unknown');
    expect(report).toContain('8388608 | within');
    expect(report).toContain('8388609 | over');
    expect(() => weeklyReport({ ...week, remaining: 7 }, [])).toThrow('QUEUE_DRIFT');
    expect(() => weeklyReport({ ...week, days: [] }, [])).toThrow('WEEK_INCOMPLETE');
  });
  it('uses only the latest in-window expiry reading without exposing log text', () => {
    const runs = ['2026-12-13T22:00:00Z', at, '2026-12-20T22:00:00Z'].map((at, i) =>
      ({ at, route: 'entityDiscoveryWorker', tokenDaysLeft: 9 - i, message: 'never copy' }));
    const report = weeklyReport(week, runs);
    expect(report).toContain('days left 8');
    expect(report).not.toContain('never copy');
  });
});
