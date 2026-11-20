import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { ORGANIZATION_REGISTER_ID, validateOrganizationCollection, organizationCollectionIdentities } from './connectors/organizations';
import { INSTITUTION_REGISTER_ID, validateInstitutionCollection, institutionCollectionIdentities } from './connectors/institutions';
import type { RegisterCollection } from './connectors/parliament';
import { authorityBindingSchema, buildInstitutionEvidenceConnection } from './connections';
import { createConnectionRepository } from './connection-repository';
import { allocateInstitutionMention, type InstitutionIdentity } from './institution-adapter';
import { observeExtractedNames, type ObservationSource } from './surface-observations';
import { stageObservations, observationInputSchema, type DiscoveryObservation } from './observations';
import { createEntityEvidenceRepository } from './repository';
import { projectIdentitySource } from './identity-source';
import { allocateMention } from './discovery';
import { buildEvidenceConnection } from './connections';
import { hasPersonReadinessDiagnostic, personReadFailure, personHydrationDiagnosticSchema, personHydrationDiagnosticPage, logPersonReadiness, type PersonReadiness } from './person-readiness';
export interface PublishedCorpusConnector {
    personReadiness: PersonReadiness;
    inventory: ReadonlyArray<{ identityKey: string; canonicalId: string; versionId: string; names: readonly string[] }>;
    hydrationDiagnosticPage?(after?: string | null, limit?: number): {
        diagnostics: z.infer<typeof personHydrationDiagnosticSchema>[]; diagnosticCount: number; nextCursor: string | null; hasMore: boolean;
    };
    connect(sources: ObservationSource[]): Promise<{
        observations: number;
        inserted: number;
        unchanged: number;
        deferred: number;
        personReadiness?: PersonReadiness;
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
    check();
    const repository = createEntityEvidenceRepository(db);
    // Non-person inventory is complete before the optional person boundary is entered.
    let personSources: Awaited<ReturnType<typeof repository.loadPublishedPersonSources>>['sources'] = [];
    let personReadiness: PersonReadiness;
    const hydrationDiagnostics: z.infer<typeof personHydrationDiagnosticSchema>[] = [];
    function hydrationDiagnosticPage(after: string | null = null, limit = 100) {
        return personHydrationDiagnosticPage(hydrationDiagnostics, after, limit);
    }
    try {
        personReadiness = await repository.getPersonReadinessStatus();
        if (personReadiness.state === 'ready') {
            const published = await repository.loadPublishedPersonSources(check, (row, error) => {
                const failure = personReadFailure(error);
                if (failure.state !== 'unavailable') throw new Error('PERSON_READINESS_INVALID');
                hydrationDiagnostics.push(personHydrationDiagnosticSchema.parse({ identityKey: row.identity_key,
                    canonicalId: row.record_id, publicationHash: row.publication_hash,
                    reason: 'PERSON_IDENTITY_PUBLICATION_MISMATCH', ...failure.operatorDiagnostic }));
                logPersonReadiness(failure, 'corpus-person-source', { identityKey: row.identity_key, canonicalId: row.record_id });
            });
            personSources = published.sources;
            personReadiness = published.readiness;
            if (hydrationDiagnostics.length && personReadiness.state === 'ready') {
                const page = hydrationDiagnosticPage();
                personReadiness = { ...personReadiness, acceptedCount: personSources.length,
                    hydrationDiagnostics: page.diagnostics, hydrationDiagnosticCount: page.diagnosticCount,
                    nextHydrationDiagnosticCursor: page.nextCursor, hasMoreHydrationDiagnostics: page.hasMore };
            }
        }
    } catch (error) {
        check();
        personReadiness = personReadFailure(error);
    }
    logPersonReadiness(personReadiness, 'corpus-connector');
    const profiles = personSources.map(source => repository.projectAcceptedIdentity(source, Date.now())!);
    const personSourcesByKey = new Map(profiles.map((profile, index) => [profile.identityKey, personSources[index]]));
    const personNames = personSources.map(source => repository.acceptedIdentityNames(source));
    const nonpersonNames = [...new Set(issued.flatMap(identity => [identity.name, ...identity.aliases]))];
    if (nonpersonNames.length > 500)
        throw new Error('CONNECTION_SURFACE_LIMIT');
    const names = [...new Set([...nonpersonNames, ...personNames.flat()])];
    const inventory = Object.freeze([
        ...issued.map(identity => ({ identityKey: identity.identityKey, canonicalId: identity.canonicalId,
            versionId: versions.get(identity.identityKey)!, names: Object.freeze([identity.name, ...identity.aliases]) })),
        ...profiles.map((profile, index) => ({ identityKey: profile.identityKey, canonicalId: profile.existingEntityId!,
            versionId: profile.evidence.snapshotSha256, names: Object.freeze(personNames[index]) })),
    ].map(row => Object.freeze(row)));
    const surfaceOwners = new Map<string, Set<string>>();
    for (const identity of inventory) for (const name of identity.names) {
        const normalized = normalizeEntityName(name), owners = surfaceOwners.get(normalized) ?? new Set<string>();
        owners.add(identity.identityKey); surfaceOwners.set(normalized, owners);
    }
    return { inventory, personReadiness, hydrationDiagnosticPage, async connect(sources) {
            const result = { observations: 0, inserted: 0, unchanged: 0, deferred: 0,
                ...(hasPersonReadinessDiagnostic(personReadiness) ? { personReadiness } : {}) };
            let pending: DiscoveryObservation[] = [];
            const flush = async () => {
                if (!pending.length) {
                    return;
                }
                check();
                const staged = await stageObservations(db, pending.map(row => observationInputSchema.strip().parse(row)));
                result.observations += staged.inserted + staged.unchanged;
                const currentProfiles = personSources.map(source => projectIdentitySource(source, Date.now())).filter(profile => profile !== null);
                const connections = pending.flatMap(observation => {
                    if (!observation.sourceUrl || !observation.publishedAt) {
                        result.deferred++;
                        return [];
                    }
                    // Shared canonical/alias surfaces remain observations, even when one local context fits.
                    const owners = surfaceOwners.get(normalizeEntityName(observation.name));
                    if (!owners || owners.size !== 1) { result.deferred++; return []; }
                    const decision = allocateInstitutionMention(issued, { text: observation.text, contentSha256: observation.contentSha256,
                        name: { text: observation.name, start: observation.start, end: observation.end }, context: { start: 0, end: Array.from(observation.text).length }, publishedAt: observation.publishedAt });
                    if (decision.state !== 'allocated') {
                        const personDecision = allocateMention(currentProfiles, { text: observation.text, contentSha256: observation.contentSha256,
                          name: { text: observation.name, start: observation.start, end: observation.end },
                          context: { start: 0, end: Array.from(observation.text).length }, publishedAt: observation.publishedAt }, Date.now());
                        if (personDecision.state === 'allocated') {
                            const candidate = personSourcesByKey.get(personDecision.identityKey!);
                            if (!candidate) throw new Error('PERSON_CONNECTION_OWNER_MISSING');
                            return [buildEvidenceConnection(observation, personDecision.identityKey!, [candidate])];
                        }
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
                    for (let nameStart = 0; nameStart < names.length; nameStart += 500) {
                        check();
                        for (const observation of observeExtractedNames({ ...source, text, sourceRecordId: `${source.sourceRecordId}:${windowStart}` }, names.slice(nameStart, nameStart + 500))) {
                            const absolute = windowStart + observation.start;
                            if (absolute < start || absolute >= start + 1200)
                                continue;
                            pending.push(observation);
                            if (pending.length === 500)
                                await flush();
                        }
                    }
                }
            }
            await flush();
            return result;
        } };
}
