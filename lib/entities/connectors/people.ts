import { sha256, stableJson, type RegisterPolicy, type RegistryRecord, type VerifiedProfile } from '../discovery';
import { PERSON_REGISTER_ID, PERSON_MAX_AGE_DAYS, verifyPersonIdentityArchive, personIdentityKey, personIdentityEvidence, reviewedPersonAliases, type PersonIdentityArchive } from '../person-identity';
import type { RegisterCollection } from './parliament';
import type { IdentitySource } from '../evidence';

export { PERSON_REGISTER_ID } from '../person-identity';
export const PERSON_POLICY: RegisterPolicy = { registerId: PERSON_REGISTER_ID, origin: 'urn:openpulse', pathPrefix: 'person-archive',
  parserVersion: 'person-identity-archive-v1', maxAgeDays: PERSON_MAX_AGE_DAYS, allowedTypes: ['person'], enabled: true };
const issued = new WeakMap<RegisterCollection, { archive: PersonIdentityArchive; from: number; until: number }>();
function freeze<T>(input: T): T { if (input && typeof input === 'object') { Object.values(input).forEach(freeze); Object.freeze(input); } return input; }
function span(text: string, value: string) {
  const offset = text.indexOf(value);
  if (offset < 0) throw new Error('PERSON_REGISTER_SPAN_MISSING');
  const start = Array.from(text.slice(0, offset)).length;
  return { start, end: start + Array.from(value).length, text: value };
}
export function buildPersonCollection(input: PersonIdentityArchive, now = Date.now()): RegisterCollection {
  const archive = verifyPersonIdentityArchive(input, now), raw = stableJson(archive);
  const dates = archive.people.flatMap(person => person.sources.map(source => Date.parse(source.source.collected_at)));
  const asOf = new Date(Math.min(...dates)).toISOString();
  const records: RegistryRecord[] = archive.people.map(person => {
    const authorityId = 'person:' + person.review.canonicalId;
    const recordText = `authority: ${authorityId}\ncanonical name: ${person.entity.canonical_name}\n${personIdentityEvidence(person)[0].text}`;
    return { recordId: person.review.canonicalId, authorityId, name: person.entity.canonical_name, type: 'person', role: null,
      recordText, nameEvidence: span(recordText, person.entity.canonical_name), authorityIdEvidence: span(recordText, authorityId) };
  });
  const snapshot = { registerId: PERSON_REGISTER_ID, sourceUrl: 'urn:openpulse:person-archive', sourceSha256: sha256(raw), retrievedAt: asOf,
    asOf, parserVersion: PERSON_POLICY.parserVersion, records };
  const collection = freeze({ raw, snapshot, receipt: { registerId: PERSON_REGISTER_ID, sourceUrl: snapshot.sourceUrl,
    sourceSha256: snapshot.sourceSha256, snapshotSha256: sha256(stableJson(snapshot)), retrievedAt: asOf, asOf, revoked: false } });
  issued.set(collection, { archive, from: Math.max(...dates, ...archive.people.map(person => Date.parse(person.review.reviewedAt))),
    until: Math.min(...dates) + PERSON_MAX_AGE_DAYS * 86400000 });
  return collection;
}
export function validatePersonCollection(input: RegisterCollection, now = Date.now()): RegisterCollection {
  const previous = issued.get(input);
  if (previous && now >= previous.from && now < previous.until) return input;
  if (typeof input.raw !== 'string' || Buffer.byteLength(input.raw) > 12_000_000) throw new Error('PERSON_ARCHIVE_LIMIT');
  const rebuilt = buildPersonCollection(JSON.parse(input.raw), now);
  if (stableJson(rebuilt) !== stableJson(input)) throw new Error('PERSON_COLLECTION_MISMATCH');
  return rebuilt;
}
export function personCollectionProfiles(input: RegisterCollection, now = Date.now()): VerifiedProfile[] {
  const collection = validatePersonCollection(input, now), archive = issued.get(collection)!.archive;
  return archive.people.map(person => {
    const citations = personIdentityEvidence(person), first = citations[0];
    return { identityKey: personIdentityKey(person.review.canonicalId), existingEntityId: person.review.canonicalId,
      name: person.entity.canonical_name, type: 'person', role: null,
      personIdentity: { anchors: person.review.anchors.map(anchor => anchor.value), sources: citations },
      expiresAt: new Date(Math.min(...person.sources.map(source => Date.parse(source.source.collected_at))) + PERSON_MAX_AGE_DAYS * 86400000).toISOString(),
      evidence: { sourceUrl: first.sourceUrl, sourceSha256: first.sourceSha256, snapshotSha256: collection.receipt.snapshotSha256,
        recordId: person.review.canonicalId, asOf: first.collectedAt, recordText: first.text } };
  });
}
export function personCollectionNames(input: RegisterCollection, recordId: string, now = Date.now()): string[] {
  const collection = validatePersonCollection(input, now);
  const person = issued.get(collection)!.archive.people.find(row => row.review.canonicalId === recordId);
  if (!person) throw new Error('PERSON_REGISTER_IDENTITY_MISSING');
  return [person.entity.canonical_name, ...reviewedPersonAliases(person)];
}
export function projectPersonSource(source: IdentitySource, now: number): VerifiedProfile | null {
  if (!source.personCollection || source.receipt.revoked || !source.policy.enabled || source.policy.registerId !== PERSON_REGISTER_ID) return null;
  try {
    const collection = validatePersonCollection(source.personCollection, now);
    if (stableJson(source.snapshot) !== stableJson(collection.snapshot) || stableJson(source.receipt) !== stableJson(collection.receipt)) return null;
    const profile = personCollectionProfiles(collection, now).find(profile => profile.evidence.recordId === source.recordId);
    if (!profile || source.existing.length !== 1) return null;
    const owner = source.existing[0];
    if (owner.id !== profile.existingEntityId || owner.name !== profile.name || owner.type !== 'person' || !owner.authorityKeys.includes(profile.identityKey)) return null;
    return profile;
  } catch { return null; }
}
