import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { ORGANIZATION_REGISTER_ID, validateOrganizationCollection, organizationCollectionIdentities } from './connectors/organizations';
import { INSTITUTION_REGISTER_ID, validateInstitutionCollection, institutionCollectionIdentities } from './connectors/institutions';
import type { RegisterCollection } from './connectors/parliament';
import { authorityBindingSchema, buildInstitutionEvidenceConnection } from './connections';
import { createConnectionRepository } from './connection-repository';
import { allocateInstitutionMention, type InstitutionIdentity } from './institution-adapter';
import { observeExtractedNames, type ObservationSource } from './surface-observations';
import { stageObservations, observationInputSchema, type DiscoveryObservation } from './observations';
export interface PublishedCorpusConnector {
    connect(sources: ObservationSource[]): Promise<{
        observations: number;
        inserted: number;
        unchanged: number;
        deferred: number;
    }>;
}
/** A background scan writes only literal mentions of already published authority identities. */
export async function createPublishedCorpusConnector(db: SupabaseClient, deadline: number): Promise<PublishedCorpusConnector> {
    const check = () => { if (Date.now() >= deadline)
        throw new Error('DISCOVERY_SCAN_DEADLINE'); };
    check();
    const groups = await Promise.all([INSTITUTION_REGISTER_ID, ORGANIZATION_REGISTER_ID].map(async (registerId) => {
        const { data: head, error } = await db.from('entity_register_heads').select('version_id,revoked').eq('register_id', registerId).maybeSingle();
        if (error) {
            throw new Error('CONNECTION_REGISTER_UNAVAILABLE');
        }
        if (!head || head.revoked)
            return null;
        const { data, error: archiveError } = await db.from('entity_register_versions').select('collection').eq('id', head.version_id).single();
        if (archiveError || !data) {
            throw new Error('CONNECTION_ARCHIVE_UNAVAILABLE');
        }
        check();
        const collection = registerId === ORGANIZATION_REGISTER_ID ? validateOrganizationCollection(data.collection as RegisterCollection) : validateInstitutionCollection(data.collection as RegisterCollection);
        if (collection.snapshot.registerId !== registerId || collection.receipt.snapshotSha256 !== head.version_id)
            throw new Error('CONNECTION_REGISTER_CHANGED');
        const identities = registerId === ORGANIZATION_REGISTER_ID ? organizationCollectionIdentities(collection) : institutionCollectionIdentities(collection);
        return { collection, identities };
    }));
    const versions = new Map<string, string>(), issued: InstitutionIdentity[] = [];
    for (const group of groups) {
        if (!group)
            continue;
        const keys = group.identities.map(identity => identity.identityKey), bindings = new Map<string, z.infer<typeof authorityBindingSchema>>();
        for (let start = 0; start < keys.length; start += 100) {
            check();
            const { data, error } = await db.from('entity_authority_bindings').select('body').in('identity_key', keys.slice(start, start + 100)).limit(101);
            if (error || (data?.length ?? 0) > 100)
                throw new Error('CONNECTION_BINDINGS_UNAVAILABLE');
            for (const row of data ?? []) {
                const binding = authorityBindingSchema.parse(row.body);
                bindings.set(binding.identityKey, binding);
            }
        }
        for (const identity of group.identities) {
            const binding = bindings.get(identity.identityKey);
            if (!binding)
                continue;
            if (binding.entityId !== identity.canonicalId || binding.registerId !== group.collection.snapshot.registerId || binding.authorityId !== identity.authorityUri)
                throw new Error('CONNECTION_BINDING_CONFLICT');
            issued.push(identity);
            versions.set(identity.identityKey, group.collection.receipt.snapshotSha256);
        }
    }
    const names = [...new Set(issued.flatMap(identity => [identity.name, ...identity.aliases]))];
    if (names.length > 500)
        throw new Error('CONNECTION_SURFACE_LIMIT');
    return { async connect(sources) {
            const result = { observations: 0, inserted: 0, unchanged: 0, deferred: 0 };
            let pending: DiscoveryObservation[] = [];
            const flush = async () => {
                if (!pending.length) {
                    return;
                }
                check();
                const staged = await stageObservations(db, pending.map(row => observationInputSchema.strip().parse(row)));
                result.observations += staged.inserted + staged.unchanged;
                const connections = pending.flatMap(observation => {
                    if (!observation.sourceUrl || !observation.publishedAt) {
                        result.deferred++;
                        return [];
                    }
                    const decision = allocateInstitutionMention(issued, { text: observation.text, contentSha256: observation.contentSha256,
                        name: { text: observation.name, start: observation.start, end: observation.end }, context: { start: 0, end: Array.from(observation.text).length }, publishedAt: observation.publishedAt });
                    if (decision.state !== 'allocated') {
                        result.deferred++;
                        return [];
                    }
                    return [buildInstitutionEvidenceConnection(observation, decision.identityKey!, issued, versions.get(decision.identityKey!)!)];
                });
                check();
                const stored = await createConnectionRepository(db).storeEvidence(connections);
                result.inserted += stored.inserted;
                result.unchanged += stored.unchanged;
                pending = [];
            };
            if (!names.length)
                return result;
            for (const source of sources) {
                if (source.text.length > 1000000)
                    throw new Error('DISCOVERY_INPUT_TOO_LARGE');
                const chars = Array.from(source.text);
                for (let start = 0; start < chars.length; start += 1200) {
                    check();
                    const windowStart = Math.max(0, start - 200), text = chars.slice(windowStart, windowStart + 1800).join('');
                    for (const observation of observeExtractedNames({ ...source, text, sourceRecordId: `${source.sourceRecordId}:${windowStart}` }, names)) {
                        const absolute = windowStart + observation.start;
                        if (absolute < start || absolute >= start + 1200)
                            continue;
                        pending.push(observation);
                        if (pending.length === 500)
                            await flush();
                    }
                }
            }
            await flush();
            return result;
        } };
}
