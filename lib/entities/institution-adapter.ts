import { verifyOrganizationArchive, ORGANIZATION_REGISTER_ID } from './organization-source';
import { type AllocationDecision, type PassageMention, sha256, stableJson } from './discovery';
import { verifyReconciliationPackage, verifyInstitutionSourceArchive, type ReconciliationPackage } from './non-parliament-evidence';

/** A source-verified identity candidate. Canonical publication remains a separate transaction. */
export interface InstitutionIdentity {
  registerId?: string;
  entityType?: 'political_party' | 'company' | 'institution' | 'context';
  geographicCode?: string | null;
  boundaryVersion?: string | null;
  canonicalId: string;
  identityKey: string;
  name: string;
  aliases: readonly string[];
  subtype: string;
  authorityUri: string;
  sourceText: string;
  sourceSha256: string;
  observedAt: string;
  expiresAt: string;
  packageSha256: string;
  expectedCanonicalFingerprint: string;
}
const issued = new WeakMap<InstitutionIdentity, string>();
const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();

/** Reissue only after full raw-source reconstruction; arbitrary identity objects cannot be blessed. */
export function loadArchivedInstitutionIdentities(input: unknown, now = Date.now()): readonly InstitutionIdentity[] {
  const archive = verifyInstitutionSourceArchive(input, now);
  return Object.freeze(archive.package.entries.flatMap(entry => identityForEntry(entry, archive.package)));
}

/** Organization identities are issued only after source-specific archive reconstruction. */
export function loadArchivedOrganizationIdentities(input: unknown, now = Date.now()): readonly InstitutionIdentity[] {
  const archive = verifyOrganizationArchive(input, now);
  return Object.freeze(archive.identities.map(proof => {
    const identity: InstitutionIdentity = Object.freeze({ canonicalId: proof.canonicalId, identityKey: proof.identityKey,
      name: proof.name, aliases: Object.freeze([...proof.aliases]), subtype: proof.type,
      registerId: ORGANIZATION_REGISTER_ID, entityType: proof.type, authorityUri: proof.authorityId,
      geographicCode:proof.geographicCode,boundaryVersion:proof.boundaryVersion,
      sourceText: proof.sourceText, sourceSha256: proof.sourceSha256, observedAt: proof.observedAt,
      expiresAt: proof.expiresAt, packageSha256: sha256(stableJson(archive)),
      expectedCanonicalFingerprint: sha256(stableJson(proof.expected)) });
    issued.set(identity, sha256(stableJson(identity)));
    return identity;
  }));
}

/** Offline adapter: re-extract retained bytes before issuing immutable candidates. Never call in chat. */
export function loadInstitutionIdentities(packagePath: string, censusPath: string, manifestPath: string, now = Date.now()): readonly InstitutionIdentity[] {
  const verified = verifyReconciliationPackage(packagePath, censusPath, manifestPath, now);
  if (!verified.valid || !verified.package) throw new Error(`INSTITUTION_PACKAGE_INVALID:${verified.errors.join(',')}`);
  return Object.freeze(verified.package.entries.flatMap(entry => identityForEntry(entry, verified.package!)));
}

function identityForEntry(entry: ReconciliationPackage['entries'][number], pkg: ReconciliationPackage): InstitutionIdentity[] {
  if (!['supported', 'unchanged'].includes(entry.disposition) || entry.proposed_type !== 'institution' || !entry.identity) return [];
  const proof = pkg.sources.filter(source => entry.identity!.source_keys.includes(source.key));
  if (!proof.length || proof.some(source => source.state !== 'available' || !source.extraction)) throw new Error('INSTITUTION_SOURCE_INCOMPLETE');
  const primary = proof.find(source => source.source_url === entry.identity!.authority_uri)?.extraction;
  if (!primary) throw new Error('INSTITUTION_AUTHORITY_SOURCE_MISSING');
  const identity: InstitutionIdentity = Object.freeze({
    canonicalId: entry.canonical_id, identityKey: entry.identity.identity_key,
    name: entry.identity.official_name, aliases: Object.freeze([...entry.identity.aliases]), subtype: entry.identity.subtype,
    authorityUri: entry.identity.authority_uri, sourceText: primary.source_text, sourceSha256: primary.source_sha256,
    observedAt: primary.retrieved_at,
    expiresAt: new Date(Math.min(...proof.map(source => Date.parse(source.extraction!.expires_at)))).toISOString(),
    packageSha256: pkg.package_sha256, expectedCanonicalFingerprint: entry.current_fingerprint,
  });
  issued.set(identity, sha256(stableJson(identity)));
  return [identity];
}

function current(identity: InstitutionIdentity, now: number): boolean {
  return issued.get(identity) === sha256(stableJson(identity)) && Date.parse(identity.observedAt) <= now && now < Date.parse(identity.expiresAt);
}

/** Query recognition uses only issued official names and aliases with complete word boundaries. */
export function findInstitutionQueryIdentities(identities: readonly InstitutionIdentity[], query: string, now = Date.now()): string[] {
  if (!Number.isFinite(now) || query.length > 4000) return [];
  const words = ` ${normalize(query).replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  const literalWords = ` ${query.normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu,' ')} `;
  const matched = identities.filter(identity => current(identity, now) && [identity.name, ...identity.aliases].some(name =>
    words.includes(` ${normalize(name).replace(/[^\p{L}\p{N}]+/gu, ' ')} `)
      && (!/^[A-Z]{2,4}$/.test(name) || literalWords.includes(` ${name} `))));
  const owners = new Map<string, Set<string>>();
  for (const identity of identities.filter(item => current(item, now))) {
    for (const name of [identity.name, ...identity.aliases]) {
      const key = normalize(name), set = owners.get(key) ?? new Set<string>();
      set.add(identity.identityKey); owners.set(key, set);
    }
  }
  return [...new Set(matched.filter(identity => [identity.name, ...identity.aliases].every(name => owners.get(normalize(name))!.size === 1))
    .map(identity => identity.identityKey))].slice(0, 4);
}

/** Conservative corpus attribution: an alias needs its official full name in the same local passage. */
export function allocateInstitutionMention(identities: readonly InstitutionIdentity[], mention: PassageMention, now = Date.now()): AllocationDecision {
  const reject = (reason: string): AllocationDecision => ({ state: 'deferred', reason, identityKey: null });
  const published = Date.parse(mention.publishedAt);
  if (!Number.isFinite(now) || !Number.isFinite(published) || published > now) return reject('invalid_passage_date');
  if (mention.text.length > 10000 || sha256(mention.text) !== mention.contentSha256) return reject('passage_evidence_mismatch');
  const chars = Array.from(mention.text), span = mention.name;
  if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start || span.end > chars.length
    || chars.slice(span.start, span.end).join('') !== span.text) return reject('passage_evidence_mismatch');
  if (!Number.isInteger(mention.context.start) || !Number.isInteger(mention.context.end) || mention.context.start < 0
    || mention.context.end > chars.length || mention.context.start > span.start || mention.context.end < span.end
    || mention.context.end - mention.context.start > 2000) return reject('invalid_local_context');
  if (/[\p{L}\p{N}]/u.test(chars[span.start - 1] ?? '') || /[\p{L}\p{N}]/u.test(chars[span.end] ?? '')) return reject('embedded_name');
  const suffix = chars.slice(span.end, Math.min(mention.context.end, span.end + 80)).join('');
  if (/^\s+(?:Municipality|School|University|Foundation)\b/iu.test(suffix)) return reject('different_named_organization');
  const context = normalize(chars.slice(mention.context.start, mention.context.end).join(''));
  const matches = identities.filter(identity => {
    if (!current(identity, now)) return false;
    if(identity.entityType==='context'){
      const local=` ${context.replace(/[^\p{L}\p{N}]+/gu,' ')} `;
      if(!identity.geographicCode||!identity.boundaryVersion||[identity.geographicCode,identity.boundaryVersion]
        .some(value=>!local.includes(` ${normalize(value).replace(/[^\p{L}\p{N}]+/gu,' ')} `)))return false;
    }
    if (normalize(span.text) === normalize(identity.name)) return true;
    return identity.aliases.some(alias => normalize(alias) === normalize(span.text)
      && (!/^[A-Z]{2,4}$/.test(alias) || span.text === alias))
      && ` ${context.replace(/[^\p{L}\p{N}]+/gu, ' ')} `.includes(` ${normalize(identity.name)} `);
  });
  const keys = [...new Set(matches.map(identity => identity.identityKey))];
  if (keys.length !== 1) return reject(keys.length ? 'ambiguous_institution_identity' : 'insufficient_institution_context');
  return { state: 'allocated', identityKey: keys[0], reason: matches[0].registerId === ORGANIZATION_REGISTER_ID
    ? 'source_verified_organization_context' : 'source_verified_institution_context' };
}
