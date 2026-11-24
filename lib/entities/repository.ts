import { createRegisterArchiveCache } from './register-archive-cache';
import { PERSON_POLICY, validatePersonCollection, personCollectionNames } from './connectors/people';
import { personPublicationRevisionSchema } from './person-identity';
import { personReadinessSchema, personRegisterDiagnosticSchema, personReadDiagnosticSchema, personReadFailure,
  personDiagnosticFromReadiness, personDiagnosticFromError, PersonReadUnavailableError, logPersonReadiness,
  type PersonReadiness, type PersonReadDiagnostic } from './person-readiness';
import { loadQueryReadSnapshot, snapshotCollection, type EntityQueryReadSnapshot } from './query-read-snapshot';
import { ORGANIZATION_POLICY, validateOrganizationCollection, organizationCollectionIdentities } from './connectors/organizations';
import { immutableIdentitySource, projectIdentitySource } from './identity-source';
import { loadAppointmentClaims, loadAppointmentEvidence } from './appointment-repository';
import { loadTenurePassages } from './tenure-passages';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { authorityKey, primaryBindingOrder, sha256, type ExistingIdentity, type VerifiedProfile, type RegisterPolicy } from './discovery';
import { PARLIAMENT_POLICY, validateCollection, type RegisterCollection } from './connectors/parliament';
import { INSTITUTION_POLICY, validateInstitutionCollection, institutionCollectionIdentities } from './connectors/institutions';
import { allocateInstitutionMention, findInstitutionQueryIdentities, type InstitutionIdentity } from './institution-adapter';
import type { EntityEvidenceRepository, IdentitySource } from './evidence';
import type { DiscoveryObservation } from './observations';
import { parseStoredObservation } from './connections';
import { CORPUS_SOURCES, CORPUS_COLUMNS, corpusSourceFor } from './corpus-discovery';
import { observationMatchesCurrentSource, observationRecordId } from './current-observation';
import { createConnectionRepository, loadConnectedPassageMentions } from './connection-repository';

const publicArchives = createRegisterArchiveCache();
const referenceSchema = z.object({ identity_key: z.string().regex(/^[a-f0-9]{64}$/), record_id: z.string(),
  normalized_name: z.string(), version_id: z.string().regex(/^[a-f0-9]{64}$/), register_id: z.string().optional() });
type Reference = z.infer<typeof referenceSchema>;
const personReferenceResultSchema = z.object({ rows: z.array(referenceSchema).max(51), readiness: personReadinessSchema,
  diagnostic: personReadDiagnosticSchema.nullable() }).strict();
export interface RegisterReferenceReadResult {
  rows: Reference[];
  personDiagnostic: PersonReadDiagnostic | null;
  personReadiness: PersonReadiness;
}
export interface IdentitySourceReadResult {
  source: IdentitySource | null;
  personDiagnostic: PersonReadDiagnostic | null;
  personReadiness: PersonReadiness;
}
export interface IdentitySourcesReadResult {
  complete: boolean;
  sources: IdentitySource[];
  personDiagnostic: PersonReadDiagnostic | null;
  personReadiness: PersonReadiness;
}
export interface DirectoryProfilesReadResult {
  directoryIncomplete?: boolean;
  profiles: VerifiedProfile[];
  personDiagnostic: PersonReadDiagnostic | null;
  personReadiness: PersonReadiness;
}
export interface QueryIdentitiesReadResult {
  identityKeys: string[];
  personDiagnostic: PersonReadDiagnostic | null;
  personReadiness: PersonReadiness;
}
function notRequestedReadiness(): PersonReadiness {
  return { state: 'not_requested', revision: null, reason: null };
}
function incompleteSnapshotDiagnostic(readiness: PersonReadiness): PersonReadDiagnostic | null {
  if (readiness.state !== 'ready') return null;
  const hasExcludedIdentity = readiness.diagnostics?.some(row => row.reason !== 'PERSON_IDENTITY_PROOF_STALE')
    || (readiness.hydrationDiagnosticCount ?? 0) > 0 || (readiness.diagnosticCount ?? 0) > readiness.acceptedCount;
  return hasExcludedIdentity ? { sqlstate: null,
    // Excluded identities are reported in readiness diagnostics; the diagnostic carries the code only.
    message: 'PERSON_READ_INCOMPLETE',
    reader: 'load_entity_query_context_v2' } : null;
}
function referenceOrder(left: Reference, right: Reference): number {
  if (left.normalized_name !== right.normalized_name) return left.normalized_name < right.normalized_name ? -1 : 1;
  return left.identity_key === right.identity_key ? 0 : left.identity_key < right.identity_key ? -1 : 1;
}
const personPageSchema = z.object({ version: z.literal('person-publication-page-v1'),
  readiness: personReadinessSchema,
  revision: personPublicationRevisionSchema.nullable(), nextCursor: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
  rows: z.array(referenceSchema.extend({ publication_hash: z.string().regex(/^[a-f0-9]{64}$/u),
    publication_revision: personPublicationRevisionSchema,
    accepted_at: z.iso.datetime({ offset: true }),
    owner: z.object({ id: z.uuid(), name: z.string(), type: z.literal('person'),
      authority_keys: z.array(z.string().regex(/^[a-f0-9]{64}$/u)).max(50) }) })).max(100),
}).strict().superRefine((page, context) => {
  if (page.revision !== page.readiness.revision || page.readiness.state !== 'ready'
    && (page.rows.length !== 0 || page.nextCursor !== null)
    || page.readiness.state === 'ready' && page.readiness.acceptedCount === 0 && page.rows.length !== 0
    || page.rows.some(row => 'diagnostics' in page.readiness && page.readiness.diagnostics?.some(diagnostic =>
      diagnostic.identityKey === row.identity_key && diagnostic.reason !== 'PERSON_IDENTITY_PROOF_STALE'))) {
    context.addIssue({ code: 'custom', message: 'PERSON_PUBLICATION_PAGE_INVALID' });
  }
});
/*
 * Query identity resolution groups bindings by the permanent entities.id their own authority proof
 * projects, not by identity key. A name stays ambiguous when its bindings prove different entities or
 * any binding's owner cannot be proven. Bindings of one entity stay together at the first occurrence;
 * within an entity the order is primaryBindingOrder (official dated-role register, then general person,
 * then identity key). Every binding is kept so each authority proof still loads its own evidence.
 */
/** Owner resolution is structured: a failed source read is never reported as an unresolved owner. */
export type OwnerResolution = { state: 'resolved'; profile: VerifiedProfile | null } | { state: 'failed'; error: unknown };
export interface QueryIdentityRowsResolution<T> { rows: T[]; failures: Array<{ row: T; error: unknown }> }

export async function resolveQueryIdentityRows<T extends { identity_key: string; normalized_name: string }>(
  rows: readonly T[], owner: (row: T) => Promise<OwnerResolution>,
): Promise<QueryIdentityRowsResolution<T>> {
  const failures: Array<{ row: T; error: unknown }> = [];
  // A name whose owner could not be read cannot be resolved; other names are unaffected.
  const failedNames = new Set<string>();
  const keysByName = new Map<string, Set<string>>();
  for (const row of rows) keysByName.set(row.normalized_name, (keysByName.get(row.normalized_name) ?? new Set<string>()).add(row.identity_key));
  const profiles = new Map<string, VerifiedProfile | null>();
  const owners = new Map<string, Set<string>>();
  for (const row of rows) {
    let entity = 'key:' + row.identity_key;
    if ((keysByName.get(row.normalized_name)?.size ?? 0) > 1) {
      if (!profiles.has(row.identity_key)) {
        const resolution = await owner(row);
        if (resolution.state === 'failed') {
          failures.push({ row, error: resolution.error });
          failedNames.add(row.normalized_name);
        }
        const profile = resolution.state === 'resolved' ? resolution.profile : null;
        profiles.set(row.identity_key, profile && profile.identityKey === row.identity_key && profile.existingEntityId ? profile : null);
      }
      entity = profiles.get(row.identity_key)?.existingEntityId ?? entity;
    }
    owners.set(row.normalized_name, (owners.get(row.normalized_name) ?? new Set<string>()).add(entity));
  }
  const unambiguous = [...new Map(rows.filter(row => owners.get(row.normalized_name)?.size === 1 && !failedNames.has(row.normalized_name))
    .map(row => [row.identity_key, row] as const)).values()];
  const groups = new Map<string, T[]>();
  for (const row of unambiguous) {
    const group = profiles.get(row.identity_key)?.existingEntityId ?? 'key:' + row.identity_key;
    groups.set(group, [...(groups.get(group) ?? []), row]);
  }
  return { rows: [...groups.values()].flatMap(group => group.length < 2 ? group
    : [...group].sort((left, right) => primaryBindingOrder(profiles.get(left.identity_key)!, profiles.get(right.identity_key)!))), failures };
}
function containsSearchWords(name: string, words: string[]): boolean {
  const parts = normalizeEntityName(name).split(' ');
  return words.every(word => parts.includes(word));
}

/** Indexed exact phrases only: partial names and topic keywords cannot resolve identities. */
export function queryNameForms(query: string): string[] {
  const words = normalizeEntityName(query.slice(0, 4000)).split(' ').filter(Boolean).slice(0, 64);
  const forms = new Set<string>();
  for (let start = 0; start < words.length; start++) {
    for (let width = 2; width <= 8 && start + width <= words.length; width++) forms.add(words.slice(start, start + width).join(' '));
  }
  return [...forms];
}

export function directorySearchWords(query: string): string[] {
  const words = [...new Set(normalizeEntityName(query).split(' ').filter(Boolean))];
  if (!words.length || words.length > 8 || words.some(word => word.length > 80) || !words.some(word => word.length >= 2)) return [];
  return words;
}

function validateRegisteredCollection(input: RegisterCollection, acceptedAt?: number): RegisterCollection {
  if (input.snapshot.registerId === PERSON_POLICY.registerId) return validatePersonCollection(input, acceptedAt);
  if (input.snapshot.registerId === ORGANIZATION_POLICY.registerId) return validateOrganizationCollection(input);
  return input.snapshot.registerId === INSTITUTION_POLICY.registerId ? validateInstitutionCollection(input) : validateCollection(input);
}

export async function storeRegisterCollection(db: SupabaseClient, input: RegisterCollection) {
  const collection = validateRegisteredCollection(input);
  const names = collection.snapshot.records.map(record => ({
    identityKey: authorityKey(collection.snapshot.registerId, record.authorityId), recordId: record.recordId,
    normalizedName: normalizeEntityName(record.name),
  }));
  const { data, error } = await db.rpc('store_entity_register', { p_collection: collection, p_names: names });
  if (error) throw new Error('REGISTER_STORAGE_FAILED', { cause: error });
  const result = z.object({ version: z.literal(collection.receipt.snapshotSha256), records: z.literal(names.length), advanced: z.boolean() }).parse(data);
  return result;
}

/** Ownership and head checks are request scoped; only immutable public source bytes are shared. */
export function createEntityEvidenceRepository(db: SupabaseClient) {
  const archives = new Map<string, Promise<RegisterCollection>>();
  const identitySources = new Map<string, Promise<IdentitySource>>();
  const references = new Map<string, Reference>();
  const canonicalContexts = new Map<string, Promise<ExistingIdentity[]>>();
  let institutionIdentities: Promise<readonly InstitutionIdentity[]> | undefined;
  let loadedInstitutionIdentities: readonly InstitutionIdentity[] = Object.freeze([]);
  let readSnapshot: EntityQueryReadSnapshot | null = null;
  let personReadiness: PersonReadiness | undefined;
  const personPublications = new Map<string, z.infer<typeof personPageSchema>['rows'][number]>();
  const acceptedPeople = new WeakMap<IdentitySource, { profile: VerifiedProfile; names: string[]; acceptedAt: number }>();
  async function getPersonReadiness(signal?: AbortSignal, after: string | null = null): Promise<PersonReadiness> {
    let request = db.rpc('person_publication_readiness', { p_after: after, p_limit: 100 });
    if (signal) request = request.abortSignal(signal);
    const { data, error } = await request;
    if (error) throw new Error('PERSON_READINESS_UNAVAILABLE', { cause: error });
    personReadiness = personReadinessSchema.parse(data);
    if (personReadiness.state === 'unavailable' || personReadiness.state === 'not_requested') throw new Error('PERSON_READINESS_INVALID');
    logPersonReadiness(personReadiness, 'strict-readiness');
    return personReadiness;
  }
  async function getPersonReadinessStatus(signal?: AbortSignal): Promise<PersonReadiness> {
    let request = db.rpc('person_publication_readiness_status', { p_after: null, p_limit: 100 });
    if (signal) request = request.abortSignal(signal);
    const { data, error } = await request;
    if (error) throw new Error('PERSON_READINESS_UNAVAILABLE', { cause: error });
    const status = personReadinessSchema.parse(data);
    logPersonReadiness(status, 'combined-readiness');
    return status;
  }
  async function getPersonRegisterDiagnostics(signal?: AbortSignal, after: string | null = null) {
    let request = db.rpc('person_publication_register_diagnostics', { p_after: after, p_limit: 100 });
    if (signal) request = request.abortSignal(signal);
    const { data, error } = await request;
    if (error) throw new Error('PERSON_REGISTER_DIAGNOSTICS_UNAVAILABLE', { cause: error });
    return z.object({ diagnostics: z.array(personRegisterDiagnosticSchema).max(100),
      diagnosticCount: z.number().int().nonnegative(), nextCursor: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
      hasMore: z.boolean() }).strict().parse(data);
  }
  function projectAcceptedIdentity(identity: IdentitySource, now: number): VerifiedProfile | null {
    const accepted = acceptedPeople.get(identity);
    if (!accepted) return projectIdentitySource(identity, now);
    if (!Number.isFinite(now) || now < accepted.acceptedAt) throw new Error('PERSON_ACCEPTANCE_CLOCK_INVALID');
    return accepted.profile;
  }
  function acceptedIdentityNames(identity: IdentitySource): string[] {
    return acceptedPeople.get(identity)?.names ?? [projectIdentitySource(identity, Date.now())?.name ?? ''];
  }
  async function prefetchQuery(query: string, signal?: AbortSignal, entityIds: string[] = []) {
    const forms=queryNameForms(query),words=normalizeEntityName(query.slice(0,4000)).split(' ').filter(Boolean).slice(0,64);
    readSnapshot=await loadQueryReadSnapshot(db,forms,words,signal,publicArchives.versions(),entityIds);
  }
  async function loadArchive(version: string, signal?: AbortSignal, acceptedAt?: number): Promise<RegisterCollection> {
    if (!archives.has(version)) archives.set(version, (async () => {
      if(readSnapshot){
        const included=readSnapshot.archives.some(row=>row.id===version);
        const collection=included?publicArchives.validate(snapshotCollection(readSnapshot,version),value=>validateRegisteredCollection(value,acceptedAt)):publicArchives.get(version);
        if(!collection)throw new Error('REGISTER_ARCHIVE_UNAVAILABLE');
        if(collection.receipt.snapshotSha256!==version)throw new Error('REGISTER_VERSION_MISMATCH');
        return collection;
      }
      let request = db.from('entity_register_versions').select('collection').eq('id', version);
      if (signal) request = request.abortSignal(signal);
      const { data, error } = await request.single();
      if (error || !data) throw new Error('REGISTER_ARCHIVE_UNAVAILABLE', { cause: error });
      const raw = data.collection as RegisterCollection;
      const collection = publicArchives.validate(raw, value=>validateRegisteredCollection(value,acceptedAt));
      if (collection.receipt.snapshotSha256 !== version) throw new Error('REGISTER_VERSION_MISMATCH');
      return collection;
    })());
    return archives.get(version)!;
  }
  // Directory requests need both heads. Recheck revocation every time, and only reuse
  // immutable archive bytes after the live head identifies the required version.
  let directoryIncomplete = false;
  async function directoryInstitutions(signal?: AbortSignal): Promise<readonly InstitutionIdentity[]> {
    const ids = [INSTITUTION_POLICY.registerId, ORGANIZATION_POLICY.registerId];
    let request = db.from('entity_register_heads').select('register_id, version_id, revoked').in('register_id', ids);
    if (signal) request = request.abortSignal(signal);
    const { data, error } = await request;
    signal?.throwIfAborted();
    if (error || !Array.isArray(data)) {
      directoryIncomplete = true;
      return [];
    }
    const groups = await Promise.allSettled(ids.map(async id => {
      const head = data.find(row => row.register_id === id);
      if (!head || head.revoked) return [];
      const cached = publicArchives.get(head.version_id);
      const collection = cached ?? await loadArchive(head.version_id, signal);
      if (collection.snapshot.registerId !== id) throw new Error('REGISTER_INDEX_MISMATCH');
      archives.set(head.version_id, Promise.resolve(collection));
      return id === ORGANIZATION_POLICY.registerId ? organizationCollectionIdentities(collection) : institutionCollectionIdentities(collection);
    }));
    signal?.throwIfAborted();
    directoryIncomplete = groups.some(group => group.status === 'rejected');
    loadedInstitutionIdentities = Object.freeze(groups.flatMap(group => group.status === 'fulfilled' ? group.value : []));
    return loadedInstitutionIdentities;
  }
  async function loadInstitutionGroup(registerId:string,signal?:AbortSignal):Promise<readonly InstitutionIdentity[]>{
    try{
      let head:{version_id:string;revoked:boolean}|undefined|null;
      if(readSnapshot){head=readSnapshot.heads.find(row=>row.register_id===registerId);}
      else{
        let request=db.from('entity_register_heads').select('version_id, revoked').eq('register_id',registerId);
        if(signal)request=request.abortSignal(signal);
        const {data,error}=await request.maybeSingle();if(error){return [];}head=data;
      }
      if(!head||head.revoked)return [];
      const collection=await loadArchive(head.version_id,signal);
      if(collection.snapshot.registerId!==registerId)return [];
      return registerId===ORGANIZATION_POLICY.registerId?organizationCollectionIdentities(collection):institutionCollectionIdentities(collection);
    }catch{return [];}
  }
  function institutionIds(signal?: AbortSignal): Promise<readonly InstitutionIdentity[]> {
    if (!institutionIdentities) institutionIdentities = Promise.all([INSTITUTION_POLICY.registerId, ORGANIZATION_POLICY.registerId]
      .map(registerId=>loadInstitutionGroup(registerId,signal))).then(groups=>{
        loadedInstitutionIdentities=Object.freeze(groups.flat());return loadedInstitutionIdentities;
      });
    return institutionIdentities;
  }
  function policyFor(registerId: string): RegisterPolicy {
    if (registerId === PERSON_POLICY.registerId) return PERSON_POLICY;
    if (registerId === ORGANIZATION_POLICY.registerId) return ORGANIZATION_POLICY;
    if (registerId === INSTITUTION_POLICY.registerId) return INSTITUTION_POLICY;
    if (registerId === PARLIAMENT_POLICY.registerId) return PARLIAMENT_POLICY;
    throw new Error('REGISTER_POLICY_NOT_APPROVED');
  }
  async function canonicalContext(key: string, name: string, signal?: AbortSignal): Promise<ExistingIdentity[]> {
    if (!canonicalContexts.has(key)) canonicalContexts.set(key, (async () => {
      const preloaded=readSnapshot?.canonicals.find(row=>row.identityKey===key);
      if(preloaded){
        if(preloaded.rows.length>50)throw new Error('CANONICAL_IDENTITY_CONTEXT_INCOMPLETE');
        return preloaded.rows.map(row=>({id:row.id,name:row.name,type:row.type,authorityKeys:row.authority_keys}));
      }
      let request = db.rpc('find_entity_canonical_identities', { p_identity_key: key, p_name: name });
      if (signal) request = request.abortSignal(signal);
      const { data, error } = await request;
      if (error) throw new Error('CANONICAL_IDENTITY_READ_FAILED', { cause: error });
      const candidates = z.array(z.object({ id: z.uuid(), name: z.string(), type: z.string(),
        authority_keys: z.unknown() })).max(51).parse(data);
      const rows = z.array(z.object({ id: z.uuid(), name: z.string(), type: z.string(),
        authority_keys: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(50) })).max(51)
        .parse(candidates);
      if (rows.length > 50) throw new Error('CANONICAL_IDENTITY_CONTEXT_INCOMPLETE');
      return rows.map(row => ({ id: row.id, name: row.name, type: row.type, authorityKeys: row.authority_keys }));
    })());
    return canonicalContexts.get(key)!;
  }
  async function findRegisterReferencesResult(names: string[], identity: string | null, signal?: AbortSignal): Promise<RegisterReferenceReadResult> {
    if(readSnapshot){
      let rows=readSnapshot.references.filter(row=>names.includes(row.normalized_name)||row.identity_key===identity);
      if (!names.length && identity && new Set(rows.map(row => row.version_id)).size === 1) rows = rows.slice(0, 1);
      rows = rows.slice(0,51);
      for(const row of rows)references.set(row.identity_key,row);
      const readiness = readSnapshot.personReadiness ?? notRequestedReadiness();
      return { rows, personReadiness: readiness, personDiagnostic: personDiagnosticFromReadiness(readiness,
        'load_entity_query_context_v2', identity ? [identity] : undefined) };
    }
    let request = db.rpc('find_nonperson_entity_register_names', { p_names: names, p_identity: identity });
    if (signal) request = request.abortSignal(signal);
    const { data, error } = await request;
    if (error) throw new Error('REGISTER_LOOKUP_FAILED', { cause: error });
    const nonpersonRows = z.array(referenceSchema).max(51).parse(data);
    const person = await readPersonReferences('find_person_entity_register_names_result', { p_names: names, p_identity: identity }, signal);
    const rows = person.rows.length ? [...nonpersonRows, ...person.rows].sort(referenceOrder).slice(0, 51) : nonpersonRows;
    for (const row of rows) references.set(row.identity_key, row);
    return { rows, personReadiness: person.readiness, personDiagnostic: person.diagnostic
      ?? personDiagnosticFromReadiness(person.readiness, 'find_person_entity_register_names_result', identity ? [identity] : undefined) };
  }
  async function readPersonReferences(reader: string, args: { p_names?: string[]; p_identity?: string | null; p_words?: string[] },
    signal?: AbortSignal): Promise<z.infer<typeof personReferenceResultSchema>> {
    try {
      let request = db.rpc(reader, args);
      if (signal) request = request.abortSignal(signal);
      const { data, error } = await request;
      signal?.throwIfAborted();
      if (error) throw new Error('PERSON_REGISTER_READ_FAILED', { cause: error });
      const result = personReferenceResultSchema.parse(data);
      if (result.readiness.state !== 'not_requested') personReadiness = result.readiness;
      return { ...result, rows: result.rows.map(row => ({ ...row, register_id: PERSON_POLICY.registerId })) };
    } catch (error) {
      signal?.throwIfAborted();
      const readiness = personReadFailure(error);
      logPersonReadiness(readiness, reader);
      return { rows: [], readiness, diagnostic: personDiagnosticFromError(error, reader) };
    }
  }
  const registerIds = new Map<string, string>();
  async function referenceRegister(row: Reference, signal?: AbortSignal): Promise<string> {
    // Identify the register before entering the person subsystem. Non-person reads never request readiness.
    let registerId = row.register_id ?? registerIds.get(row.version_id);
    if (!registerId && readSnapshot) {
      const archive = readSnapshot.archives.find(value => value.id === row.version_id);
      const metadata = z.object({ snapshot: z.object({ registerId: z.string() }) }).safeParse(archive?.collection ?? publicArchives.get(row.version_id));
      if (metadata.success) registerId = metadata.data.snapshot.registerId;
    }
    if (!registerId) {
      let request = db.from('entity_register_versions').select('register_id').eq('id', row.version_id);
      if (signal) request = request.abortSignal(signal);
      const { data, error } = await request.single();
      if (error) throw new Error('REGISTER_ARCHIVE_UNAVAILABLE', { cause: error });
      registerId = z.object({ register_id: z.string() }).parse(data).register_id;
      registerIds.set(row.version_id, registerId);
    }
    return registerId;
  }
  async function hydrateReferences(result: RegisterReferenceReadResult, reader: string, signal?: AbortSignal) {
    const sources = new Map<Reference, IdentitySource>();
    const nonpersonRows: Reference[] = [], personRows: Reference[] = [];
    for (const row of result.rows) {
      if (row.register_id === PERSON_POLICY.registerId) personRows.push(row);
      else if (await referenceRegister(row, signal) === PERSON_POLICY.registerId) personRows.push(row);
      else nonpersonRows.push(row);
    }
    for (const row of nonpersonRows) sources.set(row, await source(row, signal));
    let diagnostic = result.personDiagnostic;
    let readiness = result.personReadiness;
    for (const row of personRows) {
      try { sources.set(row, await source(row, signal)); }
      catch (error) {
        signal?.throwIfAborted();
        diagnostic ??= personDiagnosticFromError(error, reader);
        readiness = personReadFailure(error);
        logPersonReadiness(readiness, reader, { identityKey: row.identity_key,
          canonicalId: z.uuid().safeParse(row.record_id).success ? row.record_id : null });
      }
    }
    return { sources, personDiagnostic: diagnostic, personReadiness: readiness };
  }
  async function source(row: Reference, signal?: AbortSignal): Promise<IdentitySource> {
    const registerId = await referenceRegister(row, signal);
    // The numbered receipt supplies the actual acceptance time; source/review clocks never order reads.
    if (registerId === PERSON_POLICY.registerId && !personPublications.has(row.identity_key)) {
      const cached = readSnapshot?.personReadiness ?? personReadiness;
      const readiness = cached?.state === 'ready' ? cached : await getPersonReadiness(signal);
      if (readiness.state === 'ready') {
        let request = db.rpc('list_readable_person_identities', { p_after: null, p_limit: 1,
          p_revision: readiness.revision, p_identity_key: row.identity_key });
        if (signal) request = request.abortSignal(signal);
        const { data, error } = await request;
        if (error) throw new Error('PERSON_PUBLICATION_PAGE_UNAVAILABLE', { cause: error });
        const page = personPageSchema.parse(data);
        for (const published of page.rows) personPublications.set(published.identity_key, published);
      }
    }
    const published = personPublications.get(row.identity_key);
    const acceptedAt = published ? Date.parse(published.accepted_at) : undefined;
    if (acceptedAt !== undefined && (!Number.isFinite(acceptedAt) || acceptedAt > Date.now())) throw new Error('PERSON_ACCEPTANCE_CLOCK_INVALID');
    const collection = await loadArchive(row.version_id, signal, acceptedAt);
    if ([INSTITUTION_POLICY.registerId, ORGANIZATION_POLICY.registerId].includes(collection.snapshot.registerId)) {
      const current = await institutionIds(signal);
      if (!current.some(identity => identity.identityKey === row.identity_key)) throw new Error('INSTITUTION_REGISTER_UNAVAILABLE');
    }
    const record = collection.snapshot.records.find(record => record.recordId === row.record_id);
    const isPerson = collection.snapshot.registerId === PERSON_POLICY.registerId;
    if (isPerson && (!published || published.identity_key !== row.identity_key || published.version_id !== row.version_id
      || published.record_id !== row.record_id || published.owner.id !== row.record_id
      || !published.owner.authority_keys.includes(row.identity_key))) {
      throw new Error('PERSON_PUBLICATION_NOT_READABLE');
    }
    const names = isPerson ? personCollectionNames(collection, row.record_id, acceptedAt) : [record?.name ?? ''];
    if (!record || authorityKey(collection.snapshot.registerId, record.authorityId) !== row.identity_key ||
      !names.some(name => normalizeEntityName(name) === row.normalized_name)) throw new Error('REGISTER_INDEX_MISMATCH');
    const key = row.version_id + ':' + row.identity_key;
    if (!identitySources.has(key)) identitySources.set(key, (async () => {
      const existing = await canonicalContext(row.identity_key, record.name, signal);
      // A reviewed canonical key identifies its owner. Name competitors remain separate lookup candidates.
      const owners = isPerson ? existing.filter(owner => owner.authorityKeys.includes(row.identity_key)) : existing;
      const identity = immutableIdentitySource({
      snapshot: collection.snapshot, receipt: collection.receipt, policy: policyFor(collection.snapshot.registerId),
      ...(collection.snapshot.registerId === ORGANIZATION_POLICY.registerId ? { organizationCollection: collection } : {}),
      ...(collection.snapshot.registerId === PERSON_POLICY.registerId ? { personCollection: collection } : {}),
      ...(collection.snapshot.registerId === INSTITUTION_POLICY.registerId ? { institutionCollection: collection } : {}),
      existing: owners, recordId: row.record_id,
    }, acceptedAt ?? Date.now());
      if (isPerson && acceptedAt !== undefined) {
        const profile = projectIdentitySource(identity, acceptedAt);
        if (!profile) throw new Error('PERSON_PUBLICATION_PROOF_UNAVAILABLE');
        acceptedPeople.set(identity, { profile, names, acceptedAt });
      }
      return identity;
    })());
    return identitySources.get(key)!;
  }
  async function loadPublishedPersonSources(check: () => void,
    onIdentityFailure?: (row: z.infer<typeof personPageSchema>['rows'][number], error: unknown) => void
  ): Promise<{ sources: IdentitySource[]; revision: string | null; readiness: PersonReadiness }> {
    const sources: IdentitySource[] = [], surfaces = new Set<string>(), seen = new Set<string>();
    let after: string | null = null, revision: string | null = null;
    let readiness: PersonReadiness;
    let acceptedCount: number | undefined;
    let first = true;
    do {
      check();
      const { data, error } = await db.rpc('list_readable_person_identities', {
        p_after: after, p_limit: 100, p_revision: revision,
      });
      if (error) throw new Error('PERSON_PUBLICATION_PAGE_UNAVAILABLE', { cause: error });
      const page = personPageSchema.parse(data);
      if (!first && page.revision !== revision) throw new Error('PERSON_PUBLICATION_CHANGED');
      if (page.readiness.state !== 'ready') return { sources, revision: null, readiness: page.readiness };
      if (page.rows.length === 0 && !(page.readiness.acceptedCount === 0 && (page.readiness.diagnosticCount ?? 0) > 0)) {
        throw new Error('PERSON_PUBLICATION_PAGE_INVALID');
      }
      if (!first && page.readiness.acceptedCount !== acceptedCount) throw new Error('PERSON_PUBLICATION_CHANGED');
      acceptedCount = page.readiness.acceptedCount;
      readiness = page.readiness;
      first = false; revision = page.revision;
      let previous = after;
      for (const row of page.rows) {
        check();
        if (!revision || seen.has(row.identity_key) || previous && row.identity_key <= previous
          || BigInt(row.publication_revision) > BigInt(revision) || row.record_id !== row.owner.id) {
          throw new Error('PERSON_PUBLICATION_PAGE_INVALID');
        }
        seen.add(row.identity_key); previous = row.identity_key;
        personPublications.set(row.identity_key, row);
        canonicalContexts.set(row.identity_key, Promise.resolve([{ id: row.owner.id, name: row.owner.name,
          type: row.owner.type, authorityKeys: row.owner.authority_keys }]));
        let identity: IdentitySource;
        try {
          identity = await source(row);
          if (!projectAcceptedIdentity(identity, Date.now())) throw new Error('PERSON_PUBLICATION_PROOF_UNAVAILABLE');
        } catch (error) {
          check();
          if (!onIdentityFailure) throw error;
          onIdentityFailure(row, error);
          continue;
        }
        for (const name of acceptedIdentityNames(identity)) surfaces.add(name);
        if (surfaces.size > 500) throw new Error('CONNECTION_SURFACE_LIMIT');
        sources.push(identity);
      }
      if (page.nextCursor && (page.rows.length !== 100 || page.nextCursor !== previous)) {
        throw new Error('PERSON_PUBLICATION_CURSOR_INVALID');
      }
      after = page.nextCursor;
    } while (after);
    if (acceptedCount !== undefined && seen.size !== acceptedCount) throw new Error('PERSON_PUBLICATION_PAGE_INVALID');
    if (revision) {
      check();
      const { data, error } = await db.rpc('list_readable_person_identities', { p_after: null, p_limit: 1, p_revision: revision });
      if (error) throw new Error('PERSON_PUBLICATION_CHANGED', { cause: error });
      const final = personPageSchema.parse(data);
      if (final.revision !== revision) throw new Error('PERSON_PUBLICATION_CHANGED');
      if (final.readiness.state !== 'ready' || final.readiness.acceptedCount !== acceptedCount) throw new Error('PERSON_PUBLICATION_CHANGED');
      if (!final.rows.length && !(final.readiness.acceptedCount === 0 && (final.readiness.diagnosticCount ?? 0) > 0)) {
        throw new Error('PERSON_PUBLICATION_PAGE_INVALID');
      }
    }
    return { sources, revision, readiness };
  }
  async function currentObservations(observations: DiscoveryObservation[], signal?: AbortSignal) {
    const accepted = new Set<string>();
    for (const table of CORPUS_SOURCES) {
      const candidates = observations.filter(observation => observation.sourceIdentity === table);
      const ids = [...new Set(candidates.map(observationRecordId).filter((id): id is string => id !== null))];
      if (!ids.length) continue;
      let request = db.from(table).select(CORPUS_COLUMNS[table]).in('id', ids).limit(ids.length);
      if (signal) request = request.abortSignal(signal);
      const { data, error } = await request;
      if (error) throw new Error('OBSERVATION_SOURCE_UNAVAILABLE');
      const sources = new Map((data ?? []).map(raw => {
        const row = raw as unknown as Record<string, unknown>;
        return [String(row.id), corpusSourceFor(table, row)] as const;
      }));
      for (const observation of candidates) {
        if (observationMatchesCurrentSource(observation, sources.get(observationRecordId(observation) ?? '') ?? null)) accepted.add(observation.id);
      }
    }
    return accepted;
  }
  async function loadIdentitySourceResult(key: string, signal?: AbortSignal): Promise<IdentitySourceReadResult> {
    const reference = readSnapshot ? references.get(key) : undefined;
    const readiness = readSnapshot?.personReadiness ?? notRequestedReadiness();
    const found = reference ? { rows: [reference], personReadiness: readiness,
      personDiagnostic: personDiagnosticFromReadiness(readiness, 'load_entity_query_context_v2', [key]) }
      : await findRegisterReferencesResult([], key, signal);
    if (found.rows.length !== 1) return { source: null, personDiagnostic: found.personDiagnostic
      ?? (readSnapshot && found.rows.length === 0 ? incompleteSnapshotDiagnostic(found.personReadiness) : null),
      personReadiness: found.personReadiness };
    const hydrated = await hydrateReferences(found, 'loadIdentitySourceResult', signal);
    return { source: hydrated.sources.get(found.rows[0]) ?? null,
      personDiagnostic: hydrated.personDiagnostic, personReadiness: hydrated.personReadiness };
  }
  async function loadIdentitySourcesForNameResult(name: string, limit: number, signal?: AbortSignal): Promise<IdentitySourcesReadResult> {
    const found = await findRegisterReferencesResult([normalizeEntityName(name)], null, signal);
    if (found.rows.length > limit) return { complete: false, sources: [],
      personDiagnostic: found.personDiagnostic, personReadiness: found.personReadiness };
    const hydrated = await hydrateReferences(found, 'loadIdentitySourcesForNameResult', signal);
    const sources = found.rows.flatMap(row => {
      const identity = hydrated.sources.get(row);
      return identity ? [identity] : [];
    });
    return { complete: true, sources, personDiagnostic: hydrated.personDiagnostic
      ?? (readSnapshot && sources.length === 0 ? incompleteSnapshotDiagnostic(hydrated.personReadiness) : null),
      personReadiness: hydrated.personReadiness };
  }
  const repository: EntityEvidenceRepository = {
    loadAppointmentEvidence: (profile, now, signal) => loadAppointmentEvidence(db, profile, now, signal),
    loadAppointmentClaims: (profile, now, signal) => loadAppointmentClaims(db, profile, now, signal),
    institutionAllocator: {
      allocateInstitutionPassage(mention, now) {
        // Identities are loaded by loadPassageMentions before this allocator runs.
        if (!institutionIdentities) return { state: 'deferred' as const, reason: 'institution_identities_not_loaded', identityKey: null };
        try { return allocateInstitutionMention(loadedInstitutionIdentities, mention, now); }
        catch { return { state: 'deferred' as const, reason: 'institution_identities_not_loaded', identityKey: null }; }
      },
    },
    async loadIdentitySource(key, signal) {
      const result = await loadIdentitySourceResult(key, signal);
      const nonpersonReference = references.get(key);
      const isNonperson = result.source && !result.source.personCollection
        || nonpersonReference && await referenceRegister(nonpersonReference, signal) !== PERSON_POLICY.registerId;
      if (result.personDiagnostic && !isNonperson) throw new PersonReadUnavailableError(result.personDiagnostic, result);
      return result.source;
    },
    async loadIdentitySourcesForName(name, limit, signal) {
      const result = await loadIdentitySourcesForNameResult(name, limit, signal);
      if (result.personDiagnostic) throw new PersonReadUnavailableError(result.personDiagnostic, result);
      return { complete: result.complete, sources: result.sources };
    },
    async loadPassageMentions(key, limit, signal, tenures) {
      const row = references.get(key);
      if (!row) return [];
      const identity = await source(row, signal);
      const profile = projectIdentitySource(identity, Date.now());
      if (profile?.existingEntityId) {
        if (!profile.role && !profile.personIdentity && tenures?.length) {
          const rows = await loadTenurePassages(db, profile, tenures, limit, Date.now(), signal);
          return rows.map(citation => ({ sourceId: citation.sourceId, sourceUrl: citation.sourceUrl, sourceClass: citation.sourceClass,
            page: citation.pageStart, pageEnd: citation.pageEnd, mention: { text: citation.contextText,
              contentSha256: sha256(citation.contextText), name: citation.mentionSpan,
              context: { start: 0, end: Array.from(citation.contextText).length }, publishedAt: citation.publishedAt } }));
        }
        // Institution profiles use the institution allocator for connection loading.
        if (profile.type !== 'person') {
          await institutionIds(signal);  // ensures loadedInstitutionIdentities is populated
          return loadConnectedPassageMentions(db, repository, key, profile.existingEntityId, limit, signal, repository.institutionAllocator,readSnapshot??undefined);
        }
        return loadConnectedPassageMentions(db, repository, key, profile.existingEntityId, limit, signal,undefined,readSnapshot??undefined,Boolean(identity.personCollection));
      }
      let request = db.from('entity_discovery_observations').select('payload').eq('normalized_name', row.normalized_name).order('id').limit(limit);
      if (signal) request = request.abortSignal(signal);
      const { data, error } = await request;
      if (error) throw new Error('OBSERVATION_LOOKUP_FAILED');
      const observations = (data ?? []).flatMap(({ payload }) => {
        try{
          const observation=parseStoredObservation(payload);
          return observation.sourceUrl&&observation.publishedAt&&observation.text.length<=2000?[observation]:[];
        }catch{return [];}
      });
      const current = await currentObservations(observations, signal);
      return observations.filter(observation => current.has(observation.id) && observation.sourceUrl && observation.publishedAt).map(observation => ({
          sourceId: observation.sourceRecordId, sourceUrl: observation.sourceUrl!, sourceClass: observation.sourceClass,
          page: observation.pageStart, pageEnd: observation.pageEnd, mention: { text: observation.text, contentSha256: observation.contentSha256,
            name: { text: observation.name, start: observation.start, end: observation.end },
            context: { start: 0, end: Array.from(observation.text).length }, publishedAt: observation.publishedAt! } }));
    },
  };
  async function searchDirectoryProfilesResult(query: string, now: number, signal?: AbortSignal): Promise<DirectoryProfilesReadResult> {
    const words = directorySearchWords(query);
    if (!words.length) return { profiles: [], personDiagnostic: null, personReadiness: notRequestedReadiness() };
    let request = db.rpc('search_nonperson_entity_directory', { p_words: words });
    if (signal) request = request.abortSignal(signal);
    // Overlap the independent indexes; defer archive hydration until these reads finish.
    const [{ data, error }, person] = await Promise.all([
      request, readPersonReferences('search_person_entity_directory_result', { p_words: words }, signal),
    ]);
    if (error) throw new Error('DIRECTORY_SEARCH_FAILED');
    const nonpersonRows = z.array(referenceSchema).max(10).parse(data);
    const personRows = z.array(referenceSchema).max(10).parse(person.rows);
    const rows = personRows.length ? [...nonpersonRows, ...personRows].sort(referenceOrder).slice(0, 10) : nonpersonRows;
    let diagnostic = person.diagnostic ?? personDiagnosticFromReadiness(person.readiness, 'search_person_entity_directory_result');
    let readiness = person.readiness;
    if (!readSnapshot) institutionIdentities ??= directoryInstitutions(signal);
    const institutions = await institutionIds(signal);
    const institutionMatches = institutions.filter(identity => [identity.name, ...identity.aliases]
      .some(name => containsSearchWords(name, words)));
    for (const identity of institutionMatches) {
      const matches = await findRegisterReferencesResult([], identity.identityKey, signal);
      diagnostic ??= matches.personDiagnostic;
      if (matches.personReadiness.state !== 'not_requested') readiness = matches.personReadiness;
      if (matches.rows.length === 1 && !rows.some(row => row.identity_key === identity.identityKey)) rows.push(matches.rows[0]);
    }
    for (const row of rows) references.set(row.identity_key, row);
    const hydrated = await hydrateReferences({ rows, personDiagnostic: diagnostic, personReadiness: readiness },
      'searchDirectoryProfilesResult', signal);
    diagnostic = hydrated.personDiagnostic;
    readiness = hydrated.personReadiness;
    const verified = new Map<string, VerifiedProfile | null>();
    const results: VerifiedProfile[] = [];
    for (const row of rows) {
      signal?.throwIfAborted();
      const evidence = hydrated.sources.get(row);
      if (!evidence) continue;
      const cacheKey = row.version_id + ':' + row.identity_key;
      try {
        if (!verified.has(cacheKey)) verified.set(cacheKey, projectAcceptedIdentity(evidence, now));
      } catch (error) {
        if (!evidence.personCollection) throw error;
        signal?.throwIfAborted();
        diagnostic ??= personDiagnosticFromError(error, 'searchDirectoryProfilesResult');
        readiness = personReadFailure(error);
        logPersonReadiness(readiness, 'searchDirectoryProfilesResult', { identityKey: row.identity_key,
          canonicalId: z.uuid().safeParse(row.record_id).success ? row.record_id : null });
        continue;
      }
      const profile = verified.get(cacheKey);
      const names = evidence.personCollection ? acceptedIdentityNames(evidence) : [profile?.name ?? ''];
      if (profile && (names.some(name => containsSearchWords(name, words))
        || institutionMatches.some(identity => identity.identityKey === profile.identityKey))) results.push(profile);
    }
    return { profiles: results.slice(0, 10), ...(directoryIncomplete ? { directoryIncomplete } : {}), personDiagnostic: diagnostic, personReadiness: readiness };
  }
  async function searchDirectoryProfiles(query: string, now: number, signal?: AbortSignal): Promise<VerifiedProfile[]> {
    const result = await searchDirectoryProfilesResult(query, now, signal);
    if (result.personDiagnostic) throw new PersonReadUnavailableError(result.personDiagnostic, result);
    return result.profiles;
  }
  async function findQueryIdentitiesResult(query: string, signal?: AbortSignal): Promise<QueryIdentitiesReadResult> {
    const forms = queryNameForms(query);
    const institutionKeys = findInstitutionQueryIdentities(await institutionIds(signal), query);
    const found = forms.length ? await findRegisterReferencesResult(forms, null, signal)
      : { rows: [], personDiagnostic: null, personReadiness: notRequestedReadiness() };
    const rows = found.rows;
    let diagnostic = found.personDiagnostic;
    let readiness = found.personReadiness;
    for (const key of institutionKeys) {
      const matches = await findRegisterReferencesResult([], key, signal);
      diagnostic ??= matches.personDiagnostic;
      if (matches.personReadiness.state !== 'not_requested') readiness = matches.personReadiness;
      if (matches.rows.length === 1) {
        const identity = await source(matches.rows[0], signal);
        if (projectIdentitySource(identity, Date.now())) rows.push(matches.rows[0]);
      }
    }
    if (rows.length > 50) return { identityKeys: [], personDiagnostic: diagnostic, personReadiness: readiness };
    const resolved = await resolveQueryIdentityRows(rows, row => canonicalOwner(row, signal));
    for (const failure of resolved.failures) {
      if (await isPersonReference(failure.row, failure.error, signal)) {
        diagnostic ??= personDiagnosticFromError(failure.error, 'findQueryIdentitiesResult');
      }
    }
    const identityKeys = resolved.rows.slice(0, 4).map(row => row.identity_key);
    return { identityKeys, personDiagnostic: diagnostic
      ?? (readSnapshot && identityKeys.length === 0 ? incompleteSnapshotDiagnostic(readiness) : null), personReadiness: readiness };
  }
  async function canonicalOwner(row: Reference, signal?: AbortSignal): Promise<OwnerResolution> {
    try {
      return { state: 'resolved', profile: projectAcceptedIdentity(await source(row, signal), Date.now()) };
    } catch (error) {
      signal?.throwIfAborted();
      return { state: 'failed', error };
    }
  }
  /** A failed owner read is a person-read failure for a person-register reference, or when the register
   *  itself cannot be identified; ordinary nonperson failures keep the unresolved name only. */
  async function isPersonReference(row: Reference, error: unknown, signal?: AbortSignal): Promise<boolean> {
    if (error instanceof PersonReadUnavailableError) return true;
    try { return await referenceRegister(row, signal) === PERSON_POLICY.registerId; }
    catch { signal?.throwIfAborted(); return true; }
  }
  async function findQueryIdentities(query: string, signal?: AbortSignal): Promise<string[]> {
    const result = await findQueryIdentitiesResult(query, signal);
    if (result.personDiagnostic) throw new PersonReadUnavailableError(result.personDiagnostic, result);
    return result.identityKeys;
  }
  return { ...repository, prefetchQuery, searchDirectoryProfiles, searchDirectoryProfilesResult, loadPublishedPersonSources,
    loadIdentitySourceResult, loadIdentitySourcesForNameResult, findRegisterReferencesResult,
    findQueryIdentities, findQueryIdentitiesResult,
    getPersonReadiness, getPersonReadinessStatus, getPersonRegisterDiagnostics, projectAcceptedIdentity, acceptedIdentityNames,
    connectionReader() {
      if(!readSnapshot)throw new Error('QUERY_CONTEXT_UNAVAILABLE');
      return createConnectionRepository(db,repository,repository.institutionAllocator,readSnapshot);
    } };
}
