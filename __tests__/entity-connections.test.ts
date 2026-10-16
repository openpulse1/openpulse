import { describe, expect, it } from 'vitest';
import { authorityBindingSchema, buildAuthorityBinding, buildEvidenceConnection, evidenceConnectionSchema, parseStoredObservation } from '@/lib/entities/connections';
import { authorityKey, sha256, stableJson, type RegistrySnapshot } from '@/lib/entities/discovery';
import { parseParliamentMembers, PARLIAMENT_POLICY } from '@/lib/entities/connectors/parliament';
import { connectionFixtures, ENTITY_ID, OTHER_ENTITY_ID, identityFixture, NAME, sourceFixture } from './fixtures/entity-connections/cases';

describe('canonical authority proof', () => {
  it('binds a verified register record to an existing canonical authority key', () => {
    const { identity, binding, now } = connectionFixtures();
    expect(buildAuthorityBinding(identity, ENTITY_ID, now)).toEqual(binding);
    expect(binding.identityKey).toBe(authorityKey(PARLIAMENT_POLICY.registerId, '42'));
  });
  it.each([
    { entityId: OTHER_ENTITY_ID },
    { identityKey: sha256('another person') },
    { authorityId: 'another authority' },
    { versionId: sha256('another version') },
    { id: sha256('another binding') },
  ])('refuses forged cross-field binding: %j', change => {
    expect(() => authorityBindingSchema.parse({ ...connectionFixtures().binding, ...change })).toThrow();
  });
  it('refuses a matching name without an established authority key', () => {
    const source = identityFixture(); source.existing[0].authorityKeys = [];
    expect(() => buildAuthorityBinding(source, ENTITY_ID)).toThrow('CANONICAL_AUTHORITY_PROOF_REQUIRED');
  });
  it('refuses another canonical ID and revoked or stale evidence', () => {
    const { identity, now } = connectionFixtures();
    expect(() => buildAuthorityBinding(identity, OTHER_ENTITY_ID, now)).toThrow();
    identity.receipt.revoked = true;
    expect(() => buildAuthorityBinding(identity, ENTITY_ID, now)).toThrow();
    identity.receipt.revoked = false;
    expect(() => buildAuthorityBinding(identity, ENTITY_ID, now + 8 * 86400000)).toThrow();
  });
});

describe('accepted passage connections', () => {
  it('retains exact Unicode spans, source window, dates and physical pages', () => {
    const { identity, binding, now } = connectionFixtures();
    const { observation } = sourceFixture('knowledge_chunks', now, 1, 1399);
    const result = buildEvidenceConnection(observation, binding.identityKey, [identity], now);
    expect(result.sourceRecordId).toMatch(/:1000$/);
    expect(Array.from(observation.text).slice(result.spanStart, result.spanEnd).join('')).toBe(NAME);
    expect(result.pageStart).toBe(7); expect(result.pageEnd).toBe(8);
    expect(result.allocationVersionId).toBe(identity.receipt.snapshotSha256);
  });
  it.each(['articles', 'knowledge_chunks', 'pmg_content'] as const)('supports the actual %s observation format', table => {
    const { identity, binding, now } = connectionFixtures();
    const observation = sourceFixture(table, now).observation;
    expect(evidenceConnectionSchema.parse(buildEvidenceConnection(observation, binding.identityKey, [identity], now)).sourceIdentity).toBe(table);
  });
  it('refuses a caller-supplied reason or acceptance flag', () => {
    const { source, binding, now } = connectionFixtures();
    expect(() => buildEvidenceConnection(source.observation, binding.identityKey, 'name_and_dated_local_context' as never, now)).toThrow();
    expect(() => parseStoredObservation({ ...source.observation, state: 'allocated', clientVisible: true })).toThrow();
  });
  it.each([
    { id: sha256('forged observation') }, { contentSha256: sha256('forged text') },
    { start: 0 }, { sourceRecordId: 'not-a-source-id' }, { text: 'Changed passage' },
  ])('refuses invalid observation evidence: %j', change => {
    expect(() => parseStoredObservation({ ...connectionFixtures().source.observation, ...change })).toThrow();
  });
  it('refuses a wrong identity and ambiguous same-name identities', () => {
    const { identity, binding, source, now } = connectionFixtures();
    expect(() => buildEvidenceConnection(source.observation, sha256('wrong identity'), [identity], now)).toThrow();
    const other = identityFixture(now, '43');
    expect(() => buildEvidenceConnection(source.observation, binding.identityKey, [identity, other], now)).toThrow('ALLOCATION_PROOF_REQUIRED');
  });
  it('refuses real undated Parliament records instead of inventing appointments', () => {
    const now = Date.now(); const timestamp = new Date(now - 60000).toISOString();
    const collection = parseParliamentMembers('<h1>All Members</h1><group-details member-count="1" members=\'{"a":[{"id":42,"full_name":"Zoë Dlamini","party":"Example","province":"Gauteng","national":1}]}\'></group-details>', timestamp);
    const key = authorityKey(collection.snapshot.registerId, '42');
    const source = { ...collection, policy: PARLIAMENT_POLICY, recordId: '42',
      existing: [{ id: ENTITY_ID, name: NAME, type: 'person', authorityKeys: [key] }] };
    expect(buildAuthorityBinding(source, ENTITY_ID, now).identityKey).toBe(key);
    expect(() => buildEvidenceConnection(sourceFixture('articles', now).observation, key, [source], now)).toThrow('ALLOCATION_PROOF_REQUIRED');
  });
  it('refuses a passage outside the role period and a changed page range', () => {
    const { identity, binding, now } = connectionFixtures();
    const { observation } = sourceFixture('knowledge_chunks', now);
    expect(() => buildEvidenceConnection(observation, binding.identityKey, [identity], now + 8 * 86400000)).toThrow();
    expect(() => evidenceConnectionSchema.parse({ ...connectionFixtures().connection, pageEnd: null })).toThrow();
    const snapshot = identity.snapshot as RegistrySnapshot;
    snapshot.records[0].role = null;
    identity.receipt.snapshotSha256 = sha256(stableJson(snapshot));
    expect(() => buildEvidenceConnection(observation, binding.identityKey, [identity], now)).toThrow('ALLOCATION_PROOF_REQUIRED');
  });
});
