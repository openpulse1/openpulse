import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { sha256 } from './discovery';
import type { RegisterCollection } from './connectors/parliament';
import type { ObservationSource } from './surface-observations';
import type { DiscoveryObservation } from './observations';
import { observationMatchesCurrentSource, observationRecordId } from './current-observation';
import { personPublicationRevisionSchema } from './person-identity';
import { personReadinessSchema, personReadFailure, personHydrationDiagnosticSchema, personHydrationDiagnosticPage, logPersonReadiness } from './person-readiness';
import { authorityBindingSchema, evidenceConnectionSchema } from './connections';
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const reference = z.object({ identity_key: digest, record_id: z.string(), normalized_name: z.string(), version_id: digest,
    register_id: z.string().optional() });
const canonical = z.object({ id: z.uuid(), name: z.string(), type: z.string(), authority_keys: z.array(digest).max(50) });
const schema = z.object({ version: z.literal('entity-query-context-v1'), observedAt: z.string(),
    personReadiness: personReadinessSchema.optional(),
    references: z.array(reference).max(3000), heads: z.array(z.object({ register_id: z.string(), version_id: digest, revoked: z.boolean(),
      publication_revision: personPublicationRevisionSchema.nullable().optional() })).max(4),
    // At most 51 matched identity versions plus the three complete non-person registers.
    archives: z.array(z.object({ id: digest, collection: z.unknown() })).max(54),
    canonicals: z.array(z.object({ identityKey: digest, rows: z.array(canonical).max(51) })).max(51),
    bindings: z.array(z.object({ body: z.unknown(), identity_key: digest.optional(), register_id: z.string().optional() })).max(400),
    evidence: z.array(z.object({ id: digest, body: z.unknown(), payload: z.unknown(), published_at: z.string().nullable(),
      identity_key: digest.optional(), register_id: z.string().optional() })).max(400),
    sources: z.array(z.object({ source_identity: z.enum(['articles', 'knowledge_chunks', 'pmg_content']), source_record_id: z.string(), record: z.unknown().nullable() })).max(400),
}).strict();
const sourceSchema = z.object({ text: z.string().max(1000000), url: z.string().nullable(), publishedAt: z.string().nullable(),
    pageStart: z.number().int().nullable(), pageEnd: z.number().int().nullable(), class: z.enum(['news', 'document', 'parliament']) });
export type EntityQueryReadSnapshot = z.infer<typeof schema>;
/** One fresh database statement supplies public evidence; no ownership, source or head data is cached between requests. */
export async function loadQueryReadSnapshot(db: SupabaseClient, names: string[], words: string[], signal?: AbortSignal,
    archiveVersions: string[] = [], entityIds: string[] = [], diagnosticAfter: string | null = null): Promise<EntityQueryReadSnapshot | null> {
    signal?.throwIfAborted();
    try {
        let request = db.rpc('load_entity_query_context_v2', { p_names: names, p_words: words,
            p_archive_versions: archiveVersions, p_entity_ids: entityIds });
        if (signal)
            request = request.abortSignal(signal);
        const { data, error } = await request;
        signal?.throwIfAborted();
        if (error)
            throw new Error('QUERY_CONTEXT_READ_FAILED', { cause: error });
        if (JSON.stringify(data).length > 16000000)
            throw new Error('QUERY_CONTEXT_TOO_LARGE');
        const raw = schema.extend({ personReadiness: z.unknown().optional(),
            canonicals: z.array(z.object({ identityKey: digest, rows: z.array(z.unknown()).max(51) })).max(51) }).parse(data);
        const nonpersonKeys = new Set(raw.references.filter(row => row.register_id && row.register_id !== 'za-verified-people').map(row => row.identity_key));
        const personKeys = new Set(raw.references.filter(row => row.register_id === 'za-verified-people').map(row => row.identity_key));
        const failures: z.infer<typeof personHydrationDiagnosticSchema>[] = [];
        const excludedPersonKeys = new Set<string>();
        let personReadiness: EntityQueryReadSnapshot['personReadiness'];
        if (raw.personReadiness !== undefined) {
            const parsed = personReadinessSchema.safeParse(raw.personReadiness);
            if (parsed.success) personReadiness = parsed.data;
            else {
                if (!nonpersonKeys.size) throw parsed.error;
                personReadiness = personReadFailure(parsed.error);
                for (const key of personKeys) excludedPersonKeys.add(key);
                logPersonReadiness(personReadiness, 'combined-snapshot-readiness');
            }
        }
        function recordPersonFailure(key: string, error: unknown) {
            const failure = personReadFailure(error);
            if (failure.state !== 'unavailable') throw error;
            const owner = raw.references.find(reference => reference.identity_key === key)?.record_id;
            const diagnostic = personHydrationDiagnosticSchema.parse({ identityKey: key,
                canonicalId: z.uuid().safeParse(owner).success ? owner : null, publicationHash: null,
                reason: 'PERSON_IDENTITY_PUBLICATION_MISMATCH', ...failure.operatorDiagnostic });
            failures.push(diagnostic);
            logPersonReadiness(failure, 'combined-snapshot-row', { identityKey: key, canonicalId: diagnostic.canonicalId });
        }
        const canonicalRows = raw.canonicals.flatMap(row => {
            if (excludedPersonKeys.has(row.identityKey)) return [];
            const parsed = z.array(canonical).max(51).safeParse(row.rows);
            if (parsed.success) return [{ ...row, rows: parsed.data }];
            if (!nonpersonKeys.size || !personKeys.has(row.identityKey)) throw parsed.error;
            excludedPersonKeys.add(row.identityKey);
            recordPersonFailure(row.identityKey, parsed.error);
            return [];
        });
        function validPersonRow(row: { body: unknown; identity_key?: string; register_id?: string }, kind: 'binding' | 'evidence') {
            const bodyKey = z.object({ identityKey: digest }).safeParse(row.body);
            const key = row.identity_key ?? (bodyKey.success ? bodyKey.data.identityKey : undefined);
            const isPerson = row.register_id === 'za-verified-people' || key !== undefined && personKeys.has(key);
            if (!isPerson) return true;
            if (personReadiness?.state === 'unavailable' || key && excludedPersonKeys.has(key)) return false;
            const validated = kind === 'binding' ? authorityBindingSchema.safeParse(row.body) : evidenceConnectionSchema.safeParse(row.body);
            if (validated.success) return true;
            if (!nonpersonKeys.size || !key) throw validated.error;
            recordPersonFailure(key, validated.error);
            return false;
        }
        const bindings = raw.bindings.filter(row => validPersonRow(row, 'binding'));
        const evidence = raw.evidence.filter(row => validPersonRow(row, 'evidence'));
        if (failures.length && personReadiness?.state === 'ready') {
            const page = personHydrationDiagnosticPage(failures, diagnosticAfter);
            personReadiness = { ...personReadiness, hydrationDiagnostics: page.diagnostics, hydrationDiagnosticCount: page.diagnosticCount,
                nextHydrationDiagnosticCursor: page.nextCursor, hasMoreHydrationDiagnostics: page.hasMore };
        }
        const snapshot = schema.parse({ ...raw, canonicals: canonicalRows, bindings, evidence, personReadiness,
            references: raw.references.filter(row => !excludedPersonKeys.has(row.identity_key)),
            heads: personReadiness?.state === 'unavailable' ? raw.heads.filter(row => row.register_id !== 'za-verified-people') : raw.heads });
        const age = Date.now() - Date.parse(snapshot.observedAt);
        if (!Number.isFinite(age) || age < -1000 || age > 10000)
            throw new Error('QUERY_CONTEXT_EXPIRED');
        if (snapshot.personReadiness) logPersonReadiness(snapshot.personReadiness, 'query-snapshot');
        return snapshot;
    }
    catch (error) {
        signal?.throwIfAborted();
        if (error instanceof Error && error.message === 'QUERY_CONTEXT_EXPIRED') return null;
        throw error;
    }
}
export function snapshotCollection(snapshot: EntityQueryReadSnapshot, version: string): RegisterCollection {
    const row = snapshot.archives.find(archive => archive.id === version);
    if (!row)
        throw new Error('REGISTER_ARCHIVE_UNAVAILABLE');
    return row.collection as RegisterCollection;
}
export function snapshotCurrentObservations(snapshot: EntityQueryReadSnapshot, observations: DiscoveryObservation[]): Set<string> {
    const sources = new Map<string, ObservationSource | null>();
    for (const row of snapshot.sources) {
        const key = row.source_identity + ':' + row.source_record_id;
        const parsed = sourceSchema.safeParse(row.record);
        if (!parsed.success) {
            sources.set(key, null);
            continue;
        }
        const value = parsed.data;
        sources.set(key, { sourceIdentity: row.source_identity, sourceRecordId: row.source_record_id, text: value.text,
            sourceSha256: sha256(value.text), sourceUrl: value.url, publishedAt: value.publishedAt,
            pageStart: value.pageStart, pageEnd: value.pageEnd, sourceClass: value.class });
    }
    return new Set(observations.filter(observation => observationMatchesCurrentSource(observation, sources.get(observation.sourceIdentity + ':' + observationRecordId(observation)) ?? null)).map(observation => observation.id));
}
