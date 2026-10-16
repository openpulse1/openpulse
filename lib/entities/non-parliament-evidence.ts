import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'cheerio';
import { z } from 'zod';
import { authorityKey, stableJson } from './discovery';

export const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
export const DB_ENTITY_TYPES = ['political_party', 'company', 'person', 'industry', 'institution', 'context'] as const;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.iso.datetime({ offset: true });
const fileName = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,100}$/);
const category = z.enum(['constitutional_body', 'statutory_body', 'law_enforcement_unit', 'trade_union', 'civic_organization', 'unknown']);
export type InstitutionalCategory = z.infer<typeof category>;

/** Institutional subtype and parentage are distinct from the broad database type. */
export function categoryToDbType(value: InstitutionalCategory): 'institution' | 'requires_schema_change' | null {
  if (['constitutional_body', 'statutory_body', 'law_enforcement_unit'].includes(value)) return 'institution';
  return value === 'unknown' ? null : 'requires_schema_change';
}

export const NON_PARLIAMENT_COHORT = [
  { id: '744d772b-bbe5-4b7a-9e0b-447e00f83d09', name: 'NPA', officialName: 'National Prosecuting Authority', authorityUri: 'https://www.npa.gov.za/about-npa' },
  { id: '633ceca5-d4d8-4fd0-8b45-6993f84fa19f', name: 'IPID', officialName: 'Independent Police Investigative Directorate', authorityUri: 'https://www.gov.za/news/media-statements/independent-complaints-directorate-has-changed-independent-police' },
  { id: '5f1c682b-82de-4b4d-9335-eb003727fbb8', name: 'Hawks', officialName: 'Directorate for Priority Crime Investigation', authorityUri: 'https://www.gov.za/news/media-statements/minister-senzo-mchunu-official-handing-over-vehicles-directorate-priority' },
] as const;

export const SOURCE_POLICIES = [
  { key: 'npa-about', cohort: 0, url: NON_PARLIAMENT_COHORT[0].authorityUri, selector: '#main-container .region-content' },
  { key: 'ipid-home', cohort: 1, url: 'https://www.ipid.gov.za/', selector: 'body' },
  { key: 'ipid-government', cohort: 1, url: NON_PARLIAMENT_COHORT[1].authorityUri, selector: 'article .field--name-body' },
  { key: 'hawks-dpci', cohort: 2, url: 'https://www.saps.gov.za/dpci/vision_mission_mandate.php', selector: 'body' },
  { key: 'hawks-government', cohort: 2, url: NON_PARLIAMENT_COHORT[2].authorityUri, selector: 'article .field--name-body' },
] as const;
type SourceKey = typeof SOURCE_POLICIES[number]['key'];
const sourceKey = z.enum(SOURCE_POLICIES.map(policy => policy.key) as [SourceKey, ...SourceKey[]]);
const cohortFor = (key: SourceKey) => NON_PARLIAMENT_COHORT[SOURCE_POLICIES.find(policy => policy.key === key)!.cohort];

const captureRow = z.object({ key: sourceKey, receipt_file: fileName, receipt_sha256: digest,
  html_file: fileName.nullable(), html_sha256: digest.nullable() }).strict();
export const captureManifestSchema = z.object({ version: z.literal('non-parliament-captures-v2'), sources: z.array(captureRow).length(SOURCE_POLICIES.length) }).strict();
const receiptSchema = z.object({ version: z.literal('official-capture-receipt-v1'), requested_url: z.url(),
  retrieved_at: timestamp, status: z.enum(['captured', 'unavailable']), final_url: z.url().nullable(),
  http_status: z.number().int().min(100).max(599).nullable(), content_type: z.string().optional(),
  bytes: z.number().int().nonnegative(), source_sha256: digest.nullable(), file: fileName.nullable(), error: z.string().max(1000).optional() }).strict();
const censusRow = z.object({ id: z.uuid(), name: z.string().trim().min(1).max(256),
  type: z.enum(DB_ENTITY_TYPES), metadata: z.record(z.string(), z.json()).nullable() }).strict();
export type CanonicalEntity = z.infer<typeof censusRow>;
const spanSchema = z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive(), text: z.string().min(1).max(2000) }).strict();
const claimSchema = z.object({ kind: z.enum(['official_name', 'alias', 'category', 'legal_basis', 'parent_organization']),
  value: z.string().min(1).max(500), basis: z.enum(['explicit', 'classification']), span: spanSchema }).strict();
export type IdentityClaim = z.infer<typeof claimSchema>;
const extractionSchema = z.object({ key: sourceKey, source_url: z.url(), source_sha256: digest,
  retrieved_at: timestamp, expires_at: timestamp, text_projection: z.literal('official-primary-content-v2'),
  source_text: z.string().max(200000), text_sha256: digest, official_name: z.string().min(1).max(256),
  aliases: z.array(z.string().min(1).max(256)).max(20), category,
  parent_organization: z.string().min(1).max(256).nullable(), claims: z.array(claimSchema).min(2).max(30) }).strict();
export type IdentityExtraction = z.infer<typeof extractionSchema>;
const sourceState = z.object({ key: sourceKey, state: z.enum(['available', 'unavailable', 'unresolved']),
  source_url: z.url(), receipt_sha256: digest, source_sha256: digest.nullable(),
  retrieved_at: timestamp, error: z.string().nullable(), extraction: extractionSchema.nullable() }).strict();
const identitySchema = z.object({ namespace: z.literal('za-non-parliament-institutions'), authority_id_basis: z.literal('official_source_uri'),
  authority_uri: z.url(), identity_key: digest, source_keys: z.array(sourceKey).min(1),
  official_name: z.string(), aliases: z.array(z.string()), subtype: category }).strict();
const entrySchema = z.object({ canonical_id: z.uuid(), current_name: z.string(), current_type: z.enum(DB_ENTITY_TYPES),
  current_fingerprint: digest, disposition: z.enum(['supported', 'unsupported', 'unresolved', 'unchanged']),
  proposed_type: z.enum(['institution', 'requires_schema_change']).nullable(),
  identity: identitySchema.nullable(), reason: z.string(), clientVisible: z.literal(false) }).strict();
const packageSchema = z.object({ package_version: z.literal('non-parliament-reconciliation-v2'), prepared_at: timestamp,
  package_sha256: digest, implementation_sha256: digest, census_sha256: digest, capture_manifest_sha256: digest,
  census_entity_count: z.number().int().nonnegative(), supported_count: z.number().int().nonnegative(),
  unsupported_count: z.number().int().nonnegative(), unresolved_count: z.number().int().nonnegative(), unchanged_count: z.number().int().nonnegative(),
  entries: z.array(entrySchema).max(10000), sources: z.array(sourceState).length(SOURCE_POLICIES.length),
  state: z.literal('internal_candidate'), clientVisible: z.literal(false) }).strict();
export type ReconciliationPackage = z.infer<typeof packageSchema>;

/** Reject changed files, special files, invalid UTF-8 and oversized inputs before parsing. */
function readBounded(path: string, maxBytes = 1_000_000): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > maxBytes) throw new Error('INVALID_OR_OVERSIZED_INPUT');
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    if (bytes.length > maxBytes || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('INPUT_CHANGED_DURING_READ');
    if (!Buffer.from(bytes.toString('utf8')).equals(bytes)) throw new Error('INVALID_UTF8');
    return bytes;
  } finally { closeSync(fd); }
}

function policyFor(key: SourceKey) {
  const result = SOURCE_POLICIES.find(policy => policy.key === key);
  if (!result) throw new Error('SOURCE_NOT_APPROVED');
  return result;
}

export function projectedSourceText(raw: Buffer | string, key: SourceKey): string {
  const $ = load(raw.toString());
  const title = $('title').text();
  $('script,style,noscript,nav,header,footer,[hidden],[aria-hidden="true"]').remove();
  const primary = $(policyFor(key).selector);
  if (primary.length !== 1) throw new Error('SOURCE_LAYOUT_CHANGED');
  primary.find('p,li,h1,h2,h3,div,td,tr,br').append(' ');
  return `${title}\n${primary.text()}`.replace(/\s+/gu, ' ').trim();
}

function claim(text: string, kind: IdentityClaim['kind'], value: string, needle: string, basis: IdentityClaim['basis'] = 'explicit'): IdentityClaim {
  const offset = text.indexOf(needle);
  if (offset < 0) throw new Error(`CLAIM_NOT_FOUND:${kind}`);
  const start = Array.from(text.slice(0, offset)).length;
  return { kind, value, basis, span: { start, end: start + Array.from(needle).length, text: needle } };
}

/** Source-specific assertions, not the mere presence of a name in navigation. */
function extractClaims(key: SourceKey, text: string): { category: InstitutionalCategory; claims: IdentityClaim[]; parent: string | null } {
  const name = cohortFor(key).officialName;
  const claims = [claim(text, 'official_name', name, name)];
  if (key === 'npa-about') {
    const basis = 'Section 179(2) of the Constitution empowers the National Prosecuting Authority to institute criminal proceedings';
    claims.push(claim(text, 'alias', 'NPA', 'About the NPA'), claim(text, 'legal_basis', 'Section 179(2) of the Constitution', basis),
      claim(text, 'category', 'constitutional_body', basis, 'classification'));
    return { category: 'constitutional_body', claims, parent: null };
  }
  if (key === 'ipid-government') {
    const basis = 'This change is brought about by the Independent Police Investigative Directorate Act, No. 1 of 2011';
    claims.push(claim(text, 'alias', 'IPID', `${name} (IPID)`), claim(text, 'legal_basis', 'Independent Police Investigative Directorate Act, No. 1 of 2011', basis),
      claim(text, 'category', 'statutory_body', basis, 'classification'));
    return { category: 'statutory_body', claims, parent: null };
  }
  if (key === 'hawks-government') {
    const basis = 'our police officers, particularly those serving within the DPCI, to better serve and protect our citizens.';
    claims.push(claim(text, 'alias', 'Hawks', `${name} (Hawks)`), claim(text, 'category', 'law_enforcement_unit', basis, 'classification'));
    return { category: 'law_enforcement_unit', claims, parent: null };
  }
  if (key === 'hawks-dpci') {
    const basis = 'the need to establish a Directorate within the SAPS is to prevent, combat and investigate National Priority Offences';
    claims.push(claim(text, 'alias', 'DPCI', `${name} (DPCI)`), claim(text, 'category', 'law_enforcement_unit', basis, 'classification'),
      claim(text, 'parent_organization', 'South African Police Service', basis));
    return { category: 'law_enforcement_unit', claims, parent: 'South African Police Service' };
  }
  // A newly reachable homepage must receive its own reviewed parser before supplying claims.
  throw new Error('SOURCE_PARSER_NOT_APPROVED');
}

export function parseOfficialCapture(raw: Buffer, key: SourceKey, receiptInput: unknown, now = Date.now()): IdentityExtraction {
  const policy = policyFor(key), receipt = receiptSchema.parse(receiptInput);
  if (!Number.isFinite(now) || raw.length > 1_000_000 || !Buffer.from(raw.toString('utf8')).equals(raw)) throw new Error('INVALID_CAPTURE_INPUT');
  if (receipt.status !== 'captured' || receipt.requested_url !== policy.url || receipt.final_url !== policy.url
    || receipt.http_status !== 200 || !/^text\/html(?:;|$)/i.test(receipt.content_type ?? '')
    || receipt.source_sha256 !== sha256(raw) || receipt.bytes !== raw.length || !receipt.file || receipt.error) throw new Error('COLLECTION_RECEIPT_MISMATCH');
  const retrieved = Date.parse(receipt.retrieved_at);
  if (retrieved > now || now - retrieved >= 7 * 86400000) throw new Error('SOURCE_STALE_OR_FUTURE_DATED');
  const text = projectedSourceText(raw, key), data = extractClaims(key, text);
  return extractionSchema.parse({ key, source_url: policy.url, source_sha256: sha256(raw), retrieved_at: receipt.retrieved_at,
    expires_at: new Date(retrieved + 7 * 86400000).toISOString(), text_projection: 'official-primary-content-v2',
    source_text: text, text_sha256: sha256(text), official_name: cohortFor(key).officialName,
    aliases: data.claims.filter(item => item.kind === 'alias').map(item => item.value), category: data.category,
    parent_organization: data.parent, claims: data.claims });
}

function loadSource(row: z.infer<typeof captureRow>, base: string, now: number, read = readBounded): z.infer<typeof sourceState> {
  const policy = policyFor(row.key), rawReceipt = read(join(base, row.receipt_file));
  if (sha256(rawReceipt) !== row.receipt_sha256) throw new Error('RECEIPT_HASH_MISMATCH');
  const receipt = receiptSchema.parse(JSON.parse(rawReceipt.toString('utf8')));
  if (receipt.requested_url !== policy.url || Date.parse(receipt.retrieved_at) > now) throw new Error('RECEIPT_SOURCE_OR_CLOCK_MISMATCH');
  const common = { key: row.key, source_url: policy.url, receipt_sha256: row.receipt_sha256, retrieved_at: receipt.retrieved_at };
  if (receipt.status === 'unavailable') {
    if (row.html_file !== null || row.html_sha256 !== null || receipt.file !== null || receipt.source_sha256 !== null
      || receipt.bytes !== 0 || receipt.final_url !== null || receipt.http_status !== null || !receipt.error) throw new Error('INVALID_UNAVAILABLE_RECEIPT');
    return { ...common, state: 'unavailable', source_sha256: null, error: receipt.error, extraction: null };
  }
  if (!row.html_file || !row.html_sha256 || receipt.file !== row.html_file) throw new Error('CAPTURE_REFERENCE_MISMATCH');
  const raw = read(join(base, row.html_file));
  if (sha256(raw) !== row.html_sha256) throw new Error('CAPTURE_HASH_MISMATCH');
  // Receipt/hash/origin/freshness failures are invalid inputs, never source unavailability.
  if (receipt.source_sha256 !== row.html_sha256 || receipt.bytes !== raw.length || receipt.final_url !== policy.url
    || receipt.http_status !== 200 || !/^text\/html(?:;|$)/i.test(receipt.content_type ?? '') || receipt.error) throw new Error('COLLECTION_RECEIPT_MISMATCH');
  if (now - Date.parse(receipt.retrieved_at) >= 7 * 86400000) throw new Error('SOURCE_STALE_OR_FUTURE_DATED');
  try {
    return { ...common, state: 'available', source_sha256: row.html_sha256, error: null, extraction: parseOfficialCapture(raw, row.key, receipt, now) };
  } catch (error) {
    if (!(error instanceof Error) || !/^(SOURCE_LAYOUT_CHANGED|SOURCE_PARSER_NOT_APPROVED|CLAIM_NOT_FOUND:)/.test(error.message)) throw error;
    return { ...common, state: 'unresolved', source_sha256: row.html_sha256, error: error.message, extraction: null };
  }
}

const normalize = (value: string): string => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
function entityNames(entity: CanonicalEntity): string[] {
  const aliases = entity.metadata?.aliases, alias = entity.metadata?.alias;
  return [entity.name, ...(Array.isArray(aliases) ? aliases.filter((value): value is string => typeof value === 'string') : []), ...(typeof alias === 'string' ? [alias] : [])];
}

function reconcile(entity: CanonicalEntity, census: CanonicalEntity[], sources: z.infer<typeof sourceState>[]): z.infer<typeof entrySchema> {
  const base = { canonical_id: entity.id, current_name: entity.name, current_type: entity.type,
    current_fingerprint: sha256(stableJson(entity)), clientVisible: false as const };
  const unresolved = (reason: string): z.infer<typeof entrySchema> => ({ ...base, disposition: 'unresolved', proposed_type: null, identity: null, reason });
  const cohort = NON_PARLIAMENT_COHORT.find(row => row.id === entity.id);
  if (!cohort) return unresolved('outside_reviewed_cohort');
  const evidence = sources.flatMap(source => cohortFor(source.key).id === entity.id && source.extraction ? [source.extraction] : []);
  if (!evidence.length) return unresolved('no_usable_official_identity_evidence');
  if (new Set(evidence.map(item => item.category)).size !== 1) return unresolved('conflicting_institutional_categories');
  const names = [...new Set(evidence.flatMap(item => [item.official_name, ...item.aliases]))];
  if (!names.some(name => normalize(name) === normalize(entity.name)) || !['political_party', 'institution'].includes(entity.type)) return unresolved('canonical_identity_drift');
  if (census.some(other => other.id !== entity.id && entityNames(other).some(name => names.some(candidate => normalize(candidate) === normalize(name))))) return unresolved('canonical_name_or_alias_conflict');
  const subtype = evidence[0].category, proposedType = categoryToDbType(subtype);
  if (!proposedType) return unresolved('institutional_category_unknown');
  const identity = { namespace: 'za-non-parliament-institutions' as const, authority_id_basis: 'official_source_uri' as const,
    authority_uri: cohort.authorityUri, identity_key: authorityKey('za-non-parliament-institutions', cohort.authorityUri),
    source_keys: evidence.map(item => item.key), official_name: cohort.officialName,
    aliases: names.filter(name => name !== cohort.officialName), subtype };
  if (proposedType === 'requires_schema_change') return { ...base, disposition: 'unsupported', proposed_type: proposedType, identity, reason: 'organization_category_requires_schema_change' };
  return { ...base, disposition: entity.type === proposedType ? 'unchanged' : 'supported', proposed_type: proposedType, identity,
    reason: entity.type === proposedType ? 'existing_broad_type_supported' : 'official_identity_supports_type_correction' };
}

export function implementationHash(): string {
  const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
  return sha256(stableJson(['lib/entities/non-parliament-evidence.ts', 'scripts/prepare-non-parliament-evidence.ts', 'lib/entities/discovery.ts']
    .map(file => [file, sha256(readBounded(join(root,file)))])));
}

export function reconciliationHash(input: Omit<ReconciliationPackage, 'package_sha256'> | ReconciliationPackage): string {
  const payload = Object.fromEntries(Object.entries(input).filter(([key]) => !['package_sha256', 'prepared_at'].includes(key)));
  return sha256(stableJson(payload));
}

/** Complete, internal-only candidates. No canonical changes, bindings, or evidence connections are published. */
export function prepareReconciliation(censusPath: string, manifestPath: string, now = Date.now()): ReconciliationPackage {
  if (!Number.isFinite(now)) throw new Error('INVALID_CLOCK');
  const rawCensus = readBounded(censusPath, 4_000_000), rawManifest = readBounded(manifestPath, 2_000_000);
  return prepareData(rawCensus, rawManifest, dirname(resolve(manifestPath)), readBounded, implementationHash(), now);
}

function prepareData(rawCensus: Buffer, rawManifest: Buffer, base: string, read: (path: string) => Buffer, implementation: string, now: number): ReconciliationPackage {
  const census = z.array(censusRow).max(10000).parse(JSON.parse(rawCensus.toString('utf8')));
  if (new Set(census.map(entity => entity.id)).size !== census.length) throw new Error('DUPLICATE_CANONICAL_ID');
  const manifest = captureManifestSchema.parse(JSON.parse(rawManifest.toString('utf8')));
  if (new Set(manifest.sources.map(row => row.key)).size !== SOURCE_POLICIES.length) throw new Error('INCOMPLETE_OR_DUPLICATE_SOURCE_MANIFEST');
  const sources = SOURCE_POLICIES.map(policy => loadSource(manifest.sources.find(row => row.key === policy.key)!, base, now, read));
  const entries = census.map(entity => reconcile(entity, census, sources));
  const payload = { package_version: 'non-parliament-reconciliation-v2' as const, prepared_at: new Date(now).toISOString(),
    implementation_sha256: implementation, census_sha256: sha256(rawCensus), capture_manifest_sha256: sha256(rawManifest),
    census_entity_count: census.length, supported_count: entries.filter(entry => entry.disposition === 'supported').length,
    unsupported_count: entries.filter(entry => entry.disposition === 'unsupported').length, unresolved_count: entries.filter(entry => entry.disposition === 'unresolved').length,
    unchanged_count: entries.filter(entry => entry.disposition === 'unchanged').length, entries, sources,
    state: 'internal_candidate' as const, clientVisible: false as const };
  return packageSchema.parse({ ...payload, package_sha256: reconciliationHash(payload) });
}

export function writeReconciliationPackage(pkg: ReconciliationPackage, outputPath: string): void {
  const output = resolve(outputPath), sidecar = output + '.sha256';
  if (existsSync(output) || existsSync(sidecar)) throw new Error('OUTPUT_ALREADY_EXISTS');
  mkdirSync(dirname(output), { recursive: true });
  const bytes = JSON.stringify(packageSchema.parse(pkg), null, 2) + '\n';
  writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 });
  writeFileSync(sidecar, `${sha256(bytes)}  ${basename(output)}\n`, { flag: 'wx', mode: 0o600 });
}

export function verifyReconciliationPackage(packagePath: string, censusPath: string, manifestPath: string, now = Date.now()): { valid: boolean; errors: string[]; package: ReconciliationPackage | null } {
  try {
    const bytes = readBounded(packagePath, 8_000_000), pkg = packageSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (readBounded(packagePath + '.sha256').toString('utf8') !== `${sha256(bytes)}  ${basename(packagePath)}\n`) throw new Error('PACKAGE_FILE_HASH_MISMATCH');
    if (!Number.isFinite(now) || Date.parse(pkg.prepared_at) > now || pkg.package_sha256 !== reconciliationHash(pkg)) throw new Error('PACKAGE_HASH_OR_CLOCK_MISMATCH');
    const rebuilt = prepareReconciliation(censusPath, manifestPath, now);
    // Compare every disposition, UUID, metadata fingerprint, alias, span, source and receipt.
    if (stableJson({ ...rebuilt, prepared_at: pkg.prepared_at }) !== stableJson(pkg)) throw new Error('SOURCE_DERIVED_PACKAGE_MISMATCH');
    return { valid: true, errors: [], package: pkg };
  } catch (error) { return { valid: false, errors: [error instanceof Error ? error.message : String(error)], package: null }; }
}


const archiveSchema = z.object({ version: z.literal('institution-source-archive-v1'),
  census: z.string().max(4_000_000), manifest: z.string().max(2_000_000),
  files: z.record(fileName, z.string().max(1_000_000)), package: packageSchema }).strict();
export type InstitutionSourceArchive = z.infer<typeof archiveSchema>;

/** Rebuild freshly collected receipts with the registered extraction implementation and retained bytes. */
export function prepareInstitutionSourceArchive(census:CanonicalEntity[],manifest:unknown,files:Record<string,string>,registeredImplementation:string,now=Date.now()):InstitutionSourceArchive{
  if(!Number.isFinite(now)||Object.values(files).reduce((total,text)=>total+Buffer.byteLength(text),0)>8000000)throw new Error('INVALID_INSTITUTION_ARCHIVE');
  const rawCensus=stableJson(z.array(censusRow).max(10000).parse(census)),rawManifest=stableJson(captureManifestSchema.parse(manifest));
  const retained=z.record(fileName,z.string().max(1000000)).parse(files);
  const read=(path:string)=>{if(!Object.hasOwn(retained,path)){throw new Error('ARCHIVE_FILE_MISSING');}return Buffer.from(retained[path]);};
  const pkg=prepareData(Buffer.from(rawCensus),Buffer.from(rawManifest),'',read,digest.parse(registeredImplementation),now);
  return verifyInstitutionSourceArchive({version:'institution-source-archive-v1',census:rawCensus,manifest:rawManifest,files:retained,package:pkg},now);
}

/** Package together the original bytes, not just extracted assertions. Offline only. */
export function archiveInstitutionSources(packagePath: string, censusPath: string, manifestPath: string, now = Date.now()): InstitutionSourceArchive {
  const result = verifyReconciliationPackage(packagePath, censusPath, manifestPath, now);
  if (!result.valid || !result.package) throw new Error('INSTITUTION_PACKAGE_INVALID:' + result.errors.join(','));
  const census = readBounded(censusPath, 4_000_000).toString('utf8');
  const manifest = readBounded(manifestPath, 2_000_000).toString('utf8');
  const files: Record<string, string> = {};
  for (const source of captureManifestSchema.parse(JSON.parse(manifest)).sources) {
    for (const file of [source.receipt_file, source.html_file]) if (file) files[file] = readBounded(join(dirname(manifestPath), file)).toString('utf8');
  }
  return archiveSchema.parse({ version: 'institution-source-archive-v1', census, manifest, files, package: result.package });
}

/** Storage reader: reconstruct every claim from retained raw captures without filesystem or network access. */
export function verifyInstitutionSourceArchive(input: unknown, now = Date.now()): InstitutionSourceArchive {
  if (!Number.isFinite(now)) throw new Error('INVALID_CLOCK');
  const archive = archiveSchema.parse(input);
  const manifest = captureManifestSchema.parse(JSON.parse(archive.manifest));
  const expected = new Set(manifest.sources.flatMap(source => [source.receipt_file, ...(source.html_file ? [source.html_file] : [])]));
  if (Object.keys(archive.files).length !== expected.size || Object.keys(archive.files).some(file => !expected.has(file))) throw new Error('ARCHIVE_FILES_MISMATCH');
  const read = (file: string): Buffer => {
    if (!Object.hasOwn(archive.files, file)) throw new Error('ARCHIVE_FILE_MISSING');
    return Buffer.from(archive.files[file], 'utf8');
  };
  const rebuilt = prepareData(Buffer.from(archive.census), Buffer.from(archive.manifest), '', read, archive.package.implementation_sha256, now);
  if (Date.parse(archive.package.prepared_at) > now || stableJson({ ...rebuilt, prepared_at: archive.package.prepared_at }) !== stableJson(archive.package)) {
    throw new Error('SOURCE_DERIVED_ARCHIVE_MISMATCH');
  }
  return archive;
}
