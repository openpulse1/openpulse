import type { SupabaseClient } from '@supabase/supabase-js';
import { sha256, stableJson } from './discovery';
import { ORGANIZATION_REGISTER_ID, buildOrganizationCollection, validateOrganizationCollection } from './connectors/organizations';
import { INSTITUTION_REGISTER_ID, buildInstitutionRegisterCollection, validateInstitutionCollection } from './connectors/institutions';
import type { RegisterCollection } from './connectors/parliament';
import { prepareOrganizationArchive, type OrganizationArchive, type OrganizationCapture } from './organization-source';
import { SOURCE_POLICIES, prepareInstitutionSourceArchive, type CanonicalEntity, type InstitutionSourceArchive } from './non-parliament-evidence';
import { publishOrganizations } from './organization-publication';
import { publishInstitutions } from './institution-publication';
async function collect(url: string, maxBytes: number, deadline: number, fetchImpl: typeof fetch) {
    const remaining = deadline - Date.now();
    if (remaining <= 0)
        throw new Error('ENTITY_REFRESH_DEADLINE');
    const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(Math.min(8000, remaining)) });
    if (response.status !== 200 || (response.url && response.url !== url) || !/^text\/(html|plain)(?:;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body)
        throw new Error('ENTITY_SOURCE_UNAVAILABLE');
    const reader = response.body.getReader(), buffers: Uint8Array[] = [];
    let size = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done)
                break;
            size += value.byteLength;
            if (size > maxBytes || Date.now() >= deadline) {
                throw new Error('ENTITY_SOURCE_LIMIT');
            }
            buffers.push(value);
        }
    }
    catch (error) {
        await reader.cancel().catch(() => { });
        throw error;
    }
    finally {
        reader.releaseLock();
    }
    const bytes=Buffer.concat(buffers),raw=bytes.toString('utf8');
    if(!Buffer.from(raw,'utf8').equals(bytes))throw new Error('ENTITY_SOURCE_ENCODING');
    return { raw, contentType: response.headers.get('content-type')! };
}
async function census(db: SupabaseClient, deadline: number): Promise<CanonicalEntity[]> {
    const result: CanonicalEntity[] = [];
    for (let start = 0; start < 10000; start += 500) {
        if (Date.now() >= deadline)
            throw new Error('ENTITY_REFRESH_DEADLINE');
        const { data, error } = await db.from('entities').select('id,name,type,metadata').order('id').range(start, start + 499);
        if (error) {
            throw new Error('CANONICAL_CENSUS_UNAVAILABLE');
        }
        result.push(...data as CanonicalEntity[] ?? []);
        if ((data?.length ?? 0) < 500)
            return result;
    }
    throw new Error('CANONICAL_CENSUS_LIMIT');
}
async function organizations(db: SupabaseClient, input: RegisterCollection, entities: CanonicalEntity[], deadline: number, fetchImpl: typeof fetch) {
    const old = JSON.parse(input.raw) as OrganizationArchive;
    const historic = Math.max(...old.captures.map(source => Date.parse(source.retrievedAt)));
    const previous = validateOrganizationCollection(input, historic);
    const archive = JSON.parse(previous.raw) as OrganizationArchive;
    const captures: OrganizationCapture[] = [];
    for (const source of archive.captures) {
        const { raw } = await collect(source.sourceUrl, 2000000, deadline, fetchImpl);
        captures.push({ ...source, raw, sourceSha256: sha256(raw), retrievedAt: new Date().toISOString() });
    }
    const collection = buildOrganizationCollection(prepareOrganizationArchive(captures, entities));
    if (Date.now() >= deadline)
        throw new Error('ENTITY_REFRESH_DEADLINE');
    return publishOrganizations(db, collection);
}
async function institutions(db: SupabaseClient, input: RegisterCollection, entities: CanonicalEntity[], deadline: number, fetchImpl: typeof fetch) {
    const old = JSON.parse(input.raw) as InstitutionSourceArchive;
    const previous = validateInstitutionCollection(input, Date.parse(old.package.prepared_at));
    const archive = JSON.parse(previous.raw) as InstitutionSourceArchive;
    const files: Record<string, string> = {};
    const sources = await Promise.all(SOURCE_POLICIES.map(async (policy) => {
        const htmlFile = policy.key + '.html', receiptFile = policy.key + '.receipt.json';
        let html: string | null = null;
        let receipt: Record<string, unknown>;
        try {
            const captured = await collect(policy.url, 1000000, deadline, fetchImpl);
            if (!/^text\/html(?:;|$)/i.test(captured.contentType))
                throw new Error('ENTITY_SOURCE_TYPE');
            html = captured.raw;
            files[htmlFile] = html;
            receipt = { version: 'official-capture-receipt-v1', requested_url: policy.url, retrieved_at: new Date().toISOString(), status: 'captured',
                final_url: policy.url, http_status: 200, content_type: captured.contentType, bytes: Buffer.byteLength(html), source_sha256: sha256(html), file: htmlFile };
        }
        catch {
            receipt = { version: 'official-capture-receipt-v1', requested_url: policy.url, retrieved_at: new Date().toISOString(), status: 'unavailable',
                final_url: null, http_status: null, bytes: 0, source_sha256: null, file: null, error: 'official_source_unavailable' };
        }
        files[receiptFile] = stableJson(receipt);
        return { key: policy.key, receipt_file: receiptFile, receipt_sha256: sha256(files[receiptFile]), html_file: html === null ? null : htmlFile, html_sha256: html === null ? null : sha256(html) };
    }));
    const fresh = prepareInstitutionSourceArchive(entities, { version: 'non-parliament-captures-v2', sources }, files, archive.package.implementation_sha256);
    const collection = buildInstitutionRegisterCollection(fresh);
    if (collection.snapshot.records.length < previous.snapshot.records.length)
        throw new Error('INSTITUTION_REFRESH_INCOMPLETE');
    if (Date.now() >= deadline)
        throw new Error('ENTITY_REFRESH_DEADLINE');
    return publishInstitutions(db, collection);
}
/** Refresh only already initialized registers. A failed collection never extends an old source's lifetime. */
export async function refreshPublishedEntityRegisters(db: SupabaseClient, deadline: number, fetchImpl: typeof fetch = fetch) {
    const results: Array<{
        registerId: string;
        status: 'fresh' | 'revoked' | 'refreshed' | 'failed';
    }> = [];
    let entities: Promise<CanonicalEntity[]> | undefined;
    for (const registerId of [INSTITUTION_REGISTER_ID, ORGANIZATION_REGISTER_ID]) {
        try {
            const { data: head, error } = await db.from('entity_register_heads').select('version_id,observed_at,revoked').eq('register_id', registerId).maybeSingle();
            if (error) {
                throw new Error('REGISTER_HEAD_UNAVAILABLE');
            }
            if (!head)
                continue;
            if (head.revoked) {
                results.push({ registerId, status: 'revoked' });
                continue;
            }
            const age = Date.now() - Date.parse(head.observed_at);
            if (!Number.isFinite(age) || age < 0)
                throw new Error('REGISTER_HEAD_CLOCK');
            if (age < 86400000) {
                results.push({ registerId, status: 'fresh' });
                continue;
            }
            const { data, error: readError } = await db.from('entity_register_versions').select('collection').eq('id', head.version_id).single();
            if (readError || !data)
                throw new Error('REGISTER_ARCHIVE_UNAVAILABLE');
            entities ??= census(db, deadline);
            if (registerId === ORGANIZATION_REGISTER_ID)
                await organizations(db, data.collection as RegisterCollection, await entities, deadline, fetchImpl);
            else
                await institutions(db, data.collection as RegisterCollection, await entities, deadline, fetchImpl);
            results.push({ registerId, status: 'refreshed' });
        }
        catch {
            results.push({ registerId, status: 'failed' });
        }
    }
    return results;
}
