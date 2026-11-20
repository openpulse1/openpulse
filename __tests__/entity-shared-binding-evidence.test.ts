import { describe, expect, it, vi } from 'vitest';
import { allocateMention, sha256, type VerifiedProfile } from '@/lib/entities/discovery';
import { createObservation, OBSERVATION_VERSION } from '@/lib/entities/observations';

// Sources here carry their verified profile directly; projection itself is covered elsewhere.
vi.mock('@/lib/entities/identity-source', () => ({ projectIdentitySource: (source: { profile: VerifiedProfile }) => source.profile }));
import { allocationSupportsBinding, loadVerifiedEntityEvidence, type EntityEvidenceRepository, type IdentitySource } from '@/lib/entities/evidence';
import { buildEvidenceConnection } from '@/lib/entities/connections';

const now = Date.parse('2026-11-07T00:00:00Z');
const entityId = '11111111-1111-4111-8111-111111111111';
const base = { name: 'Jane Civic', type: 'person' as const, expiresAt: '2027-01-01T00:00:00Z' };
const evidence = (snapshot: string) => ({ sourceUrl: 'https://example.test/r', sourceSha256: 'a'.repeat(64), snapshotSha256: snapshot,
  recordId: 'r', asOf: '2026-11-01T00:00:00Z', recordText: 'Jane Civic' });
// One canonical person bound by a dated Parliament record and by a general-person record.
const parliament: VerifiedProfile = { ...base, identityKey: 'f'.repeat(64), existingEntityId: entityId, evidence: evidence('d'.repeat(64)),
  role: { title: 'Member', body: 'National Assembly', jurisdiction: 'National', validFrom: '2024-06-01T00:00:00Z', validTo: null } };
const person: VerifiedProfile = { ...base, identityKey: '1'.repeat(64), existingEntityId: entityId, evidence: evidence('e'.repeat(64)),
  role: null, personIdentity: { anchors: ['RiverWatch'], sources: [] } };
const stranger: VerifiedProfile = { ...person, identityKey: '2'.repeat(64), existingEntityId: '22222222-2222-4222-8222-222222222222' };
const source = (profile: VerifiedProfile) => ({ profile }) as unknown as IdentitySource;

function mention(text: string) {
  const start = Array.from(text.slice(0, text.indexOf('Jane Civic'))).length;
  return { text, contentSha256: sha256(text), name: { text: 'Jane Civic', start, end: start + 10 },
    context: { start: 0, end: Array.from(text).length }, publishedAt: '2026-11-02T00:00:00Z' };
}
const both = 'National Assembly member Jane Civic of RiverWatch said the National budget was late.';
const generalOnly = 'Jane Civic of RiverWatch said the canal was cleaner.';

describe('a connection validated against its own binding of the resolved canonical person', () => {
  it('supports every matching binding of one entity, never a binding of another entity', () => {
    const decision = allocateMention([parliament, person], mention(both), now);
    expect(decision.identityKey).toBe(parliament.identityKey);
    expect(allocationSupportsBinding(decision, parliament.identityKey, [parliament, person])).toBe(true);
    expect(allocationSupportsBinding(decision, person.identityKey, [parliament, person])).toBe(true);
    expect(allocationSupportsBinding(decision, stranger.identityKey, [parliament, person, stranger])).toBe(false);
    expect(allocationSupportsBinding({ ...decision, state: 'deferred' }, parliament.identityKey, [parliament, person])).toBe(false);
  });

  it('builds a general-person connection, with its own proof, although allocation prefers the Parliament binding', () => {
    const text = both;
    const observation = createObservation({ sourceIdentity: 'articles', sourceRecordId: '33333333-3333-4333-8333-000000000001', sourceUrl: 'https://news.test/a',
      sourceClass: 'news', sourceSha256: 'b'.repeat(64), contentSha256: sha256(text), text, name: 'Jane Civic',
      start: mention(text).name.start, end: mention(text).name.end, pageStart: null, pageEnd: null,
      publishedAt: '2026-11-02T00:00:00Z', extractionVersion: 'test-v1' }, OBSERVATION_VERSION);
    const connection = buildEvidenceConnection(observation, person.identityKey, [source(parliament), source(person)], now);
    expect(connection.identityKey).toBe(person.identityKey);
    expect(connection.allocationVersionId).toBe(person.evidence.snapshotSha256);
    expect(() => buildEvidenceConnection(observation, stranger.identityKey, [source(parliament), source(stranger)], now))
      .toThrow('ALLOCATION_PROOF_REQUIRED');
  });

  function repository(rows: Array<{ identityKey?: string; text: string }>, candidates: VerifiedProfile[]): EntityEvidenceRepository {
    return {
      loadIdentitySource: async key => source([parliament, person, stranger].find(profile => profile.identityKey === key)!),
      loadIdentitySourcesForName: async () => ({ complete: true, sources: candidates.map(source) }),
      loadPassageMentions: async () => rows.map((row, index) => ({ sourceId: `s${index}`, sourceUrl: 'https://news.test/a',
        sourceClass: 'news' as const, page: null, pageEnd: null, mention: mention(row.text),
        ...(row.identityKey ? { identityKey: row.identityKey } : {}) })),
    };
  }

  it('keeps a passage stored under the general-person binding when the Parliament binding is requested', async () => {
    const withBinding = await loadVerifiedEntityEvidence(repository([{ identityKey: person.identityKey, text: generalOnly }],
      [parliament, person]), parliament.identityKey, now);
    expect(withBinding?.passages.map(passage => passage.text)).toEqual([generalOnly]);
    // Without its own binding the same passage is not attributed to the Parliament record.
    const withoutBinding = await loadVerifiedEntityEvidence(repository([{ text: generalOnly }], [parliament, person]), parliament.identityKey, now);
    expect(withoutBinding?.passages).toEqual([]);
  });

  it('rejects a passage whose own binding belongs to another entity', async () => {
    const result = await loadVerifiedEntityEvidence(repository([{ identityKey: stranger.identityKey, text: generalOnly }],
      [parliament, stranger]), parliament.identityKey, now);
    expect(result?.passages).toEqual([]);
  });
});
