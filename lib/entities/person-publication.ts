import { z } from 'zod';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { sha256, stableJson } from './discovery';
import { buildAuthorityBinding } from './connections';
import { PERSON_POLICY, validatePersonCollection, personCollectionProfiles } from './connectors/people';
import { personIdentityKey, personPublicationRevisionSchema, verifyPersonIdentityArchive, type PersonIdentityArchive } from './person-identity';
import type { RegisterCollection } from './connectors/parliament';

interface PersonNameSurface {
  identityKey: string; recordId: string; value: string; normalizedName: string;
  kind: 'canonical' | 'alias'; sourceIds: string[];
}
function publicationNameSurfaces(person: PersonIdentityArchive['people'][number]): PersonNameSurface[] {
  const identityKey = personIdentityKey(person.review.canonicalId);
  return [{ identityKey, recordId: person.review.canonicalId, value: person.entity.canonical_name,
    normalizedName: normalizeEntityName(person.entity.canonical_name), kind: 'canonical',
    sourceIds: person.entity.checks.filter(check => check.purpose === 'identity').map(check => check.source_id) },
  ...(person.review.aliases ?? []).map(alias => ({ identityKey, recordId: person.review.canonicalId,
    value: alias.value, normalizedName: normalizeEntityName(alias.value), kind: 'alias' as const, sourceIds: alias.sourceIds }))];
}

export function preparePersonPublication(input: RegisterCollection, now = Date.now()) {
  const collection = validatePersonCollection(input, now), archive = verifyPersonIdentityArchive(JSON.parse(collection.raw), now);
  const corrections = personCollectionProfiles(collection, now).map(profile => ({ entityId: profile.existingEntityId!,
    expected: archive.people.find(person => person.review.canonicalId === profile.existingEntityId)!.review.expected,
    expectedRevision: archive.people.find(person => person.review.canonicalId === profile.existingEntityId)!.review.expectedPublicationRevision ?? null,
    binding: buildAuthorityBinding({ snapshot: collection.snapshot, receipt: collection.receipt, policy: PERSON_POLICY,
      personCollection: collection, recordId: profile.existingEntityId!, existing: [{ id: profile.existingEntityId!, name: profile.name,
        type: 'person', authorityKeys: [profile.identityKey] }] }, profile.existingEntityId!, now) }));
  const names = collection.snapshot.records.map(record => ({ recordId: record.recordId,
    identityKey: corrections.find(row => row.entityId === record.recordId)!.binding.identityKey, normalizedName: normalizeEntityName(record.name) }));
  const nameSurfaces = archive.people.flatMap(publicationNameSurfaces);
  const payload = { registerId: PERSON_POLICY.registerId, versionId: collection.receipt.snapshotSha256, collection, names, nameSurfaces, corrections,
    manifest: { version: 'person-publication-v2', registerId: PERSON_POLICY.registerId,
      versionId: collection.receipt.snapshotSha256, identities: corrections.map(row => row.binding.identityKey) } };
  return { ...payload, publicationHash: sha256(stableJson(payload)) };
}
export type PersonPublicationRequest = ReturnType<typeof preparePersonPublication>;
export interface PersonPublicationTransport {
  rpc(name: 'publish_person_identities', args: { p_request: ReturnType<typeof preparePersonPublication> }): PromiseLike<{ data: unknown; error: unknown }>;
}
export async function publishPersons(db: PersonPublicationTransport, collection: RegisterCollection, now = Date.now()) {
  return submitPersonPublication(db, preparePersonPublication(collection, now));
}
/** Retry the frozen request, preserving its review dates and evidence bytes. SQL checks replay before freshness. */
export async function submitPersonPublication(db: PersonPublicationTransport, request: PersonPublicationRequest) {
  const { publicationHash, ...payload } = request;
  if (publicationHash !== sha256(stableJson(payload))) throw new Error('PERSON_PUBLICATION_HASH_MISMATCH');
  const { data, error } = await db.rpc('publish_person_identities', { p_request: request });
  if (error) throw new Error('PERSON_PUBLICATION_FAILED', { cause: error });
  return z.object({ publicationHash: z.literal(request.publicationHash), replayed: z.boolean(),
    publicationRevision: personPublicationRevisionSchema }).passthrough().parse(data);
}
