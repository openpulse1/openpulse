import { describe, expect, it } from 'vitest';
import { allocateMention, sha256 } from '@/lib/entities/discovery';
import { preparePersonIdentityArchive, personIdentityKey, verifyPersonIdentityArchive } from '@/lib/entities/person-identity';
import { validatePersonCollection } from '@/lib/entities/connectors/people';
import { projectIdentitySource } from '@/lib/entities/identity-source';
import { preparePersonPublication, publishPersons } from '@/lib/entities/person-publication';
import { personIdentityFixture } from './fixtures/person-identities/cases';

function boundFixture() {
  const fixture = personIdentityFixture();
  fixture.source.existing[0].authorityKeys = [personIdentityKey(fixture.id)];
  return fixture;
}
describe('general person source-backed publication', () => {
  it('publishes stable civic identity without inventing a government ID, office or aliases', () => {
    const f = boundFixture(), request = preparePersonPublication(f.collection, f.now), profile = projectIdentitySource(f.source, f.now)!;
    expect(profile).toMatchObject({ name: f.name, type: 'person', role: null, existingEntityId: f.id,
      personIdentity: { anchors: ['RiverWatch'], sources: expect.any(Array) } });
    expect(profile.personIdentity?.sources).toHaveLength(3);
    expect(request.corrections[0].binding.authorityId).toBe('person:' + f.id);
    expect(request.corrections[0].expected).toBeNull();
    expect(request).not.toHaveProperty('aliases'); expect(profile).not.toHaveProperty('legalStatus');
  });
  it('requires the canonical authority binding instead of using name similarity', () => {
    const f = personIdentityFixture(); expect(projectIdentitySource(f.source, f.now)).toBeNull();
  });
  it('refuses conflicting canonical owners and same-name aliases', () => {
    const f = boundFixture(); f.source.existing.push({ id: '22222222-2222-4222-8222-222222222222', name: f.name, type: 'person', authorityKeys: [] });
    expect(projectIdentitySource(f.source, f.now)).toBeNull();
    expect(() => preparePersonIdentityArchive(f.archive, [{ id: '22222222-2222-4222-8222-222222222222', name: 'Another Person', type: 'person', metadata: { aliases: [f.name] } }], f.now)).toThrow('PERSON_NAME_REQUIRES_RESOLUTION');
  });
  it('preserves an explicitly reconciled existing ID and metadata', () => {
    const expected = { id: '22222222-2222-4222-8222-222222222222', name: 'Jane Civic', type: 'person', metadata: { retained: 'original' } };
    const f = personIdentityFixture(Date.now(), expected);
    expect(preparePersonPublication(f.collection, f.now).corrections[0]).toMatchObject({ entityId: expected.id, expected });
    expect(() => preparePersonIdentityArchive(f.archive, [{ ...expected, metadata: {} }], f.now)).toThrow('PERSON_CANONICAL_STATE_CHANGED');
  });
  it('does not trust a research disposition or a rehashed fabricated text rendition', () => {
    const f = boundFixture(), person = f.archive.people[0];
    person.sources[0].raw = '<html><body>A different person.</body></html>';
    person.sources[0].source.raw_sha256 = sha256(person.sources[0].raw);
    expect(() => verifyPersonIdentityArchive(f.archive, f.now)).toThrow('PERSON_RESEARCH_PROOF_REQUIRED');
  });
  it('does not let caller-supplied source labels establish publisher independence', () => {
    const f = boundFixture(); f.archive.people[0].sources[1].source.editorial_group = 'Independent publisher';
    expect(() => verifyPersonIdentityArchive(f.archive, f.now)).toThrow('PERSON_PUBLISHER_POLICY_REQUIRED');
  });
  it('refuses absent correspondence, broad national context and unreviewed same-name people', () => {
    const f = boundFixture(); f.archive.people[0].review.anchors[0].value = 'South Africa';
    expect(() => verifyPersonIdentityArchive(f.archive, f.now)).toThrow('PERSON_CORRESPONDENCE_PROOF_REQUIRED');
    f.archive.people[0].review.anchors[0].value = 'Another Initiative';
    expect(() => verifyPersonIdentityArchive(f.archive, f.now)).toThrow('PERSON_CORRESPONDENCE_PROOF_REQUIRED');
  });
  it('withdraws stale, revoked and modified archive evidence', () => {
    const f = boundFixture();
    expect(projectIdentitySource(f.source, f.now + 8 * 86400000)).toBeNull();
    f.source.receipt = { ...f.source.receipt, revoked: true }; expect(projectIdentitySource(f.source, f.now)).toBeNull();
    const altered = structuredClone(f.collection); altered.snapshot.records[0].name = 'Someone Else';
    expect(() => validatePersonCollection(altered, f.now)).toThrow('PERSON_COLLECTION_MISMATCH');
  });
  it('requires the exact reviewed candidate evidence digest', () => {
    const f = boundFixture(); f.archive.people[0].review.candidateSha256 = '0'.repeat(64);
    expect(() => verifyPersonIdentityArchive(f.archive, f.now)).toThrow('PERSON_RESEARCH_PROOF_REQUIRED');
  });
  it('sends only a fully verified request and validates the publication receipt', async () => {
    const f = boundFixture(), request = preparePersonPublication(f.collection, f.now);
    await expect(publishPersons({ rpc: async (_name, args) => ({ data: { publicationHash: args.p_request.publicationHash,
      publicationRevision: '1', replayed: false }, error: null }) }, f.collection, f.now))
      .resolves.toEqual({ publicationHash: request.publicationHash, publicationRevision: '1', replayed: false });
    await expect(publishPersons({ rpc: async () => ({ data: { publicationHash: '0'.repeat(64), replayed: false }, error: null }) }, f.collection, f.now)).rejects.toThrow();
  });
  it('allocates only a full literal name with corroborated local context, independent of office dates', () => {
    const f = boundFixture(), profile = projectIdentitySource(f.source, f.now)!;
    const decision = (text: string, name = f.name) => {
      const start = Array.from(text.slice(0, text.indexOf(name))).length;
      return allocateMention([profile], { text, contentSha256: sha256(text), name: { text: name, start, end: start + Array.from(name).length },
        context: { start: 0, end: Array.from(text).length }, publishedAt: '2020-01-01T00:00:00Z' }, f.now);
    };
    expect(decision('Jane Civic discussed RiverWatch.')).toMatchObject({ state: 'allocated', reason: 'source_verified_person_context' });
    expect(decision('Jane Civic discussed a different subject.').state).toBe('deferred');
    expect(decision('Jane Civic Jones discussed RiverWatch.').state).toBe('deferred');
    expect(decision('Jane Civic Municipality discussed RiverWatch.').state).toBe('deferred');
  });
});
