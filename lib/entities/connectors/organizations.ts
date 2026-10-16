import { sha256, stableJson, type RegistryRecord, type RegisterPolicy, type VerifiedProfile } from '../discovery';
import { loadArchivedOrganizationIdentities, type InstitutionIdentity } from '../institution-adapter';
import { ORGANIZATION_REGISTER_ID, verifyOrganizationArchive, type OrganizationArchive } from '../organization-source';
import type { RegisterCollection } from './parliament';
import type { IdentitySource } from '../evidence';
export { ORGANIZATION_REGISTER_ID } from '../organization-source';
export const ORGANIZATION_POLICY: RegisterPolicy = { registerId: ORGANIZATION_REGISTER_ID, origin: 'urn:openpulse', pathPrefix: 'organization-archive',
    parserVersion: 'organization-source-archive-v1', maxAgeDays: 7, allowedTypes: ['political_party', 'company', 'institution', 'context'], enabled: true };
const verified = new WeakMap<RegisterCollection, {
    identities: readonly InstitutionIdentity[];
    archive: OrganizationArchive;
    from: number;
    until: number;
}>();
function freeze<T>(value: T): T { if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
} return value; }
function span(text: string, value: string) { const offset = text.indexOf(value); if (offset < 0) {
    throw new Error('ORGANIZATION_SPAN_MISSING');
} const start = Array.from(text.slice(0, offset)).length; return { start, end: start + Array.from(value).length, text: value }; }
export function buildOrganizationCollection(input: OrganizationArchive, now = Date.now()): RegisterCollection {
    const archive = verifyOrganizationArchive(input, now), identities = loadArchivedOrganizationIdentities(archive, now);
    if (!identities.length || identities.length > 1000)
        throw new Error('ORGANIZATION_REGISTER_EMPTY_OR_TOO_LARGE');
    const raw = stableJson(archive), asOf = new Date(Math.min(...identities.map(e => Date.parse(e.observedAt)))).toISOString();
    const records: RegistryRecord[] = archive.identities.map(proof => {
        const text = `authority: ${proof.authorityId}\ncanonical name: ${proof.canonicalName}\n${proof.sourceText}`;
        return { recordId: proof.canonicalId, authorityId: proof.authorityId, name: proof.canonicalName, type: proof.type, role: null, recordText: text,
            nameEvidence: span(text, proof.canonicalName), authorityIdEvidence: span(text, proof.authorityId) };
    });
    const snapshot = { registerId: ORGANIZATION_REGISTER_ID, sourceUrl: 'urn:openpulse:organization-archive', sourceSha256: sha256(raw), retrievedAt: asOf, asOf,
        parserVersion: ORGANIZATION_POLICY.parserVersion, records };
    const collection = freeze({ raw, snapshot, receipt: { registerId: ORGANIZATION_REGISTER_ID, sourceUrl: snapshot.sourceUrl, sourceSha256: snapshot.sourceSha256,
            snapshotSha256: sha256(stableJson(snapshot)), retrievedAt: asOf, asOf, revoked: false } });
    verified.set(collection, { identities, archive, from: Math.max(...identities.map(e => Date.parse(e.observedAt))), until: Math.min(...identities.map(e => Date.parse(e.expiresAt))) });
    return collection;
}
export function validateOrganizationCollection(input: RegisterCollection, now = Date.now()): RegisterCollection {
    const prior = verified.get(input);
    if (prior && now >= prior.from && now < prior.until)
        return input;
    if (typeof input.raw !== 'string' || Buffer.byteLength(input.raw) > 16000000)
        throw new Error('ORGANIZATION_ARCHIVE_TOO_LARGE');
    const rebuilt = buildOrganizationCollection(JSON.parse(input.raw), now);
    if (stableJson(rebuilt) !== stableJson(input))
        throw new Error('ORGANIZATION_COLLECTION_MISMATCH');
    return rebuilt;
}
export function organizationCollectionIdentities(input: RegisterCollection, now = Date.now()) { return verified.get(validateOrganizationCollection(input, now))!.identities; }
export function projectOrganizationSource(source: IdentitySource, now: number): VerifiedProfile | null {
    if (!source.organizationCollection || source.receipt.revoked || !source.policy.enabled || source.policy.registerId !== ORGANIZATION_REGISTER_ID)
        return null;
    try {
        const collection = validateOrganizationCollection(source.organizationCollection, now), cache = verified.get(collection)!;
        if (stableJson(source.snapshot) !== stableJson(collection.snapshot) || stableJson(source.receipt) !== stableJson(collection.receipt))
            return null;
        const proof = cache.archive.identities.find(e => e.canonicalId === source.recordId);
        if (!proof)
            return null;
        const owners = source.existing.filter(e => e.authorityKeys.includes(proof.identityKey));
        if (owners.length !== 1 || owners[0].id !== proof.canonicalId || owners[0].type !== proof.type || owners[0].name !== proof.canonicalName
            || source.existing.some(e => e.id !== proof.canonicalId))
            return null;
        return { identityKey: proof.identityKey, existingEntityId: proof.canonicalId, name: proof.canonicalName, type: proof.type, role: null, expiresAt: proof.expiresAt,
            evidence: { sourceUrl: proof.sourceUrl, sourceSha256: proof.sourceSha256, snapshotSha256: collection.receipt.snapshotSha256,
                recordId: proof.canonicalId, asOf: proof.observedAt, recordText: proof.sourceText } };
    }
    catch {
        return null;
    }
}
