import { z } from 'zod';
import { sha256, stableJson } from './discovery';
import { parseParliamentParties, PARTY_DIRECTORY_URL } from './connectors/parliament-parties';
import { genericSourceClaimExtractor } from './general-entity-evidence';
export const ORGANIZATION_REGISTER_ID = 'za-verified-organizations';
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const captureSchema = z.object({ kind: z.enum(['parliament_parties', 'cipc_record', 'mdb_record', 'government_record']),
    sourceUrl: z.url(), sourceSha256: digest, retrievedAt: z.iso.datetime({ offset: true }), raw: z.string().min(1).max(2000000) }).strict();
export type OrganizationCapture = z.infer<typeof captureSchema>;
const canonicalSchema = z.object({ id: z.uuid(), name: z.string().min(1).max(256), type: z.string(), metadata: z.record(z.string(), z.unknown()).nullable() }).strict();
export type OrganizationCanonical = z.infer<typeof canonicalSchema>;
export interface OrganizationProof {
    canonicalId: string;
    canonicalName: string;
    expected: OrganizationCanonical | null;
    identityKey: string;
    authorityId: string;
    name: string;
    aliases: string[];
    type: 'political_party' | 'company' | 'institution' | 'context';
    geographicCode: string | null;
    boundaryVersion: string | null;
    sourceUrl: string;
    sourceSha256: string;
    sourceText: string;
    observedAt: string;
    expiresAt: string;
}
export interface OrganizationArchive {
    version: 'organization-source-archive-v1';
    captures: OrganizationCapture[];
    census: OrganizationCanonical[];
    identities: OrganizationProof[];
    deferrals: Array<{
        name: string;
        reason: string;
    }>;
}
const possibleName = (value: string) => normalize(value).replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\b(party|pty|ltd|limited)\b/gu, ' ').replace(/\s+/gu, ' ').trim();
const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
function canonicalId(key: string) {
    const h = sha256('organization:' + key);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
function aliasesOf(entity: OrganizationCanonical): string[] {
    const aliases = entity.metadata?.aliases;
    return [entity.name, ...(Array.isArray(aliases) ? aliases.filter((a): a is string => typeof a === 'string') : []),
        ...(typeof entity.metadata?.alias === 'string' ? [entity.metadata.alias] : [])];
}
function sameSourceIdentity(a: OrganizationProof, b: OrganizationProof) {
    const names = new Set([a.name, ...a.aliases].map(normalize));
    return a.canonicalId === b.canonicalId || [b.name, ...b.aliases].some(name => names.has(normalize(name)));
}
function validateCapture(input: OrganizationCapture, now: number) {
    const source = captureSchema.parse(input), url = new URL(source.sourceUrl);
    if (!Number.isFinite(now) || url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
        || sha256(source.raw) !== source.sourceSha256 || Buffer.byteLength(source.raw) > 2000000
        || Date.parse(source.retrievedAt) > now || now - Date.parse(source.retrievedAt) >= 7 * 86400000)
        throw new Error('ORGANIZATION_SOURCE_INVALID');
    const allowed = source.kind === 'parliament_parties' ? source.sourceUrl === PARTY_DIRECTORY_URL
        : source.kind === 'cipc_record' ? ['cipc.co.za', 'www.cipc.co.za', 'eservices.cipc.co.za'].includes(url.hostname)
            : source.kind === 'mdb_record' ? ['demarcation.org.za', 'www.demarcation.org.za'].includes(url.hostname)
                : url.hostname === 'gov.za' || url.hostname === 'www.gov.za';
    if (!allowed)
        throw new Error('ORGANIZATION_SOURCE_NOT_APPROVED');
    return source;
}
type Extracted = Omit<OrganizationProof, 'canonicalId' | 'canonicalName' | 'expected' | 'identityKey' | 'sourceUrl' | 'sourceSha256' | 'observedAt' | 'expiresAt'>;
function extract(source: OrganizationCapture, now: number): {
    records: Extracted[];
    deferrals: OrganizationArchive['deferrals'];
} {
    if (source.kind === 'parliament_parties') {
        const parsed = parseParliamentParties(source.raw, { sourceUrl: source.sourceUrl, sourceSha256: source.sourceSha256, retrievedAt: source.retrievedAt }, now);
        return { records: parsed.entries.filter(e => e.state === 'supported').map(e => ({ authorityId: 'parliament:' + e.authorityId!, name: e.name,
                aliases: e.aliases, type: 'political_party', geographicCode: null, boundaryVersion: null, sourceText: e.recordText })),
            deferrals: parsed.entries.filter(e => e.state !== 'supported').map(e => ({ name: e.name, reason: e.reason })) };
    }
    const claims = genericSourceClaimExtractor(source.raw);
    const value = (kind: string) => { const values = [...new Set(claims.filter(c => c.kind === kind).map(c => c.value))]; return values.length === 1 ? values[0] : null; };
    const name = value('official_name'), category = value('category'), registration = value('registration_number'), geo = value('geographic_identifier'), boundary = value('boundary_version');
    const expectedType = source.kind === 'cipc_record' ? 'company' : source.kind === 'mdb_record' ? 'geography' : 'institution';
    if (!name || category !== expectedType || (category === 'company' && !registration) || (category === 'geography' && (!geo || !boundary)))
        return { records: [], deferrals: [{ name: name ?? '(unresolved)', reason: 'missing_source_identity_fields' }] };
    return { records: [{ name, aliases: claims.filter(c => c.kind === 'alias').map(c => c.value),
                type: category === 'geography' ? 'context' : category as 'company' | 'institution',
            authorityId: source.kind + ':' + (geo?stableJson([geo,boundary]):registration??source.sourceUrl), geographicCode: geo, boundaryVersion: boundary, sourceText: source.raw }], deferrals: [] };
}
/** Reconcile source identities without merging canonical rows or borrowing identifiers. */
export function prepareOrganizationArchive(captures: OrganizationCapture[], census: OrganizationCanonical[], now = Date.now()): OrganizationArchive {
    const inputs = z.array(captureSchema).min(1).max(50).parse(captures);
    const canonical = z.array(canonicalSchema).max(10000).parse(census);
    if (new Set(canonical.map(e => e.id)).size !== canonical.length || inputs.reduce((sum, s) => sum + Buffer.byteLength(s.raw), 0) > 8000000)
        throw new Error('ORGANIZATION_INPUT_INVALID');
    const identities: OrganizationProof[] = [], deferrals: OrganizationArchive['deferrals'] = [];
    for (const input of inputs) {
        const source = validateCapture(input, now), result = extract(source, now);
        deferrals.push(...result.deferrals);
        for (const record of result.records) {
            const key = sha256(stableJson([ORGANIZATION_REGISTER_ID, record.authorityId]));
            const sourceNames = [record.name, ...record.aliases].map(normalize);
            const matches = canonical.filter(e => aliasesOf(e).some(name => sourceNames.includes(normalize(name)) || possibleName(name) === possibleName(record.name)) ||
                (Array.isArray(e.metadata?.authorityKeys) && e.metadata.authorityKeys.includes(key)));
            const existing: OrganizationCanonical | null = matches[0] ?? null;
            if (matches.length > 1) {
                deferrals.push({ name: record.name, reason: 'canonical_alias_conflict' });
                continue;
            }
            if (existing) {
                const keys = existing.metadata?.authorityKeys;
                const linked = Array.isArray(keys) && keys.includes(key);
                // A complete official party directory supports a prospective bootstrap mapping,
                // checked against the whole census and rechecked transactionally at publication.
                const partyBootstrap = source.kind === 'parliament_parties' && normalize(existing.name) === normalize(record.name)
                    && (!Array.isArray(keys) || keys.length === 0);
                const registrationMatch = record.type === 'company' && existing.metadata?.registrationNumber === record.authorityId.slice('cipc_record:'.length);
                const geographicMatch = record.type === 'context' && existing.metadata?.geographicCode === record.geographicCode
                    && existing.metadata?.boundaryVersion === record.boundaryVersion;
                if (existing.type !== record.type || (!linked && !partyBootstrap && !registrationMatch && !geographicMatch)) {
                    deferrals.push({ name: record.name, reason: 'canonical_authority_requires_resolution' });
                    continue;
                }
            }
            const id = existing?.id ?? canonicalId(key);
            if (!existing && canonical.some(e => e.id === id)) {
                deferrals.push({ name: record.name, reason: 'canonical_id_conflict' });
                continue;
            }
            const proof: OrganizationProof = { ...record, canonicalId: id, canonicalName: existing?.name ?? record.name, expected: existing,
                identityKey: key, sourceUrl: source.sourceUrl, sourceSha256: source.sourceSha256, observedAt: source.retrievedAt,
                expiresAt: new Date(Date.parse(source.retrievedAt) + 7 * 86400000).toISOString() };
            const prior = identities.find(e => e.identityKey === key);
            if (prior) {
                if (stableJson(prior) !== stableJson(proof)) {
                    throw new Error('CONFLICTING_ORGANIZATION_IDENTITY');
                }
                continue;
            }
            identities.push(proof);
        }
    }
    const conflict = identities.filter(a => identities.some(b => a !== b && sameSourceIdentity(a, b)));
    deferrals.push(...conflict.map(e => ({ name: e.name, reason: 'source_identity_conflict' })));
    return { version: 'organization-source-archive-v1', captures: inputs, census: canonical, identities: identities.filter(e => !conflict.includes(e)), deferrals };
}
const verifiedArchives = new WeakMap<object, {
    archive: OrganizationArchive;
    from: number;
    until: number;
}>();
function freeze<T>(value: T): T { if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
} return value; }
export function verifyOrganizationArchive(input: unknown, now = Date.now()): OrganizationArchive {
    if (!input || typeof input !== 'object')
        throw new Error('ORGANIZATION_ARCHIVE_INVALID');
    const prior = verifiedArchives.get(input);
    if (prior && now >= prior.from && now < prior.until)
        return prior.archive;
    const archive = input as OrganizationArchive;
    const rebuilt = prepareOrganizationArchive(archive.captures, archive.census, now);
    if (stableJson(rebuilt) !== stableJson(archive))
        throw new Error('ORGANIZATION_ARCHIVE_MISMATCH');
    const verified = freeze(rebuilt);
    verifiedArchives.set(verified, { archive: verified, from: Math.max(...verified.captures.map(s => Date.parse(s.retrievedAt))), until: Math.min(...verified.captures.map(s => Date.parse(s.retrievedAt) + 7 * 86400000)) });
    return verified;
}
