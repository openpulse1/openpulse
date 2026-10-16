import { createRegisterArchiveCache } from './register-archive-cache';
import { loadQueryReadSnapshot, snapshotCollection, type EntityQueryReadSnapshot } from './query-read-snapshot';
import { ORGANIZATION_POLICY, validateOrganizationCollection, organizationCollectionIdentities } from './connectors/organizations';
import { immutableIdentitySource, projectIdentitySource } from './identity-source';
import { loadAppointmentClaims, loadAppointmentEvidence } from './appointment-repository';
import { loadTenurePassages } from './tenure-passages';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { authorityKey, sha256, type ExistingIdentity, type VerifiedProfile, type RegisterPolicy } from './discovery';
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
  normalized_name: z.string(), version_id: z.string().regex(/^[a-f0-9]{64}$/) });
type Reference = z.infer<typeof referenceSchema>;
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

function validateRegisteredCollection(input: RegisterCollection): RegisterCollection {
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
  async function prefetchQuery(query: string, signal?: AbortSignal, entityIds: string[] = []) {
    const forms=queryNameForms(query),words=normalizeEntityName(query.slice(0,4000)).split(' ').filter(Boolean).slice(0,64);
    readSnapshot=await loadQueryReadSnapshot(db,forms,words,signal,publicArchives.versions(),entityIds);
  }
  async function loadArchive(version: string, signal?: AbortSignal): Promise<RegisterCollection> {
    if (!archives.has(version)) archives.set(version, (async () => {
      if(readSnapshot){
        const included=readSnapshot.archives.some(row=>row.id===version);
        const collection=included?publicArchives.validate(snapshotCollection(readSnapshot,version),validateRegisteredCollection):publicArchives.get(version);
        if(!collection)throw new Error('REGISTER_ARCHIVE_UNAVAILABLE');
        if(collection.receipt.snapshotSha256!==version)throw new Error('REGISTER_VERSION_MISMATCH');
        return collection;
      }
      let request = db.from('entity_register_versions').select('collection').eq('id', version);
      if (signal) request = request.abortSignal(signal);
      const { data, error } = await request.single();
      if (error || !data) throw new Error('REGISTER_ARCHIVE_UNAVAILABLE');
      const raw = data.collection as RegisterCollection;
      const collection = publicArchives.validate(raw, validateRegisteredCollection);
      if (collection.receipt.snapshotSha256 !== version) throw new Error('REGISTER_VERSION_MISMATCH');
      return collection;
    })());
    return archives.get(version)!;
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
      const rows = z.array(z.object({ id: z.uuid(), name: z.string(), type: z.string(),
        authority_keys: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(50) })).max(51).parse(data);
      if (rows.length > 50) throw new Error('CANONICAL_IDENTITY_CONTEXT_INCOMPLETE');
      return rows.map(row => ({ id: row.id, name: row.name, type: row.type, authorityKeys: row.authority_keys }));
    })());
    return canonicalContexts.get(key)!;
  }
  async function find(names: string[], identity: string | null, signal?: AbortSignal): Promise<Reference[]> {
    if(readSnapshot){
      const rows=readSnapshot.references.filter(row=>names.includes(row.normalized_name)||row.identity_key===identity).slice(0,51);
      for(const row of rows)references.set(row.identity_key,row);
      return rows;
    }
    let request = db.rpc('find_entity_register_names', { p_names: names, p_identity: identity });
    if (signal) request = request.abortSignal(signal);
    const { data, error } = await request;
    if (error) throw new Error('REGISTER_LOOKUP_FAILED', { cause: error });
    const rows = z.array(referenceSchema).max(51).parse(data);
    for (const row of rows) references.set(row.identity_key, row);
    return rows;
  }
  async function source(row: Reference, signal?: AbortSignal): Promise<IdentitySource> {
    const collection = await loadArchive(row.version_id, signal);
    if ([INSTITUTION_POLICY.registerId, ORGANIZATION_POLICY.registerId].includes(collection.snapshot.registerId)) {
      const current = await institutionIds(signal);
      if (!current.some(identity => identity.identityKey === row.identity_key)) throw new Error('INSTITUTION_REGISTER_UNAVAILABLE');
    }
    const record = collection.snapshot.records.find(record => record.recordId === row.record_id);
    if (!record || authorityKey(collection.snapshot.registerId, record.authorityId) !== row.identity_key ||
      normalizeEntityName(record.name) !== row.normalized_name) throw new Error('REGISTER_INDEX_MISMATCH');
    const key = row.version_id + ':' + row.identity_key;
    if (!identitySources.has(key)) identitySources.set(key, (async () => immutableIdentitySource({
      snapshot: collection.snapshot, receipt: collection.receipt, policy: policyFor(collection.snapshot.registerId),
      ...(collection.snapshot.registerId === ORGANIZATION_POLICY.registerId ? { organizationCollection: collection } : {}),
      ...(collection.snapshot.registerId === INSTITUTION_POLICY.registerId ? { institutionCollection: collection } : {}),
      existing: await canonicalContext(row.identity_key, record.name, signal), recordId: row.record_id,
    }, Date.now()))());
    return identitySources.get(key)!;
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
      // Only the single-statement request snapshot owns a coherent reusable head check.
      const reference = readSnapshot?references.get(key):undefined;
      if (reference) return source(reference, signal);
      const rows = await find([], key, signal);
      return rows.length === 1 ? source(rows[0], signal) : null;
    },
    async loadIdentitySourcesForName(name, limit, signal) {
      const rows = await find([normalizeEntityName(name)], null, signal);
      if (rows.length > limit) return { complete: false, sources: [] };
      return { complete: true, sources: await Promise.all(rows.map(row => source(row, signal))) };
    },
    async loadPassageMentions(key, limit, signal, tenures) {
      const row = references.get(key);
      if (!row) return [];
      const identity = await source(row, signal);
      const profile = projectIdentitySource(identity, Date.now());
      if (profile?.existingEntityId) {
        if (!profile.role && tenures?.length) {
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
        return loadConnectedPassageMentions(db, repository, key, profile.existingEntityId, limit, signal,undefined,readSnapshot??undefined);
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
  async function searchDirectoryProfiles(query: string, now: number, signal?: AbortSignal): Promise<VerifiedProfile[]> {
    const words = directorySearchWords(query);
    if (!words.length) return [];
    let request = db.rpc('search_entity_directory', { p_words: words });
    if (signal) request = request.abortSignal(signal);
    const { data, error } = await request;
    if (error) throw new Error('DIRECTORY_SEARCH_FAILED');
    const rows = z.array(referenceSchema).max(10).parse(data);
    const institutions = await institutionIds(signal);
    const institutionMatches = institutions.filter(identity => [identity.name, ...identity.aliases]
      .some(name => containsSearchWords(name, words)));
    for (const identity of institutionMatches) {
      const matches = await find([], identity.identityKey, signal);
      if (matches.length === 1 && !rows.some(row => row.identity_key === identity.identityKey)) rows.push(matches[0]);
    }
    const verified = new Map<string, VerifiedProfile | null>();
    const results: VerifiedProfile[] = [];
    for (const row of rows) {
      signal?.throwIfAborted();
      const evidence = await source(row, signal);
      const cacheKey = row.version_id + ':' + row.identity_key;
      if (!verified.has(cacheKey)) verified.set(cacheKey, projectIdentitySource(evidence, now));
      const profile = verified.get(cacheKey);
      if (profile && (words.every(word => normalizeEntityName(profile.name).split(' ').includes(word))
        || institutionMatches.some(identity => identity.identityKey === profile.identityKey))) results.push(profile);
    }
    return results.slice(0, 10);
  }
  return { ...repository, prefetchQuery, searchDirectoryProfiles,
    connectionReader() {
      if(!readSnapshot)throw new Error('QUERY_CONTEXT_UNAVAILABLE');
      return createConnectionRepository(db,repository,repository.institutionAllocator,readSnapshot);
    }, async findQueryIdentities(query: string, signal?: AbortSignal) {
    const forms = queryNameForms(query);
    const institutionKeys = findInstitutionQueryIdentities(await institutionIds(signal), query);
    const rows = forms.length ? await find(forms, null, signal) : [];
    for (const key of institutionKeys) {
      const matches = await find([], key, signal);
      if (matches.length === 1) {
        const identity = await source(matches[0], signal);
        if (projectIdentitySource(identity, Date.now())) rows.push(matches[0]);
      }
    }
    if (rows.length > 50) return [];
    const counts = new Map<string, number>();
    const unique = [...new Map(rows.map(row => [row.identity_key, row])).values()];
    unique.forEach(row => counts.set(row.normalized_name, (counts.get(row.normalized_name) ?? 0) + 1));
    return unique.filter(row => counts.get(row.normalized_name) === 1).slice(0, 4).map(row => row.identity_key);
  } };
}
