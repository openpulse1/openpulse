import { createHash } from 'node:crypto';
import { z } from 'zod';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { allocateMention, authorityKey, sha256, stableJson, verifyRegister,
  type ExistingIdentity, type IdentityDecision, type VerifiedProfile } from './discovery';
import { authorityBindingSchema, buildAuthorityBindings, buildEvidenceConnection,
  evidenceConnectionSchema, parseStoredObservation, type AuthorityBinding, type EvidenceConnection } from './connections';
import { PARLIAMENT_MEMBERS_URL, PARLIAMENT_POLICY, parseParliamentMembers,
  type RegisterCollection } from './connectors/parliament';
import { CORPUS_SOURCES, corpusSourceFor } from './corpus-discovery';
import { observationMatchesCurrentSource, observationRecordId } from './current-observation';
import type { DiscoveryObservation } from './observations';
import type { IdentitySource } from './evidence';
import type { ObservationSource } from './surface-observations';

export const PUBLICATION_VERSION = 'entity-publication-v2';
export const PUBLICATION_FILES = ['catalog.jsonl', 'bindings.jsonl', 'connections.jsonl', 'deferrals.jsonl'] as const;
export type PublicationFile = typeof PUBLICATION_FILES[number];
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.iso.datetime({ offset: true });
const entityType = z.enum(['person', 'political_party', 'organization', 'institution', 'company']);
const name = z.string().min(1).max(256);
const count = z.number().int().nonnegative();
const uuid = z.uuid();

/** Same bytes as stableJson, streamed in small buffers instead of building the whole input string. */
export function publicationValueHash(value: unknown): string {
  const hash = createHash('sha256');
  let chunks: string[] = [];
  let length = 0;
  const flush = () => { hash.update(chunks.join(''), 'utf8'); chunks = []; length = 0; };
  const append = (text: string) => {
    chunks.push(text); length += text.length;
    if (length >= 16_384) flush();
  };
  const visit = (item: unknown) => {
    if (Array.isArray(item)) {
      append('[');
      item.forEach((child, index) => { if (index) { append(','); } visit(child); });
      append(']');
    } else if (item !== null && typeof item === 'object') {
      append('{');
      Object.keys(item).sort().forEach((key, index) => {
        if (index) append(',');
        append(JSON.stringify(key)); append(':'); visit((item as Record<string, unknown>)[key]);
      });
      append('}');
    } else {
      const serialized = JSON.stringify(item);
      if (serialized === undefined) throw new Error('NON_JSON_VALUE');
      append(serialized);
    }
  };
  visit(value); flush();
  return hash.digest('hex');
}

/** Frozen collection receipts are mandatory; file time cannot establish collection time. */
export const captureMetadataSchema = z.object({
  sourceUrl: z.literal(PARLIAMENT_MEMBERS_URL), retrievedAt: timestamp,
  sourceSha256: digest, snapshotSha256: digest, revoked: z.boolean(),
}).strict();
export const canonicalEntitySchema = z.object({
  id: z.uuid(), name, type: z.enum([...entityType.options, 'industry', 'context']),
  metadata: z.object({ authorityKeys: z.array(digest).max(50).optional() }).catchall(z.unknown()).nullable().optional(),
}).strict();
const inputFileSchema = z.object({ label: name, sha256: digest, bytes: count }).strict();
export const publicationInputSchema = z.object({
  registerCaptures: z.array(captureMetadataSchema.extend({ raw: z.string().min(1).max(2_000_000) })).min(1).max(10),
  canonicalEntities: z.array(canonicalEntitySchema).max(10_000),
  observations: z.array(z.unknown()).max(50_000).default([]),
  sourceRecords: z.array(z.object({ table: z.enum(CORPUS_SOURCES), row: z.record(z.string(), z.unknown()) }).strict()).max(50_000).default([]),
  policy: z.object({ registerId: z.literal(PARLIAMENT_POLICY.registerId), maxAgeDays: z.number().int().min(1).max(7),
    enabled: z.boolean() }).strict().default({ registerId: PARLIAMENT_POLICY.registerId, maxAgeDays: 7, enabled: true }),
  implementationSha256: digest,
  inputFiles: z.array(inputFileSchema).max(23).default([]),
}).strict();
export type PublicationInput = z.infer<typeof publicationInputSchema>;
export type CanonicalEntity = z.infer<typeof canonicalEntitySchema>;

const profileSchema = z.object({
  identityKey: digest, existingEntityId: z.uuid().nullable(), name, type: entityType, role: z.null(),
  evidence: z.object({ sourceUrl: z.literal(PARLIAMENT_MEMBERS_URL), sourceSha256: digest, snapshotSha256: digest,
    recordId: name, asOf: timestamp, recordText: z.string().min(1).max(20_000) }).strict(), expiresAt: timestamp,
}).strict();
const catalogSchema = z.object({
  identityKey: digest, registerId: z.literal(PARLIAMENT_POLICY.registerId), authorityId: name,
  name, type: entityType, recordId: name, versionId: digest, state: z.enum(['verified', 'deferred']), reason: name,
  proposedCanonicalId: z.uuid().nullable(), existingEntityId: z.uuid().nullable(),
  canonicalProposal: canonicalEntitySchema.nullable(), profile: profileSchema.nullable(),
}).strict();
export type PublicationCatalogEntry = z.infer<typeof catalogSchema>;
const registerDeferralSchema = z.object({
  kind: z.literal('register'), identityKey: digest, registerId: name, authorityId: name,
  name, recordId: name, versionId: digest, reason: name, detail: z.string().max(1000),
}).strict();
const observationDeferralSchema = z.object({
  kind: z.literal('observation'), inputIndex: count, observationId: digest.nullable(), name: name.nullable(),
  sourceRecordId: name.nullable(), reason: name, detail: z.string().max(1000),
}).strict();
export const publicationDeferralSchema = z.discriminatedUnion('kind', [registerDeferralSchema, observationDeferralSchema]);
export type PublicationDeferralEntry = z.infer<typeof publicationDeferralSchema>;
export const publicationArtifactSchema = z.object({ sha256: digest, bytes: count, rows: count }).strict();
const artifactSetSchema = z.object({
  'catalog.jsonl': publicationArtifactSchema, 'bindings.jsonl': publicationArtifactSchema,
  'connections.jsonl': publicationArtifactSchema, 'deferrals.jsonl': publicationArtifactSchema,
}).strict();
export type PublicationArtifacts = z.infer<typeof artifactSetSchema>;
export const publicationManifestSchema = z.object({
  version: z.literal(PUBLICATION_VERSION), status: z.literal('complete'), inputSha256: digest, implementationSha256: digest,
  inputs: z.object({
    registerCaptures: z.array(captureMetadataSchema).min(1).max(10),
    canonicalEntitiesSha256: digest, observationsSha256: digest, sourceRecordsSha256: digest,
    canonicalEntityCount: count, observationCount: count, sourceRecordCount: count, files: z.array(inputFileSchema).max(23),
  }).strict(),
  outputs: z.object({
    files: artifactSetSchema, catalogCount: count, verifiedCount: count, deferredCount: count,
    bindingCount: count, connectionCount: count, deferralCount: count, observationDeferralCount: count,
  }).strict(),
  expiry: timestamp,
  expectedCanonicalState: z.object({ exportSha256: digest, proposedEntities: count, existingBindings: count,
    plannedBindings: count, requiresRevalidation: z.literal(true) }).strict(),
  clientPublicationEligible: z.literal(false), productionWrites: z.literal(0), providerCalls: z.literal(0),
}).strict();
export type PublicationManifest = z.infer<typeof publicationManifestSchema>;
export interface PublicationResult {
  manifest: PublicationManifest;
  catalog: PublicationCatalogEntry[];
  bindings: AuthorityBinding[];
  connections: EvidenceConnection[];
  deferrals: PublicationDeferralEntry[];
}
export interface PublicationContext {
  input: PublicationInput;
  inputSha256: string;
  catalog: PublicationCatalogEntry[];
  bindings: AuthorityBinding[];
  deferrals: PublicationDeferralEntry[];
  expiry: string;
  sourcesByName: Map<string, IdentitySource[]>;
  profilesByName: Map<string, VerifiedProfile[]>;
  currentSources: Map<string, ObservationSource | null>;
  firstObservationIndex: Map<string, number>;
  now: number;
}

/** Project UUIDv8: SHA-256 over namespace bytes and the UTF-8 authority name. */
export function proposeCanonicalId(identityKey: string): string {
  digest.parse(identityKey);
  const namespace = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');
  const hash = createHash('sha256').update(namespace).update(`openpulse:authority:${identityKey}`, 'utf8').digest();
  hash[6] = (hash[6] & 0x0f) | 0x80;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function canonicalContext(entities: CanonicalEntity[]): ExistingIdentity[] {
  if (new Set(entities.map(entity => entity.id)).size !== entities.length) throw new Error('DUPLICATE_CANONICAL_ID');
  return entities.map(entity => ({ id: entity.id, name: entity.name, type: entity.type,
    authorityKeys: entity.metadata?.authorityKeys ?? [] }));
}

function collectionsFor(input: PublicationInput) {
  const collections = input.registerCaptures.map(capture => {
    const collection = parseParliamentMembers(capture.raw, capture.retrievedAt);
    if (capture.sourceSha256 !== collection.receipt.sourceSha256
      || capture.snapshotSha256 !== collection.receipt.snapshotSha256) throw new Error('CAPTURE_RECEIPT_MISMATCH');
    return { ...collection, receipt: { ...collection.receipt, revoked: capture.revoked } };
  });
  const versions = collections.map(collection => collection.receipt.snapshotSha256);
  if (new Set(versions).size !== versions.length) throw new Error('DUPLICATE_CAPTURE');
  const latest = Math.max(...collections.map(collection => Date.parse(collection.snapshot.retrievedAt)));
  const heads = collections.filter(collection => Date.parse(collection.snapshot.retrievedAt) === latest);
  if (heads.length !== 1) throw new Error('REGISTER_HEAD_CONFLICT');
  return { collections, head: heads[0] };
}

function deferEntry(entry: PublicationCatalogEntry, reason: string): PublicationDeferralEntry {
  entry.state = 'deferred';
  entry.reason = reason;
  entry.proposedCanonicalId = null;
  entry.canonicalProposal = null;
  entry.profile = null;
  return { kind: 'register', identityKey: entry.identityKey, registerId: entry.registerId,
    authorityId: entry.authorityId, name: entry.name, recordId: entry.recordId, versionId: entry.versionId, reason, detail: reason };
}

function catalogFor(collection: RegisterCollection, decisions: IdentityDecision[]): PublicationCatalogEntry[] {
  const decisionByRecord = new Map(decisions.map(decision => [decision.recordId, decision]));
  return collection.snapshot.records.map(record => {
    const decision = decisionByRecord.get(record.recordId)!;
    const profile = decision.profile;
    return { identityKey: authorityKey(collection.snapshot.registerId, record.authorityId),
      registerId: PARLIAMENT_POLICY.registerId, authorityId: record.authorityId, name: record.name,
      type: entityType.parse(record.type), recordId: record.recordId, versionId: collection.receipt.snapshotSha256,
      state: decision.state, reason: decision.reason, profile: profileSchema.nullable().parse(profile),
      proposedCanonicalId: null, existingEntityId: profile?.existingEntityId ?? null, canonicalProposal: null };
  });
}

function planCanonicalEntries(catalog: PublicationCatalogEntry[], entities: CanonicalEntity[], deferrals: PublicationDeferralEntry[]) {
  const existingIds = new Set(entities.map(entity => entity.id));
  const proposedNames = new Map<string, number>();
  for (const entry of catalog.filter(entry => entry.state === 'verified' && !entry.existingEntityId)) {
    const normalized = normalizeEntityName(entry.name);
    proposedNames.set(normalized, (proposedNames.get(normalized) ?? 0) + 1);
  }
  for (const entry of catalog) {
    if (entry.state !== 'verified') { deferrals.push(deferEntry(entry, entry.reason)); continue; }
    if (entry.existingEntityId) { entry.proposedCanonicalId = entry.existingEntityId; continue; }
    const proposedId = proposeCanonicalId(entry.identityKey);
    if (existingIds.has(proposedId)) { deferrals.push(deferEntry(entry, 'proposed_canonical_id_conflict')); continue; }
    if (proposedNames.get(normalizeEntityName(entry.name)) !== 1) {
      deferrals.push(deferEntry(entry, 'register_name_requires_resolution')); continue;
    }
    entry.proposedCanonicalId = proposedId;
    entry.canonicalProposal = { id: proposedId, name: entry.name, type: entry.type, metadata: { authorityKeys: [entry.identityKey] } };
  }
}

function buildPlannedBindings(context: PublicationContext, head: RegisterCollection, existing: ExistingIdentity[]) {
  const planned = context.catalog.flatMap(entry => entry.canonicalProposal ? [entry.canonicalProposal] : []);
  // This anticipated state is an offline dependency. A publisher must create these rows
  // atomically after checking the frozen export, before using the binding builders.
  const anticipated = [...existing, ...canonicalContext(planned)];
  const policy = { ...PARLIAMENT_POLICY, ...context.input.policy };
  const requests: Array<{ recordId: string; entityId: string }> = [];
  for (const entry of context.catalog.filter(entry => entry.versionId === head.receipt.snapshotSha256)) {
    const source: IdentitySource = { snapshot: head.snapshot, policy, receipt: head.receipt, existing: anticipated, recordId: entry.recordId };
    const normalized = normalizeEntityName(entry.name);
    const sameName = context.sourcesByName.get(normalized) ?? [];
    sameName.push(source);
    context.sourcesByName.set(normalized, sameName);
    if (entry.state !== 'verified') continue;
    requests.push({ recordId: entry.recordId, entityId: entry.proposedCanonicalId! });
    const profiles = context.profilesByName.get(normalized) ?? [];
    profiles.push(entry.profile!);
    context.profilesByName.set(normalized, profiles);
  }
  const source = { snapshot: head.snapshot, policy, receipt: head.receipt, existing: anticipated };
  for (let offset = 0; offset < requests.length; offset += 500) {
    context.bindings.push(...buildAuthorityBindings(source, requests.slice(offset, offset + 500), context.now));
  }
}

function sourceIndex(input: PublicationInput) {
  const sources = new Map<string, ObservationSource | null>();
  for (const item of input.sourceRecords) {
    const id = uuid.parse(item.row.id);
    const key = `${item.table}:${id}`;
    if (sources.has(key)) throw new Error('DUPLICATE_SOURCE_RECORD');
    sources.set(key, corpusSourceFor(item.table, item.row));
  }
  return sources;
}

function observationIndex(input: PublicationInput) {
  const first = new Map<string, number>();
  const hashes = new Map<string, string>();
  input.observations.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || !('id' in raw) || typeof raw.id !== 'string') return;
    const hash = publicationValueHash(raw);
    if (hashes.has(raw.id) && hashes.get(raw.id) !== hash) throw new Error('OBSERVATION_REPLAY_CONFLICT');
    if (!hashes.has(raw.id)) { hashes.set(raw.id, hash); first.set(raw.id, index); }
  });
  return first;
}

/** Reparse raw captures and freeze the complete canonical and source census once. */
export function createPublicationContext(input: unknown, now = Date.now()): PublicationContext {
  if (!Number.isFinite(now)) throw new Error('INVALID_CLOCK');
  const parsed = publicationInputSchema.parse(input);
  const existing = canonicalContext(parsed.canonicalEntities);
  const { collections, head } = collectionsFor(parsed);
  const policy = { ...PARLIAMENT_POLICY, ...parsed.policy };
  const catalog = collections.flatMap(collection => {
    const decisions = collection === head
      ? verifyRegister(collection.snapshot, policy, collection.receipt, existing, now)
      : collection.snapshot.records.map(record => ({ recordId: record.recordId, state: 'deferred' as const,
        reason: 'superseded_capture', profile: null }));
    return catalogFor(collection, decisions);
  });
  const deferrals: PublicationDeferralEntry[] = [];
  planCanonicalEntries(catalog, parsed.canonicalEntities, deferrals);
  const context: PublicationContext = { input: parsed, inputSha256: publicationValueHash(parsed), catalog, bindings: [], deferrals,
    expiry: new Date(Date.parse(head.snapshot.asOf) + policy.maxAgeDays * 86_400_000).toISOString(),
    sourcesByName: new Map(), profilesByName: new Map(), currentSources: sourceIndex(parsed),
    firstObservationIndex: observationIndex(parsed), now };
  buildPlannedBindings(context, head, existing);
  return context;
}

function observationDeferral(raw: unknown, inputIndex: number, reason: string): PublicationDeferralEntry {
  const data = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return { kind: 'observation', inputIndex, observationId: digest.safeParse(data.id).success ? data.id as string : null,
    name: name.safeParse(data.name).success ? data.name as string : null,
    sourceRecordId: name.safeParse(data.sourceRecordId).success ? data.sourceRecordId as string : null, reason, detail: reason };
}

function allocateObservation(context: PublicationContext, observation: DiscoveryObservation): EvidenceConnection | string {
  const id = observationRecordId(observation)!;
  const current = context.currentSources.get(`${observation.sourceIdentity}:${id}`);
  if (current === undefined) return 'source_record_not_exported';
  if (!observationMatchesCurrentSource(observation, current)) return 'source_record_changed_or_unsupported';
  const normalized = normalizeEntityName(observation.name);
  const sources = context.sourcesByName.get(normalized) ?? [];
  const profiles = context.profilesByName.get(normalized) ?? [];
  if (!sources.length) return 'identity_not_in_register';
  if (sources.length > 50 || profiles.length !== sources.length) return 'incomplete_identity_census';
  if (profiles.every(profile => !profile.role)) return 'undated_identity';
  if (!observation.publishedAt) return 'missing_publication_date';
  const decision = allocateMention(profiles, { text: observation.text, contentSha256: observation.contentSha256,
    name: { text: observation.name, start: observation.start, end: observation.end },
    context: { start: 0, end: Array.from(observation.text).length }, publishedAt: observation.publishedAt }, context.now);
  if (decision.state !== 'allocated') return decision.reason;
  try { return buildEvidenceConnection(observation, decision.identityKey!, sources, context.now); }
  catch { return 'allocation_proof_required'; }
}

/** Each input occurrence is accounted for. Invalid or unsupported observations are retained as deferrals. */
export function processPublicationObservations(context: PublicationContext, offset: number, limit: number) {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 0
    || offset + limit > context.input.observations.length) throw new Error('INVALID_OBSERVATION_RANGE');
  const connections: EvidenceConnection[] = [];
  const deferrals: PublicationDeferralEntry[] = [];
  for (let index = offset; index < offset + limit; index++) {
    const raw = context.input.observations[index];
    let observation: DiscoveryObservation;
    try { observation = parseStoredObservation(raw); }
    catch { deferrals.push(observationDeferral(raw, index, 'invalid_observation')); continue; }
    if (context.firstObservationIndex.get(observation.id) !== index) {
      deferrals.push(observationDeferral(raw, index, 'duplicate_observation')); continue;
    }
    const decision = allocateObservation(context, observation);
    if (typeof decision === 'string') deferrals.push(observationDeferral(raw, index, decision));
    else connections.push(decision);
  }
  return { connections, deferrals };
}

export function serializeJsonl(rows: readonly unknown[]): string {
  return rows.length ? rows.map(stableJson).join('\n') + '\n' : '';
}
export function publicationArtifact(content: string, rows: number) {
  return { sha256: sha256(content), bytes: Buffer.byteLength(content), rows };
}

function rowsArtifact(rows: readonly unknown[]) {
  const hash = createHash('sha256');
  let bytes = 0;
  for (const row of rows) {
    const line = stableJson(row) + '\n';
    hash.update(line, 'utf8'); bytes += Buffer.byteLength(line);
  }
  return { sha256: hash.digest('hex'), bytes, rows: rows.length };
}

export function createPublicationManifest(context: PublicationContext, files: PublicationArtifacts): PublicationManifest {
  const verified = context.catalog.filter(entry => entry.state === 'verified');
  const proposals = verified.filter(entry => entry.canonicalProposal).length;
  return publicationManifestSchema.parse({
    version: PUBLICATION_VERSION, status: 'complete', inputSha256: context.inputSha256,
    implementationSha256: context.input.implementationSha256,
    inputs: { registerCaptures: context.input.registerCaptures.map(capture => ({ sourceUrl: capture.sourceUrl,
      retrievedAt: capture.retrievedAt, sourceSha256: capture.sourceSha256, snapshotSha256: capture.snapshotSha256, revoked: capture.revoked })),
      canonicalEntitiesSha256: publicationValueHash(context.input.canonicalEntities),
      observationsSha256: publicationValueHash(context.input.observations), sourceRecordsSha256: publicationValueHash(context.input.sourceRecords),
      canonicalEntityCount: context.input.canonicalEntities.length, observationCount: context.input.observations.length,
      sourceRecordCount: context.input.sourceRecords.length, files: context.input.inputFiles },
    outputs: { files, catalogCount: files['catalog.jsonl'].rows, verifiedCount: verified.length,
      deferredCount: context.catalog.length - verified.length, bindingCount: files['bindings.jsonl'].rows,
      connectionCount: files['connections.jsonl'].rows, deferralCount: files['deferrals.jsonl'].rows,
      observationDeferralCount: files['deferrals.jsonl'].rows - context.deferrals.length },
    expiry: context.expiry,
    expectedCanonicalState: { exportSha256: publicationValueHash(context.input.canonicalEntities), proposedEntities: proposals,
      existingBindings: context.bindings.length - proposals, plannedBindings: proposals, requiresRevalidation: true },
    clientPublicationEligible: false, productionWrites: 0, providerCalls: 0,
  });
}

export function preparePublication(input: unknown, now = Date.now()): PublicationResult {
  const context = createPublicationContext(input, now);
  const observations = processPublicationObservations(context, 0, context.input.observations.length);
  const rows = { 'catalog.jsonl': context.catalog, 'bindings.jsonl': context.bindings,
    'connections.jsonl': observations.connections, 'deferrals.jsonl': [...context.deferrals, ...observations.deferrals] };
  const files = Object.fromEntries(PUBLICATION_FILES.map(file => [file, rowsArtifact(rows[file])])) as PublicationArtifacts;
  return { manifest: createPublicationManifest(context, files), catalog: context.catalog, bindings: context.bindings,
    connections: observations.connections, deferrals: rows['deferrals.jsonl'] };
}

/** The manifest binds exact output bytes, all frozen inputs, implementation and expiry. */
export function publicationHash(result: PublicationResult): string {
  const rows = { 'catalog.jsonl': result.catalog, 'bindings.jsonl': result.bindings,
    'connections.jsonl': result.connections, 'deferrals.jsonl': result.deferrals };
  const artifacts = Object.fromEntries(PUBLICATION_FILES.map(file => [file, rowsArtifact(rows[file])]));
  return sha256(stableJson({ manifest: result.manifest, artifacts }));
}

export function serializePublication(result: PublicationResult): Map<string, string> {
  return new Map([
    ['catalog.jsonl', serializeJsonl(result.catalog)], ['bindings.jsonl', serializeJsonl(result.bindings)],
    ['connections.jsonl', serializeJsonl(result.connections)], ['deferrals.jsonl', serializeJsonl(result.deferrals)],
    ['manifest.json', stableJson(result.manifest) + '\n'], ['publication.hash', publicationHash(result) + '\n'],
  ]);
}

function parseJsonl<T>(content: string, schema: z.ZodType<T>): T[] {
  if (content && !content.endsWith('\n')) throw new Error('TRUNCATED_PUBLICATION_FILE');
  return content === '' ? [] : content.slice(0, -1).split('\n').map(line => schema.parse(JSON.parse(line)));
}

function checkCatalog(entry: PublicationCatalogEntry) {
  if (entry.identityKey !== authorityKey(entry.registerId, entry.authorityId)) throw new Error('CATALOG_IDENTITY_MISMATCH');
  if (entry.state === 'deferred') {
    if (entry.profile || entry.proposedCanonicalId || entry.canonicalProposal) throw new Error('DEFERRED_CATALOG_PROPOSAL');
    return;
  }
  if (!entry.profile || entry.profile.identityKey !== entry.identityKey || entry.profile.name !== entry.name
    || entry.profile.existingEntityId !== entry.existingEntityId || entry.profile.evidence.recordId !== entry.recordId
    || entry.profile.evidence.snapshotSha256 !== entry.versionId) throw new Error('CATALOG_PROFILE_MISMATCH');
  if (entry.existingEntityId) {
    if (entry.canonicalProposal || entry.proposedCanonicalId !== entry.existingEntityId) throw new Error('CATALOG_CANONICAL_MISMATCH');
    return;
  }
  const proposal = entry.canonicalProposal;
  if (!proposal || proposal.id !== proposeCanonicalId(entry.identityKey) || proposal.id !== entry.proposedCanonicalId
    || proposal.name !== entry.name || proposal.type !== entry.type
    || stableJson(proposal.metadata) !== stableJson({ authorityKeys: [entry.identityKey] })) throw new Error('CATALOG_PROPOSAL_MISMATCH');
}

function checkPublicationRows(result: PublicationResult) {
  result.catalog.forEach(checkCatalog);
  const verified = result.catalog.filter(entry => entry.state === 'verified');
  const entries = new Map(verified.map(entry => [entry.identityKey, entry]));
  if (entries.size !== verified.length || result.bindings.length !== verified.length
    || new Set(result.bindings.map(binding => binding.identityKey)).size !== result.bindings.length) throw new Error('BINDING_CENSUS_MISMATCH');
  for (const binding of result.bindings) {
    const entry = entries.get(binding.identityKey);
    if (!entry || binding.entityId !== entry.proposedCanonicalId || binding.versionId !== entry.versionId
      || binding.evidence.recordText !== entry.profile!.evidence.recordText) throw new Error('BINDING_CATALOG_MISMATCH');
  }
  if (result.connections.some(connection => !entries.has(connection.identityKey))
    || new Set(result.connections.map(connection => connection.id)).size !== result.connections.length) throw new Error('CONNECTION_CENSUS_MISMATCH');
  const registerDeferrals = result.deferrals.filter(deferral => deferral.kind === 'register');
  const observations = result.deferrals.filter(deferral => deferral.kind === 'observation');
  const outputs = result.manifest.outputs;
  const proposals = verified.filter(entry => entry.canonicalProposal).length;
  if (verified.length !== outputs.verifiedCount || result.catalog.length - verified.length !== outputs.deferredCount
    || registerDeferrals.length !== outputs.deferredCount || observations.length !== outputs.observationDeferralCount
    || observations.length + result.connections.length !== result.manifest.inputs.observationCount
    || new Set(observations.map(deferral => deferral.inputIndex)).size !== observations.length
    || observations.some(deferral => deferral.inputIndex >= result.manifest.inputs.observationCount)
    || proposals !== result.manifest.expectedCanonicalState.proposedEntities
    || proposals !== result.manifest.expectedCanonicalState.plannedBindings
    || result.bindings.length - proposals !== result.manifest.expectedCanonicalState.existingBindings) throw new Error('PUBLICATION_COUNT_MISMATCH');
}

/** Integrity verification is preparation acceptance, never authorization to publish. */
export function verifyPublicationFiles(files: ReadonlyMap<string, string>, implementationSha256: string, now = Date.now()): PublicationResult {
  for (const file of [...PUBLICATION_FILES, 'manifest.json', 'publication.hash']) {
    if (!files.has(file)) throw new Error(`PUBLICATION_FILE_MISSING: ${file}`);
  }
  const manifest = publicationManifestSchema.parse(JSON.parse(files.get('manifest.json')!));
  if (manifest.implementationSha256 !== implementationSha256) throw new Error('PUBLICATION_IMPLEMENTATION_CHANGED');
  if (!Number.isFinite(now) || Date.parse(manifest.expiry) <= now) throw new Error('PUBLICATION_EXPIRED');
  for (const file of PUBLICATION_FILES) {
    const content = files.get(file)!;
    const rows = content === '' ? 0 : content.slice(0, -1).split('\n').length;
    if (stableJson(publicationArtifact(content, rows)) !== stableJson(manifest.outputs.files[file])) throw new Error(`PUBLICATION_CONTENT_MISMATCH: ${file}`);
  }
  const result: PublicationResult = { manifest, catalog: parseJsonl(files.get('catalog.jsonl')!, catalogSchema),
    bindings: parseJsonl(files.get('bindings.jsonl')!, authorityBindingSchema),
    connections: parseJsonl(files.get('connections.jsonl')!, evidenceConnectionSchema),
    deferrals: parseJsonl(files.get('deferrals.jsonl')!, publicationDeferralSchema) };
  const expectedCounts = { 'catalog.jsonl': manifest.outputs.catalogCount, 'bindings.jsonl': manifest.outputs.bindingCount,
    'connections.jsonl': manifest.outputs.connectionCount, 'deferrals.jsonl': manifest.outputs.deferralCount };
  if (PUBLICATION_FILES.some(file => expectedCounts[file] !== manifest.outputs.files[file].rows)) throw new Error('PUBLICATION_COUNT_MISMATCH');
  checkPublicationRows(result);
  if (publicationHash(result) + '\n' !== files.get('publication.hash')) throw new Error('PUBLICATION_HASH_MISMATCH');
  return result;
}
