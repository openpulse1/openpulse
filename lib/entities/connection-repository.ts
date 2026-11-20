import { projectIdentitySource } from './identity-source';
import { appointmentsEnabled, loadAppointmentEvidence } from './appointment-repository';
import { loadTenurePassages } from './tenure-passages';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { allocateMention, authorityKey, sha256, type VerifiedProfile } from './discovery';
import {
  authorityBindingSchema, evidenceConnectionSchema, parseStoredObservation,
  type AuthorityBinding, type EvidenceConnection, type ConnectionRepository, type ConnectionIdentityRepository,
  type EntityEvidencePage,
} from './connections';
import { currentObservations } from './current-corpus-evidence';
import { observationRecordId } from './current-observation';
import type { DiscoveryObservation } from './observations';
import { allocationSupportsBinding, type InstitutionAllocator } from './evidence';
import { snapshotCurrentObservations,type EntityQueryReadSnapshot } from './query-read-snapshot';
import { hasPersonReadinessDiagnostic, personReadinessSchema, personReadDiagnosticSchema,
  personDiagnosticFromReadiness, personDiagnosticFromError, PersonReadUnavailableError,
  type PersonReadDiagnostic, type PersonReadiness } from './person-readiness';

export type EntityEvidenceReadPage = EntityEvidencePage & {
  personSection?: { state: 'unavailable'; diagnostic: PersonReadDiagnostic };
  personReadiness?: PersonReadiness;
};
type ConnectionReadRepository = Omit<ConnectionRepository, 'lookupEntityEvidence'> & {
  lookupEntityEvidence(entityId: string, limit?: number, cursor?: string | null,
    options?: { signal?: AbortSignal }): Promise<EntityEvidenceReadPage>;
};

const receiptSchema = z.object({ inserted: z.number().int().nonnegative(), unchanged: z.number().int().nonnegative() }).strict();
const rowSchema = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), body: z.unknown(), payload: z.unknown(), published_at: z.string().nullable() });
const cursorSchema = z.string().max(120).regex(/^(?:null|[^|]+)\|[a-f0-9]{64}$/).refine(value =>
  value.startsWith('null|') || Number.isFinite(Date.parse(value.split('|')[0])));

function evidenceTimestamp(value: string): bigint {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw new Error('CONNECTION_TIMESTAMP_INVALID');
  const fraction = /\.(\d+)/u.exec(value)?.[1] ?? '';
  return BigInt(milliseconds) * BigInt(1000) + BigInt(fraction.padEnd(6, '0').slice(3, 6));
}

function evidenceOrder(left: z.infer<typeof rowSchema>, right: z.infer<typeof rowSchema>): number {
  // PostgreSQL DESC places NULL first and compares all six fractional timestamp digits.
  if (left.published_at === null && right.published_at !== null) return -1;
  if (right.published_at === null && left.published_at !== null) return 1;
  if (left.published_at !== null && right.published_at !== null) {
    const leftDate = evidenceTimestamp(left.published_at), rightDate = evidenceTimestamp(right.published_at);
    if (leftDate !== rightDate) return leftDate > rightDate ? -1 : 1;
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function matchesObservation(connection: EvidenceConnection, observation: DiscoveryObservation): boolean {
  return connection.observationId === observation.id && connection.sourceIdentity === observation.sourceIdentity
    && connection.sourceRecordId === observation.sourceRecordId && connection.sourceSha256 === observation.sourceSha256
    && connection.contentSha256 === observation.contentSha256 && connection.name === observation.name
    && connection.spanStart === observation.start && connection.spanEnd === observation.end
    && connection.sourceUrl === observation.sourceUrl && connection.publishedAt === observation.publishedAt
    && connection.sourceClass === observation.sourceClass && connection.pageStart === observation.pageStart
    && connection.pageEnd === observation.pageEnd;
}

function connectionPage(rows: z.infer<typeof rowSchema>[], identityKeys: string[], limit: number) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  let nextCursor: string | null = null;
  // Advance past scanned records, including stale ones, while leaving the lookahead for the next page.
  if (rows.length > limit && last) {
    const date = last.published_at === null ? 'null' : new Date(last.published_at).toISOString();
    nextCursor = date + '|' + last.id;
  }
  const candidates: Array<{ connection: EvidenceConnection; observation: DiscoveryObservation }> = [];
  for (const row of page) {
    try {
      const connection = evidenceConnectionSchema.parse(row.body);
      const observation = parseStoredObservation(row.payload);
      if (row.id !== connection.id || !identityKeys.includes(connection.identityKey)
        || !matchesObservation(connection, observation)) continue;
      candidates.push({ connection, observation });
    } catch { /* Invalid archived evidence never becomes a client citation. */ }
  }
  return { candidates, nextCursor };
}


export function createConnectionRepository(db: SupabaseClient, suppliedIdentityRepository?: ConnectionIdentityRepository, institutionAllocator?: InstitutionAllocator,readSnapshot?:EntityQueryReadSnapshot): ConnectionReadRepository {
  return {
    async bindAuthority(input: AuthorityBinding) {
      const binding = authorityBindingSchema.parse(input);
      const { data, error } = await db.rpc('store_authority_binding', { p_binding: binding });
      if (error) throw new Error('AUTHORITY_BINDING_FAILED', { cause: error });
      const result = receiptSchema.parse(data);
      if (result.inserted + result.unchanged !== 1) throw new Error('AUTHORITY_BINDING_COUNT_MISMATCH');
      return result;
    },
    async storeEvidence(input: EvidenceConnection[]) {
      if (input.length > 500) throw new Error('EVIDENCE_BATCH_TOO_LARGE');
      const connections = input.map(connection => evidenceConnectionSchema.parse(connection));
      if (!connections.length) return { inserted: 0, unchanged: 0 };
      const { data, error } = await db.rpc('store_evidence_connections', { p_connections: connections });
      if (error) throw new Error('EVIDENCE_STORAGE_FAILED', { cause: error });
      const result = receiptSchema.parse(data);
      if (result.inserted + result.unchanged !== connections.length) throw new Error('EVIDENCE_STORAGE_COUNT_MISMATCH');
      return result;
    },
    async lookupEntityEvidence(entityId: string, limit = 20, cursor: string | null = null,
      options?: { signal?: AbortSignal }): Promise<EntityEvidenceReadPage> {
      if (!z.uuid().safeParse(entityId).success || !Number.isInteger(limit) || limit < 1 || limit > 50
        || (cursor !== null && !cursorSchema.safeParse(cursor).success)) throw new Error('INVALID_EVIDENCE_LOOKUP');
      const signal = options?.signal;
      signal?.throwIfAborted();
      let personReadiness = readSnapshot?.personReadiness;
      let personDiagnostic = personReadiness
        ? personDiagnosticFromReadiness(personReadiness, 'lookup_person_entity_evidence_result') : null;
      if (personReadiness && 'hydrationDiagnostics' in personReadiness) {
        const keys = personReadiness.hydrationDiagnostics?.filter(row => row.canonicalId === entityId).map(row => row.identityKey);
        personDiagnostic ??= personDiagnosticFromReadiness(personReadiness, 'lookup_person_entity_evidence_result', keys);
      }
      const personStatus = (): Pick<EntityEvidenceReadPage, 'personSection' | 'personReadiness'> => ({
        ...(personDiagnostic ? { personSection: { state: 'unavailable', diagnostic: personDiagnostic } } : {}),
        ...(personReadiness && hasPersonReadinessDiagnostic(personReadiness) ? { personReadiness } : {}),
      });
      const receivePersonEnvelope = (input: unknown, keys: string[]) => {
        const envelope = z.object({ rows: z.array(rowSchema).max(limit + 1), readiness: personReadinessSchema,
          diagnostic: personReadDiagnosticSchema.nullable() }).strict().parse(input);
        personReadiness = envelope.readiness;
        personDiagnostic = envelope.diagnostic ?? personDiagnostic ?? personDiagnosticFromReadiness(envelope.readiness,
          'lookup_person_entity_evidence_result', keys);
        return envelope.rows;
      };
      const bindingRead=async()=>{
        if(readSnapshot)return {data:readSnapshot.bindings.filter(row=>authorityBindingSchema.parse(row.body).entityId===entityId).slice(0,51),error:null};
        let request = db.from('entity_authority_bindings').select('body,identity_key,register_id').eq('entity_id', entityId).limit(51);
        if (signal) request = request.abortSignal(signal);
        return await request;
      };
      const { data: storedBindings, error: bindingError } = await bindingRead();
      signal?.throwIfAborted();
      if (bindingError) throw new Error('CONNECTION_BINDING_READ_FAILED', { cause: bindingError });
      if (!storedBindings?.length) {
        const key = authorityKey('za-verified-people', 'person:' + entityId.toLowerCase());
        if (readSnapshot) {
          if (personReadiness) personDiagnostic ??= personDiagnosticFromReadiness(personReadiness,
            'lookup_person_entity_evidence_result', [key]);
        } else {
          let canonicalRequest = db.from('entities').select('type').eq('id', entityId);
          if (signal) canonicalRequest = canonicalRequest.abortSignal(signal);
          const { data: canonical, error: canonicalError } = await canonicalRequest.maybeSingle();
          signal?.throwIfAborted();
          if (canonicalError) throw new Error('CONNECTION_ENTITY_READ_FAILED', { cause: canonicalError });
          if (canonical && z.object({ type: z.string() }).parse(canonical).type === 'person') {
            try {
              let personRequest = db.rpc('lookup_person_entity_evidence_result', {
                p_identity_keys: [key], p_limit: limit, p_cursor: cursor,
              });
              if (signal) personRequest = personRequest.abortSignal(signal);
              const { data: person, error: personError } = await personRequest;
              signal?.throwIfAborted();
              if (personError) throw personError;
              receivePersonEnvelope(person, [key]);
            } catch (failure) {
              signal?.throwIfAborted();
              personDiagnostic = personDiagnosticFromError(failure, 'lookup_person_entity_evidence_result');
            }
          }
        }
        return { citations: [], nextCursor: null, ...personStatus() };
      }
      if (storedBindings.length > 50) return { citations: [], nextCursor: null, ...personStatus() };
      const bindings: AuthorityBinding[] = [];
      for (const row of storedBindings) {
        const stored = z.object({ register_id: z.string().optional(), body: z.unknown() }).parse(row);
        const metadata = z.object({ registerId: z.string() }).safeParse(stored.body);
        const isPerson = (stored.register_id ?? (metadata.success ? metadata.data.registerId : null)) === 'za-verified-people';
        try {
          const binding = authorityBindingSchema.parse(stored.body);
          if (binding.entityId !== entityId) throw new Error('CONNECTION_ENTITY_MISMATCH');
          bindings.push(binding);
        } catch (failure) {
          if (!isPerson) throw failure;
          personDiagnostic ??= personDiagnosticFromError(failure, 'lookup_person_entity_evidence_result');
        }
      }
      const identityKeys = [...new Set(bindings.map(binding => binding.identityKey))];
      if (!identityKeys.length) return { citations: [], nextCursor: null, ...personStatus() };
      if (personReadiness) personDiagnostic ??= personDiagnosticFromReadiness(personReadiness,
        'lookup_person_entity_evidence_result', identityKeys);
      const evidenceRead=async()=>{
        if(readSnapshot){
          const candidates=readSnapshot.evidence.filter(row=>identityKeys.includes(evidenceConnectionSchema.parse(row.body).identityKey));
          const [date,id]=cursor?.split('|')??[];
          const rows=candidates.filter(row=>!cursor||Date.parse(row.published_at!)<Date.parse(date)||(Date.parse(row.published_at!)===Date.parse(date)&&row.id>id))
            .sort((a,b)=>Date.parse(b.published_at!)-Date.parse(a.published_at!)||a.id.localeCompare(b.id)).slice(0,limit+1);
          return {data:rows,error:null};
        }
        const args = { p_identity_keys: identityKeys, p_limit: limit, p_cursor: cursor };
        const request = (name: string) => {
          const lookup = db.rpc(name, args);
          return signal ? lookup.abortSignal(signal) : lookup;
        };
        const [nonperson, person] = await Promise.allSettled([
          request('lookup_nonperson_entity_evidence'), request('lookup_person_entity_evidence_result'),
        ]);
        signal?.throwIfAborted();
        if (nonperson.status === 'rejected') throw nonperson.reason;
        if (nonperson.value.error) return { data: null, error: nonperson.value.error };
        const nonpersonRows = z.array(rowSchema).max(limit + 1).parse(nonperson.value.data ?? []);
        let personRows: z.infer<typeof rowSchema>[] = [];
        try {
          if (person.status === 'rejected') throw person.reason;
          if (person.value.error) throw person.value.error;
          personRows = receivePersonEnvelope(person.value.data, identityKeys);
        } catch (failure) {
          signal?.throwIfAborted();
          personDiagnostic = personDiagnosticFromError(failure, 'lookup_person_entity_evidence_result');
        }
        const rows = [...nonpersonRows, ...personRows].sort(evidenceOrder).slice(0, limit + 1);
        return { data: rows, error: null };
      };
      const { data, error } = await evidenceRead();
      signal?.throwIfAborted();
      if (error) throw new Error('CONNECTION_LOOKUP_FAILED', { cause: error });
      const rows = z.array(rowSchema).max(limit + 1).parse(data ?? []);
      const { candidates, nextCursor } = connectionPage(rows, identityKeys, limit);
      const includeAppointments = appointmentsEnabled() && cursor === null;
      if (!candidates.length && !includeAppointments) return { citations: [], nextCursor, ...personStatus() };
      const repository = suppliedIdentityRepository ?? (await import('./repository')).createEntityEvidenceRepository(db);
      const allocator = institutionAllocator ?? repository.institutionAllocator;
      const now = Date.now();
      const appointments: NonNullable<EntityEvidencePage['appointments']> = [];
      const temporalCitations: EntityEvidencePage['citations'] = [];
      const profileSets = new Map<string, VerifiedProfile[]>();
      await Promise.all([...new Set(includeAppointments ? identityKeys : candidates.map(candidate => candidate.connection.identityKey))].map(async key => {
        try {
        const source = await repository.loadIdentitySource(key, signal);
        signal?.throwIfAborted();
        if (!source) return;
        const profile = projectIdentitySource(source, now);
        if (!profile || profile.identityKey !== key || profile.existingEntityId !== entityId) return;
        if (includeAppointments) {
          const evidence = await loadAppointmentEvidence(db, profile, now, signal);
          appointments.push(...evidence.appointments);
          if (!profile.role && evidence.tenures.length) temporalCitations.push(...await loadTenurePassages(db, profile, evidence.tenures, limit, now, signal));
        }
        if (!profile.role && !profile.personIdentity && profile.type === 'person') return;
        if (profile.type !== 'person') {
          // Institution profiles skip competitor checks; each candidate is self-verified.
          profileSets.set(key, [profile]);
          return;
        }
        const competitors = await repository.loadIdentitySourcesForName(profile.name, 50, signal);
        signal?.throwIfAborted();
        if (!competitors.complete || competitors.sources.length > 50) return;
        const profiles = competitors.sources.map(candidate => projectIdentitySource(candidate, now));
        if (profiles.some(candidate => !candidate)) return;
        const verified = [...new Map(profiles.map(candidate => [candidate!.identityKey, candidate!])).values()];
        if (profile.personIdentity && new Set(verified.map(candidate => candidate.existingEntityId ?? candidate.identityKey)).size !== 1) return;
        if (verified.some(candidate => candidate.identityKey === key)) profileSets.set(key, verified);
        } catch (failure) {
          signal?.throwIfAborted();
          if (!(failure instanceof PersonReadUnavailableError)) throw failure;
          personDiagnostic = failure.diagnostic;
        }
      }));
      const current = readSnapshot?snapshotCurrentObservations(readSnapshot,candidates.map(candidate=>candidate.observation))
        :await currentObservations(db, candidates.map(candidate => candidate.observation), signal);
      signal?.throwIfAborted();
      const citations: EntityEvidencePage['citations'] = [];
      for (const { connection, observation } of candidates) {
        const profiles = profileSets.get(connection.identityKey);
        if (!current.has(observation.id) || !profiles) continue;
        const isInstitution = profiles.length === 1 && profiles[0].type !== 'person';
        if (isInstitution && allocator) {
          const institutionDecision = allocator.allocateInstitutionPassage(
            { text: observation.text, contentSha256: observation.contentSha256,
              name: { start: observation.start, end: observation.end, text: observation.name },
              context: { start: 0, end: Array.from(observation.text).length }, publishedAt: connection.publishedAt },
            now,
          );
          if (institutionDecision.state !== 'allocated' || institutionDecision.identityKey !== connection.identityKey) continue;
          citations.push({ connectionId: connection.id, identityKey: connection.identityKey, sourceId: observationRecordId(observation)!, name: connection.name,
            sourceUrl: connection.sourceUrl, sourceClass: connection.sourceClass, publishedAt: connection.publishedAt,
            pageStart: connection.pageStart, pageEnd: connection.pageEnd, contextText: observation.text,
            mentionSpan: { start: connection.spanStart, end: connection.spanEnd, text: connection.name },
            allocationReason: institutionDecision.reason });
          continue;
        }
        if (isInstitution) continue;
        const decision = allocateMention(profiles, { text: observation.text, contentSha256: observation.contentSha256,
          name: { start: observation.start, end: observation.end, text: observation.name },
          context: { start: 0, end: Array.from(observation.text).length }, publishedAt: connection.publishedAt }, now);
        // Validated against the connection's own binding of the resolved canonical person.
        if (!allocationSupportsBinding(decision, connection.identityKey, profiles)) continue;
        citations.push({ connectionId: connection.id, identityKey: connection.identityKey, sourceId: observationRecordId(observation)!, name: connection.name,
          sourceUrl: connection.sourceUrl, sourceClass: connection.sourceClass, publishedAt: connection.publishedAt,
          pageStart: connection.pageStart, pageEnd: connection.pageEnd, contextText: observation.text,
          mentionSpan: { start: connection.spanStart, end: connection.spanEnd, text: connection.name },
          allocationReason: decision.reason });
      }
      return { citations: [...citations, ...temporalCitations].slice(0, limit), nextCursor,
        ...personStatus(),
        ...(includeAppointments ? { appointments: appointments.sort((a, b) => a.id.localeCompare(b.id)) } : {}) };
    },
  };
}

/** Shared bounded consumer adapter; canonical IDs do not create new name aliases. */
export async function loadConnectedPassageMentions(db: SupabaseClient, repository: ConnectionIdentityRepository,
  identityKey: string, entityId: string, limit: number, signal?: AbortSignal, institutionAllocator?: InstitutionAllocator,readSnapshot?:EntityQueryReadSnapshot,
  personIdentity = false) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('INVALID_EVIDENCE_LOOKUP');
  const connections = createConnectionRepository(db, repository, institutionAllocator,readSnapshot);
  const citations: EntityEvidencePage['citations'] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 3 && citations.length < limit; page++) {
    signal?.throwIfAborted();
    const result = await connections.lookupEntityEvidence(entityId, limit - citations.length, cursor, { signal });
    if (personIdentity && result.personSection) throw new PersonReadUnavailableError(result.personSection.diagnostic, result);
    // Every citation was proved under a binding of this entity; other bindings of the same canonical
    // person are kept with their own binding so the evidence reader validates them against it.
    citations.push(...result.citations);
    if (!result.nextCursor || result.nextCursor === cursor) break;
    cursor = result.nextCursor;
  }
  return citations.map(citation => ({ ...(citation.identityKey === identityKey ? {} : { identityKey: citation.identityKey }),
    sourceId: citation.sourceId, sourceUrl: citation.sourceUrl,
    sourceClass: citation.sourceClass, page: citation.pageStart, pageEnd: citation.pageEnd, mention: { text: citation.contextText,
      contentSha256: sha256(citation.contextText), name: citation.mentionSpan,
      context: { start: 0, end: Array.from(citation.contextText).length }, publishedAt: citation.publishedAt } }));
}
