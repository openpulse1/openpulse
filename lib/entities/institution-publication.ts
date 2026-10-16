import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { sha256, stableJson } from './discovery';
import { buildAuthorityBinding } from './connections';
import { INSTITUTION_POLICY, validateInstitutionCollection, institutionCollectionIdentities } from './connectors/institutions';
import type { RegisterCollection } from './connectors/parliament';
import type { InstitutionSourceArchive } from './non-parliament-evidence';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';

/** A prospective transaction: SQL checks the frozen canonical state before applying any correction. */
export function prepareInstitutionPublication(input: RegisterCollection, now = Date.now()) {
  const collection = validateInstitutionCollection(input, now);
  const archive = JSON.parse(collection.raw) as InstitutionSourceArchive;
  const identities = institutionCollectionIdentities(collection, now);
  const corrections = identities.map(identity => {
    const entry = archive.package.entries.find(item => item.canonical_id === identity.canonicalId)!;
    const record = collection.snapshot.records.find(item => item.recordId === identity.canonicalId)!;
    const binding = buildAuthorityBinding({ snapshot: collection.snapshot, receipt: collection.receipt,
      policy: INSTITUTION_POLICY, institutionCollection: collection, recordId: record.recordId,
      existing: [{ id: identity.canonicalId, name: entry.current_name, type: 'institution', authorityKeys: [identity.identityKey] }] }, identity.canonicalId, now);
    return { entityId: identity.canonicalId, expectedName: entry.current_name, expectedFingerprint: entry.current_fingerprint,
      newType: 'institution', binding };
  });
  const names = collection.snapshot.records.map(record => ({ identityKey: identities.find(identity => identity.canonicalId === record.recordId)!.identityKey,
    recordId: record.recordId, normalizedName: normalizeEntityName(record.name) }));
  const payload = { registerId: INSTITUTION_POLICY.registerId, versionId: collection.receipt.snapshotSha256,
    collection, names, corrections, manifest: { version: 'institution-publication-v1', packageSha256: archive.package.package_sha256,
      censusSha256: archive.package.census_sha256, identities: identities.map(identity => identity.identityKey) } };
  return { ...payload, publicationHash: sha256(stableJson(payload)) };
}

export async function publishInstitutions(db: SupabaseClient, collection: RegisterCollection, now = Date.now()) {
  const request = prepareInstitutionPublication(collection, now);
  const { data, error } = await db.rpc('publish_institution_correction', { p_request: request });
  if (error) throw new Error('INSTITUTION_PUBLICATION_FAILED', { cause: error });
  return z.object({ id: z.literal(request.publicationHash), publicationHash: z.literal(request.publicationHash), replayed: z.boolean() }).passthrough().parse(data);
}
