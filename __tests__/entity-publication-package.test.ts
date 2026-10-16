import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { authorityKey, sha256, stableJson } from '@/lib/entities/discovery';
import { parseParliamentMembers } from '@/lib/entities/connectors/parliament';
import { corpusSourceFor } from '@/lib/entities/corpus-discovery';
import { createObservation } from '@/lib/entities/observations';
import { buildAuthorityBinding, buildAuthorityBindings } from '@/lib/entities/connections';
import { PARLIAMENT_POLICY } from '@/lib/entities/connectors/parliament';
import { createPublicationContext, preparePublication, processPublicationObservations, publicationHash, publicationValueHash,
  proposeCanonicalId, serializePublication, verifyPublicationFiles, PUBLICATION_VERSION } from '@/lib/entities/publication-package';

const NOW = Date.parse('2026-10-13T08:00:00.000Z');
const CAPTURED = '2026-10-12T08:00:00.000Z';
const IMPLEMENTATION = sha256('synthetic-test-implementation');
const ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const SOURCE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY = authorityKey('za-parliament-members', '100');
const fixture = (file: string) => readFileSync(join(__dirname, 'fixtures/entity-publication', file), 'utf8');

function capture(raw = fixture('minimal-capture.html'), retrievedAt = CAPTURED, revoked = false) {
  const collection = parseParliamentMembers(raw, retrievedAt);
  return { raw, sourceUrl: collection.receipt.sourceUrl, retrievedAt, sourceSha256: collection.receipt.sourceSha256,
    snapshotSha256: collection.receipt.snapshotSha256, revoked };
}
function input() {
  return { registerCaptures: [capture()], canonicalEntities: [] as Array<{ id: string; name: string; type: 'person' | 'organization'; metadata?: { authorityKeys?: string[] } }>,
    observations: [] as unknown[], sourceRecords: [] as Array<{ table: 'knowledge_chunks'; row: Record<string, unknown> }>, implementationSha256: IMPLEMENTATION };
}
function observed(name = 'Test Person One') {
  const row = { id: SOURCE_ID, source_url: 'https://example.org/source.pdf', published_at: CAPTURED,
    content: `🔥 ${name} addressed Parliament in Gauteng.`, page_start: 7, page_end: 8 };
  const source = corpusSourceFor('knowledge_chunks', row)!;
  const observation = createObservation({ ...source, sourceRecordId: `${SOURCE_ID}:0`, contentSha256: sha256(source.text),
    name, start: 2, end: 2 + Array.from(name).length, extractionVersion: 'synthetic-observation-v1' });
  return { row, observation };
}

describe('publication identity planning', () => {
  it('retains existing context entities in the complete canonical census without proposing context identities', () => {
    const source = { ...input(), canonicalEntities: [{ id: ID, name: 'LGE 2026', type: 'context', metadata: null }] };
    const result = preparePublication(source, NOW);
    expect(result.manifest.inputs.canonicalEntityCount).toBe(1);
    expect(result.manifest.inputs.canonicalEntitiesSha256).toBe(publicationValueHash(source.canonicalEntities));
    expect(result.catalog.every(entry => entry.type === 'person')).toBe(true);
    expect(result.bindings.every(binding => binding.entityId !== ID)).toBe(true);
    expect(verifyPublicationFiles(serializePublication(result), IMPLEMENTATION, NOW)).toEqual(result);
    expect(() => preparePublication({ ...source, canonicalEntities: [{ ...source.canonicalEntities[0], type: 'unknown_type' }] }, NOW)).toThrow();
  });
  it('batch bindings retain single-builder proof checks and exact output without rechecking per record', () => {
    const collection = parseParliamentMembers(fixture('minimal-capture.html'), CAPTURED);
    const existing = [{ id: ID, name: 'Test Person One', type: 'person', authorityKeys: [KEY] },
      { id: OTHER_ID, name: 'Test Person Two', type: 'person', authorityKeys: [authorityKey('za-parliament-members', '200')] }];
    const source = { snapshot: collection.snapshot, receipt: collection.receipt, policy: PARLIAMENT_POLICY, existing };
    const requests = [{ recordId: '100', entityId: ID }, { recordId: '200', entityId: OTHER_ID }];
    expect(buildAuthorityBindings(source, requests, NOW)).toEqual(requests.map(request =>
      buildAuthorityBinding({ ...source, recordId: request.recordId }, request.entityId, NOW)));
    expect(() => buildAuthorityBindings({ ...source, existing: existing.map(entity => ({ ...entity, authorityKeys: [] })) }, requests, NOW))
      .toThrow('CANONICAL_AUTHORITY_PROOF_REQUIRED');
    expect(() => buildAuthorityBindings({ ...source, receipt: { ...source.receipt, revoked: true } }, requests, NOW))
      .toThrow('CANONICAL_AUTHORITY_PROOF_REQUIRED');
    expect(() => buildAuthorityBindings(source, [{ recordId: '100', entityId: OTHER_ID }], NOW)).toThrow('CANONICAL_AUTHORITY_PROOF_REQUIRED');
    expect(() => buildAuthorityBindings(source, [requests[0], requests[0]], NOW)).toThrow('INVALID_AUTHORITY_BINDING_BATCH');
    expect(() => buildAuthorityBindings(source, Array(501).fill(requests[0]), NOW)).toThrow('INVALID_AUTHORITY_BINDING_BATCH');
  });
  it('creates complete offline canonical proposals and dependent bindings without manual authority metadata', () => {
    const result = preparePublication(input(), NOW);
    expect(result.catalog).toHaveLength(2);
    expect(result.bindings).toHaveLength(2);
    for (const entry of result.catalog) {
      expect(entry.state).toBe('verified');
      expect(entry.existingEntityId).toBeNull();
      expect(entry.canonicalProposal).toEqual({ id: proposeCanonicalId(entry.identityKey), name: entry.name,
        type: 'person', metadata: { authorityKeys: [entry.identityKey] } });
      expect(entry.profile?.role).toBeNull();
      expect(result.bindings.find(binding => binding.identityKey === entry.identityKey)?.entityId).toBe(entry.canonicalProposal?.id);
    }
    expect(result.manifest.expectedCanonicalState).toMatchObject({ proposedEntities: 2, plannedBindings: 2, existingBindings: 0, requiresRevalidation: true });
    expect(result.manifest.clientPublicationEligible).toBe(false);
    expect(result.manifest.productionWrites).toBe(0);
  });

  it('reuses an established canonical authority key with real source proof', () => {
    const source = input();
    source.canonicalEntities.push({ id: ID, name: 'Test Person One', type: 'person', metadata: { authorityKeys: [KEY] } });
    const result = preparePublication(source, NOW);
    const entry = result.catalog.find(entry => entry.identityKey === KEY)!;
    expect(entry.state).toBe('verified');
    expect(entry.existingEntityId).toBe(ID);
    expect(entry.canonicalProposal).toBeNull();
    expect(result.bindings.find(binding => binding.identityKey === KEY)).toMatchObject({ entityId: ID,
      evidence: { name: 'Test Person One', recordText: '100\nTest Person One\nparty: ANC\nprovince: Gauteng\nnational: 0' } });
    expect(result.manifest.expectedCanonicalState).toMatchObject({ existingBindings: 1, plannedBindings: 1 });
  });

  it('defers a name-only canonical match without merging or inventing aliases', () => {
    const source = input();
    source.canonicalEntities.push({ id: ID, name: 'Test Person One', type: 'person' });
    const result = preparePublication(source, NOW);
    expect(result.catalog[0]).toMatchObject({ state: 'deferred', reason: 'existing_name_requires_resolution', canonicalProposal: null });
    expect(result.bindings).toHaveLength(1);
    expect(result.bindings.some(binding => binding.entityId === ID)).toBe(false);
  });

  it('defers conflicting authority bindings rather than overwriting one', () => {
    const source = input();
    for (const id of [ID, OTHER_ID]) source.canonicalEntities.push({ id, name: 'Test Person One', type: 'person', metadata: { authorityKeys: [KEY] } });
    expect(preparePublication(source, NOW).catalog[0]).toMatchObject({ state: 'deferred', reason: 'conflicting_authority_identity' });
  });

  it('rejects duplicate canonical UUID rows and malformed authority keys', () => {
    const source = input();
    source.canonicalEntities.push({ id: ID, name: 'Test Person One', type: 'person' }, { id: ID, name: 'Another Person', type: 'person' });
    expect(() => preparePublication(source, NOW)).toThrow('DUPLICATE_CANONICAL_ID');
    source.canonicalEntities = [{ id: ID, name: 'Test Person One', type: 'person', metadata: { authorityKeys: ['wrong-key'] } }];
    expect(() => preparePublication(source, NOW)).toThrow();
  });

  it('defers canonical type or identity changes even when an authority key exists', () => {
    const source = input();
    source.canonicalEntities.push({ id: ID, name: 'Test Person One', type: 'organization', metadata: { authorityKeys: [KEY] } });
    expect(preparePublication(source, NOW).catalog[0].reason).toBe('identity_change_requires_resolution');
  });

  it('defers occupied proposed IDs without adopting an unrelated canonical row', () => {
    const source = input();
    source.canonicalEntities.push({ id: proposeCanonicalId(KEY), name: 'Unrelated Person', type: 'person' });
    expect(preparePublication(source, NOW).catalog[0].reason).toBe('proposed_canonical_id_conflict');
  });

  it('keeps same-name authority records distinct and defers automatic canonical creation', () => {
    const source = input();
    source.registerCaptures = [capture(fixture('minimal-capture.html').replace('Test Person Two', 'Test Person One'))];
    const result = preparePublication(source, NOW);
    expect(new Set(result.catalog.map(entry => entry.identityKey)).size).toBe(2);
    expect(result.catalog.map(entry => entry.reason)).toEqual(['register_name_requires_resolution', 'register_name_requires_resolution']);
    expect(result.bindings).toHaveLength(0);
  });

  it('preserves Unicode names and exact record evidence', () => {
    const source = input();
    source.registerCaptures = [capture(fixture('minimal-capture.html').replace('Test Person One', 'Zoë Dlamini'))];
    const result = preparePublication(source, NOW);
    expect(result.catalog[0].name).toBe('Zoë Dlamini');
    expect(result.bindings[0].evidence.recordText).toContain('100\nZoë Dlamini\nparty: ANC');
    expect(result.catalog[0].profile?.role).toBeNull();
  });

  it('matches an independent SHA-256 UUIDv8 reference vector and rejects non-authority digests', () => {
    expect(proposeCanonicalId('0'.repeat(64))).toBe('32680d6f-80da-80e5-a6bc-dae52f51a626');
    expect(proposeCanonicalId(KEY)).not.toBe(proposeCanonicalId(sha256('another authority')));
    expect(() => proposeCanonicalId('abc123')).toThrow();
  });
});

describe('source versions and freshness', () => {
  it.each(['sourceSha256', 'snapshotSha256'] as const)('rejects changed %s receipts', field => {
    const source = input(); source.registerCaptures[0][field] = '0'.repeat(64);
    expect(() => preparePublication(source, NOW)).toThrow('CAPTURE_RECEIPT_MISMATCH');
  });
  it('rejects missing timestamps, hashes and unsupported policies', () => {
    const source = input();
    expect(() => preparePublication({ ...source, registerCaptures: [{ raw: source.registerCaptures[0].raw }] }, NOW)).toThrow();
    expect(() => preparePublication({ ...source, policy: { registerId: 'other', enabled: true, maxAgeDays: 7 } }, NOW)).toThrow();
    expect(() => preparePublication({ ...source, policy: { registerId: 'za-parliament-members', enabled: true, maxAgeDays: 365 } }, NOW)).toThrow();
  });
  it('keeps stale records in the catalog and deferrals with matching counts and source-derived expiry', () => {
    const source = input(); source.registerCaptures = [capture(undefined, '2020-01-01T00:00:00.000Z')];
    const result = preparePublication(source, NOW);
    expect(result.catalog).toHaveLength(2);
    expect(result.catalog.every(entry => entry.reason === 'source_stale_or_future_dated')).toBe(true);
    expect(result.manifest.outputs).toMatchObject({ catalogCount: 2, deferredCount: 2, deferralCount: 2, bindingCount: 0 });
    expect(result.manifest.expiry).toBe('2020-01-08T00:00:00.000Z');
    expect(() => verifyPublicationFiles(serializePublication(result), IMPLEMENTATION, NOW)).toThrow('PUBLICATION_EXPIRED');
  });
  it.each(['disabled', 'revoked', 'future', 'expiry'] as const)('withholds %s identities', condition => {
    const source = input();
    let options: unknown = source;
    if (condition === 'disabled') options = { ...source, policy: { registerId: 'za-parliament-members', enabled: false, maxAgeDays: 7 } };
    if (condition === 'revoked') source.registerCaptures[0].revoked = true;
    if (condition === 'future') source.registerCaptures = [capture(undefined, '2026-10-14T08:00:00.000Z')];
    const now = condition === 'expiry' ? Date.parse('2026-10-19T08:00:00.000Z') : NOW;
    const result = preparePublication(options, now);
    expect(result.catalog).toHaveLength(2);
    expect(result.catalog.every(entry => entry.state === 'deferred')).toBe(true);
    expect(result.bindings).toHaveLength(0);
    expect(result.deferrals).toHaveLength(2);
  });
  it('a revoked current head withdraws old versions instead of falling back to older proof', () => {
    const source = input();
    source.registerCaptures.push(capture(undefined, '2026-10-13T07:00:00.000Z', true));
    const result = preparePublication(source, NOW);
    expect(result.catalog).toHaveLength(4);
    expect(result.catalog.slice(0, 2).every(entry => entry.reason === 'superseded_capture')).toBe(true);
    expect(result.catalog.slice(2).every(entry => entry.reason === 'source_not_enabled')).toBe(true);
    expect(result.bindings).toHaveLength(0);
  });
  it('rejects duplicate captures and conflicting simultaneous heads', () => {
    const source = input(); source.registerCaptures.push(source.registerCaptures[0]);
    expect(() => preparePublication(source, NOW)).toThrow('DUPLICATE_CAPTURE');
    source.registerCaptures[1] = capture(fixture('minimal-capture.html').replace('Test Person One', 'Another Person'));
    expect(() => preparePublication(source, NOW)).toThrow('REGISTER_HEAD_CONFLICT');
  });
});

describe('observation accounting and source integrity', () => {
  it('preserves valid source observations as explicit undated deferrals, without invented roles', () => {
    const source = input(); const { row, observation } = observed();
    source.observations = [observation]; source.sourceRecords = [{ table: 'knowledge_chunks', row }];
    const result = preparePublication(source, NOW);
    expect(result.connections).toHaveLength(0);
    expect(result.deferrals).toEqual([{ kind: 'observation', inputIndex: 0, observationId: observation.id,
      name: observation.name, sourceRecordId: `${SOURCE_ID}:0`, reason: 'undated_identity', detail: 'undated_identity' }]);
    expect(source.observations[0]).toEqual(observation);
    expect(observation.start).toBe(2);
    expect(observation.pageStart).toBe(7);
    expect(observation.pageEnd).toBe(8);
  });
  it.each(['content', 'source_url', 'published_at', 'page_start'] as const)('withholds changed source %s', field => {
    const source = input(); const { row, observation } = observed();
    const changed = { ...row, [field]: field === 'page_start' ? 6 : 'changed' };
    source.observations = [observation]; source.sourceRecords = [{ table: 'knowledge_chunks', row: changed }];
    expect(preparePublication(source, NOW).deferrals[0].reason).toBe('source_record_changed_or_unsupported');
  });
  it('accounts for absent source exports and rejects duplicate source keys', () => {
    const source = input(); const { row, observation } = observed(); source.observations = [observation];
    expect(preparePublication(source, NOW).deferrals[0].reason).toBe('source_record_not_exported');
    source.sourceRecords = [{ table: 'knowledge_chunks', row }, { table: 'knowledge_chunks', row }];
    expect(() => preparePublication(source, NOW)).toThrow('DUPLICATE_SOURCE_RECORD');
  });
  it('accounts for invalid payloads, forged flags and non-live source identifiers', () => {
    const source = input(); const { observation } = observed();
    source.observations = [null, {}, { ...observation, clientVisible: true }, { ...observation, id: '0'.repeat(64) },
      createObservation({ ...Object.fromEntries(Object.entries(observation).filter(([key]) => !['id', 'state', 'clientVisible', 'version', 'normalizedName'].includes(key))),
        sourceRecordId: sha256('offline-trial-id') })];
    const result = preparePublication(source, NOW);
    expect(result.deferrals).toHaveLength(5);
    expect(result.deferrals.every(deferral => deferral.reason === 'invalid_observation')).toBe(true);
  });
  it('accounts for exact duplicates and rejects different bodies sharing an observation ID', () => {
    const source = input(); const { row, observation } = observed();
    source.observations = [observation, observation]; source.sourceRecords = [{ table: 'knowledge_chunks', row }];
    expect(preparePublication(source, NOW).deferrals.map(deferral => deferral.reason)).toEqual(['undated_identity', 'duplicate_observation']);
    source.observations[1] = { ...observation, sourceUrl: 'https://example.org/other.pdf' };
    expect(() => preparePublication(source, NOW)).toThrow('OBSERVATION_REPLAY_CONFLICT');
  });
  it('processes exactly a requested bounded range without losing the remaining inputs', () => {
    const source = input(); source.observations = [null, {}, null];
    const context = createPublicationContext(source, NOW);
    expect(processPublicationObservations(context, 1, 1).deferrals).toMatchObject([{ inputIndex: 1 }]);
    expect(() => processPublicationObservations(context, 2, 2)).toThrow('INVALID_OBSERVATION_RANGE');
  });
});

describe('artifact verification', () => {
  it('streamed hashing preserves exact stable JSON bytes across buffer boundaries and Unicode escapes', () => {
    const value = Array.from({ length: 1000 }, (_, index) => ({ z: ['🔥', 'Zoë', '"\\\n', true, null, index],
      a: { second: 'β'.repeat(40), first: index } }));
    expect(publicationValueHash(value)).toBe(sha256(stableJson(value)));
    expect(() => publicationValueHash({ unsupported: undefined })).toThrow('NON_JSON_VALUE');
    const context = createPublicationContext(input(), NOW);
    expect(context.inputSha256).toBe(sha256(stableJson(context.input)));
  });
  it('round-trips all artifact contents with deterministic bytes and source-derived expiry', () => {
    const first = preparePublication(input(), NOW);
    const later = preparePublication(input(), NOW + 60_000);
    expect(serializePublication(first)).toEqual(serializePublication(later));
    expect(publicationHash(first)).toBe(publicationHash(later));
    expect(verifyPublicationFiles(serializePublication(first), IMPLEMENTATION, NOW)).toEqual(first);
    expect(first.manifest.version).toBe(PUBLICATION_VERSION);
  });
  it('detects same-count output mutation and metadata-only manifest mutation', () => {
    const result = preparePublication(input(), NOW); const original = publicationHash(result);
    result.catalog[0].name = 'Changed Name';
    expect(publicationHash(result)).not.toBe(original);
    const files = serializePublication(preparePublication(input(), NOW));
    files.set('catalog.jsonl', files.get('catalog.jsonl')!.replace('Test Person One', 'Changed Name'));
    expect(() => verifyPublicationFiles(files, IMPLEMENTATION, NOW)).toThrow('PUBLICATION_CONTENT_MISMATCH');
    const metadata = serializePublication(preparePublication(input(), NOW));
    const manifest = JSON.parse(metadata.get('manifest.json')!); manifest.inputs.canonicalEntitiesSha256 = '0'.repeat(64);
    metadata.set('manifest.json', stableJson(manifest) + '\n');
    expect(() => verifyPublicationFiles(metadata, IMPLEMENTATION, NOW)).toThrow('PUBLICATION_HASH_MISMATCH');
  });
  it('rejects missing empty files, changed implementation and expired packages', () => {
    const result = preparePublication(input(), NOW); const files = serializePublication(result);
    files.delete('connections.jsonl');
    expect(() => verifyPublicationFiles(files, IMPLEMENTATION, NOW)).toThrow('PUBLICATION_FILE_MISSING');
    expect(() => verifyPublicationFiles(serializePublication(result), '0'.repeat(64), NOW)).toThrow('PUBLICATION_IMPLEMENTATION_CHANGED');
    expect(() => verifyPublicationFiles(serializePublication(result), IMPLEMENTATION, Date.parse(result.manifest.expiry))).toThrow('PUBLICATION_EXPIRED');
  });
  it('binds changed canonical, observation and source bytes even with unchanged counts', () => {
    const source = input(); source.canonicalEntities = [{ id: ID, name: 'Unrelated Person', type: 'person' }];
    const original = preparePublication(source, NOW);
    source.canonicalEntities[0].name = 'Different Person';
    const changed = preparePublication(source, NOW);
    expect(original.manifest.outputs).toEqual(changed.manifest.outputs);
    expect(original.manifest.inputSha256).not.toBe(changed.manifest.inputSha256);
    expect(publicationHash(original)).not.toBe(publicationHash(changed));
  });
  it('exercises all 449 records in the retained real capture without creating historical dates', () => {
    const raw = readFileSync(join(__dirname, 'fixtures/entity-discovery/parliament-members-capture.html'), 'utf8');
    expect(sha256(raw)).toBe('938ccdf333cfed61954a5be83e7d865fad919a899d43a9c5a3609dd310498ec8');
    const source = input(); source.registerCaptures = [capture(raw)];
    const result = preparePublication(source, NOW);
    expect(result.catalog).toHaveLength(449);
    expect(result.manifest.outputs.verifiedCount + result.manifest.outputs.deferredCount).toBe(449);
    expect(result.catalog.filter(entry => entry.state === 'verified').every(entry => entry.profile?.role === null)).toBe(true);
    expect(result.connections).toHaveLength(0);
    expect(verifyPublicationFiles(serializePublication(result), IMPLEMENTATION, NOW)).toEqual(result);
  });
});
