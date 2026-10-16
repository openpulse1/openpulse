import { sha256, stableJson, type RegistryRecord, type RegisterPolicy, type VerifiedProfile } from '../discovery';
import { loadArchivedInstitutionIdentities, type InstitutionIdentity } from '../institution-adapter';
import { archiveInstitutionSources, type InstitutionSourceArchive } from '../non-parliament-evidence';
import type { RegisterCollection } from './parliament';
import type { IdentitySource } from '../evidence';

export const INSTITUTION_REGISTER_ID = 'za-non-parliament-institutions';
/** Internal archive identifier, never projected as an external evidence citation. */
export const INSTITUTION_POLICY: RegisterPolicy = { registerId: INSTITUTION_REGISTER_ID,
  origin: 'urn:openpulse', pathPrefix: 'institution-archive', parserVersion: 'institution-source-archive-v1',
  maxAgeDays: 7, allowedTypes: ['institution'], enabled: true };
const verified = new WeakMap<RegisterCollection, { identities: readonly InstitutionIdentity[]; from: number; until: number }>();
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
function span(text: string, value: string) {
  const index = text.indexOf(value);
  if (index < 0) throw new Error('REGISTER_SPAN_MISSING');
  const start = Array.from(text.slice(0, index)).length;
  return { start, end: start + Array.from(value).length, text: value };
}
function buildRecord(identity: InstitutionIdentity, canonicalName: string): RegistryRecord {
  const recordText = `authority: ${identity.authorityUri}\ncanonical name: ${canonicalName}\n${identity.sourceText}`;
  return { recordId: identity.canonicalId, authorityId: identity.authorityUri, name: canonicalName,
    type: 'institution', role: null, recordText, nameEvidence: span(recordText, canonicalName),
    authorityIdEvidence: span(recordText, identity.authorityUri) };
}
export function buildInstitutionRegisterCollection(archive: InstitutionSourceArchive, now = Date.now()): RegisterCollection {
  const identities = loadArchivedInstitutionIdentities(archive, now);
  if (!identities.length || identities.length > 3) throw new Error('INVALID_INSTITUTION_REGISTER_SIZE');
  const observed = Math.min(...identities.map(identity => Date.parse(identity.observedAt)));
  const asOf = new Date(observed).toISOString();
  const raw = stableJson(archive);
  const snapshot = { registerId: INSTITUTION_REGISTER_ID, sourceUrl: 'urn:openpulse:institution-archive',
    sourceSha256: sha256(raw), retrievedAt: asOf, asOf, parserVersion: INSTITUTION_POLICY.parserVersion,
    records: identities.map(identity => buildRecord(identity, archive.package.entries.find(entry => entry.canonical_id === identity.canonicalId)!.current_name)) };
  const collection = freeze({ raw, snapshot, receipt: { registerId: INSTITUTION_REGISTER_ID,
    sourceUrl: snapshot.sourceUrl, sourceSha256: snapshot.sourceSha256, snapshotSha256: sha256(stableJson(snapshot)),
    retrievedAt: asOf, asOf, revoked: false } });
  verified.set(collection, { identities, from: Math.max(...identities.map(identity => Date.parse(identity.observedAt))),
    until: Math.min(...identities.map(identity => Date.parse(identity.expiresAt))) });
  return collection;
}
export function loadInstitutionRegisterCollection(packagePath: string, censusPath: string, manifestPath: string, now = Date.now()): RegisterCollection {
  return buildInstitutionRegisterCollection(archiveInstitutionSources(packagePath, censusPath, manifestPath, now), now);
}
export function validateInstitutionCollection(input: RegisterCollection, now = Date.now()): RegisterCollection {
  const prior = verified.get(input);
  if (prior && now >= prior.from && now < prior.until) return input;
  if (typeof input.raw !== 'string' || Buffer.byteLength(input.raw) > 8_000_000) throw new Error('INVALID_INSTITUTION_ARCHIVE');
  const rebuilt = buildInstitutionRegisterCollection(JSON.parse(input.raw), now);
  if (stableJson(rebuilt) !== stableJson(input)) throw new Error('REGISTER_ARCHIVE_MISMATCH');
  return rebuilt;
}
export function institutionCollectionIdentities(input: RegisterCollection, now = Date.now()): readonly InstitutionIdentity[] {
  return verified.get(validateInstitutionCollection(input, now))!.identities;
}

/** Current canonical proof plus source reconstruction, not a caller-issued trust flag. */
export function projectInstitutionSource(source: IdentitySource, now: number): VerifiedProfile | null {
  if (!source.institutionCollection || source.receipt.revoked || !source.policy.enabled || source.policy.registerId !== INSTITUTION_REGISTER_ID) return null;
  try {
    const collection = validateInstitutionCollection(source.institutionCollection, now);
    if (stableJson(source.snapshot) !== stableJson(collection.snapshot) || stableJson(source.receipt) !== stableJson(collection.receipt)) return null;
    const identity = institutionCollectionIdentities(collection, now).find(item => item.canonicalId === source.recordId);
    const record = collection.snapshot.records.find(item => item.recordId === source.recordId);
    if (!identity || !record) return null;
    const owners = source.existing.filter(item => item.authorityKeys.includes(identity.identityKey));
    if (owners.length !== 1 || owners[0].id !== identity.canonicalId || owners[0].type !== 'institution' || owners[0].name !== record.name
      || source.existing.some(item => item.id !== identity.canonicalId)) return null;
    return { identityKey: identity.identityKey, existingEntityId: identity.canonicalId, name: record.name,
      type: 'institution', role: null, expiresAt: identity.expiresAt,
      evidence: { sourceUrl: identity.authorityUri, sourceSha256: identity.sourceSha256,
        snapshotSha256: collection.receipt.snapshotSha256, recordId: record.recordId,
        asOf: identity.observedAt, recordText: identity.sourceText } };
  } catch { return null; }
}
