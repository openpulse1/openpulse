import { sha256, stableJson, type RegistryRecord, type RegisterPolicy, type VerifiedProfile } from '../discovery';
import { loadArchivedInstitutionIdentities, type InstitutionIdentity } from '../institution-adapter';
import { archiveInstitutionSources, type InstitutionSourceArchive } from '../non-parliament-evidence';
import type { RegisterCollection } from './parliament';
import type { IdentitySource } from '../evidence';
import { parliamentNameKey } from './parliament-roster';

/** Capture candidates only. The parent column guides review of source-stated relationships. */
export const INSTITUTION_BODIES = ([
  { id: 'iec', officialName: 'Electoral Commission of South Africa', aliases: ['IEC', 'Independent Electoral Commission'], headTitle: 'Chairperson', parent: null, host: 'www.elections.org.za', existingRegisterRow: true },
  { id: 'saps', officialName: 'South African Police Service', aliases: ['SAPS'], headTitle: 'National Commissioner', parent: null, host: 'www.saps.gov.za' },
  { id: 'dpci', officialName: 'Directorate for Priority Crime Investigation', aliases: ['DPCI', 'Hawks'], headTitle: 'National Head', parent: 'saps', host: 'www.saps.gov.za' },
  { id: 'npa', officialName: 'National Prosecuting Authority', aliases: ['NPA', 'NPA in Gauteng'], headTitle: 'National Director of Public Prosecutions', parent: null, host: 'www.npa.gov.za' },
  { id: 'idac', officialName: 'Investigating Directorate Against Corruption', aliases: ['IDAC'], headTitle: 'Head', parent: 'npa', host: 'www.npa.gov.za' },
  { id: 'crime-intelligence', officialName: 'SAPS Crime Intelligence', aliases: ['Crime Intelligence'], headTitle: 'Divisional Commissioner', parent: 'saps', host: 'www.saps.gov.za' },
  { id: 'treasury', officialName: 'National Treasury', aliases: ['Treasury'], headTitle: 'Director-General', parent: null, host: 'www.treasury.gov.za' },
  { id: 'sars', officialName: 'South African Revenue Service', aliases: ['SARS'], headTitle: 'Commissioner', parent: null, host: 'www.sars.gov.za' },
  { id: 'siu', officialName: 'Special Investigating Unit', aliases: ['SIU'], headTitle: 'Head', parent: null, host: 'www.siu.org.za' },
  { id: 'dcs', officialName: 'Department of Correctional Services', aliases: ['DCS'], headTitle: 'National Commissioner', parent: null, host: 'www.dcs.gov.za' },
  { id: 'ssa', officialName: 'State Security Agency', aliases: ['SSA'], headTitle: 'Director-General', parent: null, host: 'www.ssa.gov.za' },
  { id: 'bma', officialName: 'Border Management Authority', aliases: ['BMA'], headTitle: 'Commissioner', parent: null, host: 'www.bma.gov.za', existingRegisterRow: true },
  { id: 'sahrc', officialName: 'South African Human Rights Commission', aliases: ['SAHRC'], headTitle: 'Chairperson', parent: null, host: 'www.sahrc.org.za' },
  { id: 'ipid', officialName: 'Independent Police Investigative Directorate', aliases: ['IPID'], headTitle: 'Executive Director', parent: null, host: 'www.ipid.gov.za' },
  { id: 'nicoc', officialName: 'National Intelligence Coordinating Committee', aliases: ['NICOC'], headTitle: 'Coordinator', parent: null, host: 'www.gov.za' },
  { id: 'agsa', officialName: 'Auditor-General of South Africa', aliases: ['AGSA'], headTitle: 'Auditor-General', parent: null, host: 'www.agsa.co.za' },
  { id: 'public-protector', officialName: 'Public Protector South Africa', aliases: ['Public Protector'], headTitle: 'Public Protector', parent: null, host: 'www.pprotect.org' },
  { id: 'jsc', officialName: 'Judicial Service Commission', aliases: ['JSC'], headTitle: 'Chairperson', parent: null, host: 'www.judiciary.org.za' },
] as const).map(body => ({ ...body, domainStatus: 'unconfirmed' as const }));

export const SAPS_TASK_TEAM = {
  id: 'saps-task-team',
  officialName: 'SAPS task team set up by General Masemola',
  aliases: ['Madlanga Task Team'],
  headTitle: null,
  parent: 'saps',
  host: 'www.saps.gov.za',
  domainStatus: 'unconfirmed',
} as const;

export const INSTITUTION_SUBJECTS = [...INSTITUTION_BODIES, SAPS_TASK_TEAM];

const APPOINTMENT_PATHS = [
  ['www.gov.za', ['/documents/notices/', '/news/media-statements/']],
  ['www.thepresidency.gov.za', ['/news/', '/media-statements/']],
  // Ministerial statements: the Justice Minister appoints the IDAC head.
  ['www.justice.gov.za', ['/m_statements/']],
] as const;

export const INSTITUTION_APPOINTMENT_HOSTS = APPOINTMENT_PATHS.map(([host]) => host);

export function isInstitutionAppointmentUrl(url: URL, bodyHost: string) {
  return url.hostname === bodyHost || APPOINTMENT_PATHS.some(([host, paths]) =>
    url.hostname === host && paths.some(path => url.pathname.startsWith(path)));
}

export function resolveInstitutionBody(mention: string, context = '') {
  const key = parliamentNameKey(mention);
  const contextKey = parliamentNameKey(context);
  if (key === 'ci' && ['saps', 'south african police service', 'saps crime intelligence', 'crime intelligence'].includes(contextKey)) {
    return INSTITUTION_BODIES.find(body => body.id === 'crime-intelligence') ?? null;
  }
  if (key === 'pp' && ['public protector', 'public protector south africa'].includes(contextKey)) {
    return INSTITUTION_BODIES.find(body => body.id === 'public-protector') ?? null;
  }
  const matches = INSTITUTION_SUBJECTS.filter(body => [body.id, body.officialName, ...body.aliases]
    .some(name => parliamentNameKey(name) === key));
  return matches.length === 1 ? matches[0]! : null;
}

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
