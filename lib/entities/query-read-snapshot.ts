import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { sha256 } from './discovery';
import type { RegisterCollection } from './connectors/parliament';
import type { ObservationSource } from './surface-observations';
import type { DiscoveryObservation } from './observations';
import { observationMatchesCurrentSource, observationRecordId } from './current-observation';
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const reference = z.object({ identity_key: digest, record_id: z.string(), normalized_name: z.string(), version_id: digest });
const canonical = z.object({ id: z.uuid(), name: z.string(), type: z.string(), authority_keys: z.array(digest).max(50) });
const schema = z.object({ version: z.literal('entity-query-context-v1'), observedAt: z.string(),
    references: z.array(reference).max(3000), heads: z.array(z.object({ register_id: z.string(), version_id: digest, revoked: z.boolean() })).max(3),
    archives: z.array(z.object({ id: digest, collection: z.unknown() })).max(3),
    canonicals: z.array(z.object({ identityKey: digest, rows: z.array(canonical).max(51) })).max(51),
    bindings: z.array(z.object({ body: z.unknown() })).max(400),
    evidence: z.array(z.object({ id: digest, body: z.unknown(), payload: z.unknown(), published_at: z.string().nullable() })).max(400),
    sources: z.array(z.object({ source_identity: z.enum(['articles', 'knowledge_chunks', 'pmg_content']), source_record_id: z.string(), record: z.unknown().nullable() })).max(400),
}).strict();
const sourceSchema = z.object({ text: z.string().max(1000000), url: z.string().nullable(), publishedAt: z.string().nullable(),
    pageStart: z.number().int().nullable(), pageEnd: z.number().int().nullable(), class: z.enum(['news', 'document', 'parliament']) });
export type EntityQueryReadSnapshot = z.infer<typeof schema>;
/** One fresh database statement supplies public evidence; no ownership, source or head data is cached between requests. */
export async function loadQueryReadSnapshot(db: SupabaseClient, names: string[], words: string[], signal?: AbortSignal,
    archiveVersions: string[] = [], entityIds: string[] = []): Promise<EntityQueryReadSnapshot | null> {
    signal?.throwIfAborted();
    try {
        let request = db.rpc('load_entity_query_context_v2', { p_names: names, p_words: words,
            p_archive_versions: archiveVersions, p_entity_ids: entityIds });
        if (signal)
            request = request.abortSignal(signal);
        const { data, error } = await request;
        signal?.throwIfAborted();
        if (error)
            return null;
        if (JSON.stringify(data).length > 16000000)
            throw new Error('QUERY_CONTEXT_TOO_LARGE');
        const snapshot = schema.parse(data), age = Date.now() - Date.parse(snapshot.observedAt);
        if (!Number.isFinite(age) || age < -1000 || age > 10000)
            throw new Error('QUERY_CONTEXT_EXPIRED');
        return snapshot;
    }
    catch (error) {
        signal?.throwIfAborted();
        if (error instanceof Error && error.message === 'QUERY_CONTEXT_TOO_LARGE') {
            throw error;
        }
        return null;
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
