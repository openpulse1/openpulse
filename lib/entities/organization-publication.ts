import { z } from 'zod';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { sha256, stableJson } from './discovery';
import { buildAuthorityBinding } from './connections';
import { ORGANIZATION_POLICY, validateOrganizationCollection } from './connectors/organizations';
import type { RegisterCollection } from './connectors/parliament';
import type { OrganizationArchive } from './organization-source';
export function prepareOrganizationPublication(input: RegisterCollection, now = Date.now()) {
    const collection = validateOrganizationCollection(input, now), archive = JSON.parse(collection.raw) as OrganizationArchive;
    const corrections = archive.identities.map(proof => ({ entityId: proof.canonicalId, expected: proof.expected, newType: proof.type,
        binding: buildAuthorityBinding({ snapshot: collection.snapshot, receipt: collection.receipt, policy: ORGANIZATION_POLICY,
            organizationCollection: collection, recordId: proof.canonicalId, existing: [{ id: proof.canonicalId, name: proof.canonicalName, type: proof.type, authorityKeys: [proof.identityKey] }] }, proof.canonicalId, now) }));
    const names = collection.snapshot.records.map(record => ({ recordId: record.recordId, identityKey: archive.identities.find(e => e.canonicalId === record.recordId)!.identityKey, normalizedName: normalizeEntityName(record.name) }));
    const payload = { registerId: ORGANIZATION_POLICY.registerId, versionId: collection.receipt.snapshotSha256, collection, names, corrections,
        manifest: { version: 'organization-publication-v1', identities: archive.identities.map(e => e.identityKey) } };
    return { ...payload, publicationHash: sha256(stableJson(payload)) };
}
export interface OrganizationPublicationTransport {
    rpc(name: 'publish_organization_identities', args: {
        p_request: ReturnType<typeof prepareOrganizationPublication>;
    }): PromiseLike<{
        data: unknown;
        error: unknown;
    }>;
}
export async function publishOrganizations(db: OrganizationPublicationTransport, collection: RegisterCollection, now = Date.now()) {
    const request = prepareOrganizationPublication(collection, now);
    const { data, error } = await db.rpc('publish_organization_identities', { p_request: request });
    if (error)
        throw new Error('ORGANIZATION_PUBLICATION_FAILED', { cause: error });
    return z.object({ publicationHash: z.literal(request.publicationHash), replayed: z.boolean() }).passthrough().parse(data);
}
