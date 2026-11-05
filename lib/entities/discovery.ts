import { createHash } from 'node:crypto';
import { z } from 'zod';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';

export const DISCOVERY_VERSION = 'entity-discovery-v1';
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const textSchema = z.string().trim().min(1).max(256);
const timestampSchema = z.string().datetime({ offset: true });
const entityTypeSchema = z.enum(['person', 'political_party', 'organization', 'institution', 'company', 'context']);
const spanSchema = z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive(), text: textSchema }).strict();

export const registryRecordSchema = z.object({
  recordId: textSchema,
  authorityId: textSchema,
  name: textSchema,
  type: entityTypeSchema,
  recordText: z.string().min(1).max(20_000),
  nameEvidence: spanSchema,
  authorityIdEvidence: spanSchema,
  role: z.object({
    title: textSchema,
    body: textSchema,
    jurisdiction: textSchema,
    validFrom: timestampSchema,
    validTo: timestampSchema.nullable(),
    titleEvidence: spanSchema,
    bodyEvidence: spanSchema,
    jurisdictionEvidence: spanSchema,
    validFromEvidence: spanSchema,
    validToEvidence: spanSchema.nullable(),
  }).strict().nullable(),
}).strict();

const snapshotSchema = z.object({
  registerId: textSchema,
  sourceUrl: z.string().url(),
  sourceSha256: digestSchema,
  retrievedAt: timestampSchema,
  asOf: timestampSchema,
  parserVersion: textSchema,
  records: z.array(registryRecordSchema).min(1).max(50_000),
}).strict();

export type RegistryRecord = z.infer<typeof registryRecordSchema>;
export type RegistrySnapshot = z.infer<typeof snapshotSchema>;

/** Server-owned connector policy and receipt; never supplied by a client or extractor. */
export interface RegisterPolicy {
  registerId: string;
  origin: string;
  pathPrefix: string;
  parserVersion: string;
  maxAgeDays: number;
  allowedTypes: RegistryRecord['type'][];
  enabled: boolean;
}

export interface CollectionReceipt {
  registerId: string;
  sourceUrl: string;
  sourceSha256: string;
  snapshotSha256: string;
  retrievedAt: string;
  asOf: string;
  revoked: boolean;
}

export interface ExistingIdentity {
  id: string;
  name: string;
  type: string;
  authorityKeys: readonly string[];
}

export interface VerifiedProfile {
  identityKey: string;
  existingEntityId: string | null;
  name: string;
  type: RegistryRecord['type'];
  role: Pick<NonNullable<RegistryRecord['role']>, 'title' | 'body' | 'jurisdiction' | 'validFrom' | 'validTo'> | null;
  evidence: { sourceUrl: string; sourceSha256: string; snapshotSha256: string; recordId: string; asOf: string; recordText: string };
  expiresAt: string;
  personIdentity?: { anchors: string[]; sources: Array<{ sourceUrl: string; sourceSha256: string; text: string;
    publisher: string; collectedAt: string; publishedAt: string | null }> };
}

export interface IdentityDecision {
  recordId: string;
  state: 'verified' | 'deferred';
  reason: string;
  // A verified identity alone is not permission to publish any mention or allegation.
  profile: VerifiedProfile | null;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Stable JSON for source/version bindings; array order remains significant. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    const entries = Object.keys(object).sort().map(key => JSON.stringify(key) + ':' + stableJson(object[key]));
    return '{' + entries.join(',') + '}';
  }
  const result = JSON.stringify(value);
  if (result === undefined) throw new Error('NON_JSON_VALUE');
  return result;
}

export function authorityKey(registerId: string, authorityId: string): string {
  return sha256(stableJson([registerId, authorityId]));
}

function exactSpan(text: string, span: z.infer<typeof spanSchema>): boolean {
  const characters = Array.from(text);
  return Number.isInteger(span.start) && Number.isInteger(span.end) && span.start >= 0 &&
    span.end > span.start && span.end <= characters.length && characters.slice(span.start, span.end).join('') === span.text;
}

function snapshotProblem(snapshot: RegistrySnapshot, policy: RegisterPolicy, receipt: CollectionReceipt, now: number): string | null {
  if (!Number.isFinite(now)) return 'invalid_clock';
  if (!policy.enabled || receipt.revoked) return 'source_not_enabled';
  if (snapshot.registerId !== policy.registerId || snapshot.registerId !== receipt.registerId) return 'register_mismatch';
  if (snapshot.parserVersion !== policy.parserVersion) return 'parser_not_approved';
  const url = new URL(snapshot.sourceUrl);
  const prefix = policy.pathPrefix.replace(/\/$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.origin !== policy.origin || !(url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) return 'source_url_not_approved';
  if (snapshot.sourceSha256 !== receipt.sourceSha256 || snapshot.sourceUrl !== receipt.sourceUrl ||
      snapshot.asOf !== receipt.asOf || snapshot.retrievedAt !== receipt.retrievedAt ||
      sha256(stableJson(snapshot)) !== receipt.snapshotSha256) return 'collection_receipt_mismatch';
  const asOf = Date.parse(snapshot.asOf);
  const retrieved = Date.parse(snapshot.retrievedAt);
  if (!Number.isFinite(policy.maxAgeDays) || policy.maxAgeDays <= 0 || asOf > retrieved || retrieved > now ||
      now - asOf >= policy.maxAgeDays * 86_400_000) return 'source_stale_or_future_dated';
  return null;
}

function recordProblem(record: RegistryRecord, policy: RegisterPolicy, asOf: number): string | null {
  if (!policy.allowedTypes.includes(record.type)) return 'entity_type_not_approved';
  if (record.type === 'person' && normalizeEntityName(record.name).split(' ').length < 2) return 'incomplete_person_name';
  const fields = [
    [record.name, record.nameEvidence], [record.authorityId, record.authorityIdEvidence],
  ] as const;
  if (fields.some(([value, span]) => value !== span.text || !exactSpan(record.recordText, span))) return 'record_evidence_mismatch';
  if (!record.role) return null;
  const roleFields = [
    [record.role.title, record.role.titleEvidence], [record.role.body, record.role.bodyEvidence],
    [record.role.jurisdiction, record.role.jurisdictionEvidence], [record.role.validFrom, record.role.validFromEvidence],
  ] as const;
  if (roleFields.some(([value, span]) => value !== span.text || !exactSpan(record.recordText, span))) return 'record_evidence_mismatch';
  if (record.role.validTo === null && record.role.validToEvidence !== null) return 'record_evidence_mismatch';
  if (record.role.validTo !== null && (!record.role.validToEvidence || record.role.validTo !== record.role.validToEvidence.text ||
      !exactSpan(record.recordText, record.role.validToEvidence))) return 'record_evidence_mismatch';
  const from = Date.parse(record.role.validFrom);
  const to = record.role.validTo === null ? Infinity : Date.parse(record.role.validTo);
  if (from > asOf || to <= from) return 'invalid_role_period';
  return null;
}

function deferred(recordId: string, reason: string): IdentityDecision {
  return { recordId, state: 'deferred', reason, profile: null };
}

function identityIndex(existing: readonly ExistingIdentity[]) {
  const keys = new Map<string, ExistingIdentity[]>();
  const names = new Map<string, ExistingIdentity[]>();
  for (const entity of existing) {
    const name = normalizeEntityName(entity.name);
    const nameRows = names.get(name) ?? [];
    nameRows.push(entity);
    names.set(name, nameRows);
    for (const key of new Set(entity.authorityKeys)) {
      const keyRows = keys.get(key) ?? [];
      keyRows.push(entity);
      keys.set(key, keyRows);
    }
  }
  return { keys, names };
}

/** Evaluate immutable, connector-bound records. No network, writes, merges or inferred aliases. */
export function verifyRegister(
  input: unknown, policy: RegisterPolicy, receipt: CollectionReceipt,
  existing: readonly ExistingIdentity[], now: number,
): IdentityDecision[] {
  const snapshot = snapshotSchema.parse(input);
  const problem = snapshotProblem(snapshot, policy, receipt, now);
  if (problem) return snapshot.records.map(record => deferred(record.recordId, problem));
  const index = identityIndex(existing);
  const keyCounts = new Map<string, number>();
  const idCounts = new Map<string, number>();
  for (const record of snapshot.records) {
    keyCounts.set(record.authorityId, (keyCounts.get(record.authorityId) ?? 0) + 1);
    idCounts.set(record.recordId, (idCounts.get(record.recordId) ?? 0) + 1);
  }
  return snapshot.records.map(record => {
    const invalid = recordProblem(record, policy, Date.parse(snapshot.asOf));
    if (invalid) return deferred(record.recordId, invalid);
    if (keyCounts.get(record.authorityId) !== 1 || idCounts.get(record.recordId) !== 1) return deferred(record.recordId, 'duplicate_register_identity');
    const key = authorityKey(snapshot.registerId, record.authorityId);
    const matches = index.keys.get(key) ?? [];
    if (matches.length > 1) return deferred(record.recordId, 'conflicting_authority_identity');
    const sameName = index.names.get(normalizeEntityName(record.name)) ?? [];
    if (sameName.some(entity => entity.id !== matches[0]?.id)) return deferred(record.recordId, 'existing_name_requires_resolution');
    if (matches[0] && (normalizeEntityName(matches[0].name) !== normalizeEntityName(record.name) || matches[0].type !== record.type)) {
      return deferred(record.recordId, 'identity_change_requires_resolution');
    }
    return { recordId: record.recordId, state: 'verified', reason: 'bound_official_register', profile: {
      identityKey: key, existingEntityId: matches[0]?.id ?? null, name: record.name, type: record.type,
      role: record.role ? { title: record.role.title, body: record.role.body, jurisdiction: record.role.jurisdiction,
        validFrom: record.role.validFrom, validTo: record.role.validTo } : null,
      evidence: { sourceUrl: snapshot.sourceUrl, sourceSha256: snapshot.sourceSha256,
        snapshotSha256: receipt.snapshotSha256, recordId: record.recordId, asOf: snapshot.asOf, recordText: record.recordText },
      expiresAt: new Date(Date.parse(snapshot.asOf) + policy.maxAgeDays * 86_400_000).toISOString(),
    } };
  });
}

export interface PassageMention {
  text: string;
  contentSha256: string;
  name: z.infer<typeof spanSchema>;
  context: { start: number; end: number };
  publishedAt: string;
}

export interface AllocationDecision {
  state: 'allocated' | 'deferred';
  reason: string;
  identityKey: string | null;
}

function hasPhrase(text: string, phrase: string): boolean {
  return ` ${normalizeEntityName(text)} `.includes(` ${normalizeEntityName(phrase)} `);
}

function profileMatches(profile: VerifiedProfile, mention: PassageMention, context: string, now: number): boolean {
  if (profile.type === 'person' && profile.personIdentity) {
    if (Date.parse(profile.expiresAt) <= now || normalizeEntityName(profile.name) !== normalizeEntityName(mention.name.text)) return false;
    const chars = Array.from(mention.text), before = chars[mention.name.start - 1], after = chars[mention.name.end];
    if (before && /[\p{L}\p{M}\p{N}_]/u.test(before) || after && /[\p{L}\p{M}\p{N}_]/u.test(after)) return false;
    // A complete name plus independently sourced local context; no inferred office interval.
    if (/^\s+\p{Lu}[\p{L}\p{M}'’\-]+/u.test(chars.slice(mention.name.end).join(''))) return false;
    return profile.personIdentity.anchors.some(anchor => hasPhrase(context, anchor));
  }
  if (!profile.role) return false;
  const published = Date.parse(mention.publishedAt);
  const until = profile.role.validTo === null ? Infinity : Date.parse(profile.role.validTo);
  if (Date.parse(profile.expiresAt) <= now || published < Date.parse(profile.role.validFrom) || published >= until) return false;
  if (normalizeEntityName(profile.name) !== normalizeEntityName(mention.name.text)) return false;
  // A short acronym must preserve its registered case, not match ordinary words.
  if (profile.name.length <= 4 && profile.name !== mention.name.text) return false;
  return hasPhrase(context, profile.role.body) && hasPhrase(context, profile.role.jurisdiction);
}

/** Identity verification and passage allocation are separate decisions. */
export function allocateMention(profiles: readonly VerifiedProfile[], mention: PassageMention, now: number): AllocationDecision {
  const reject = (reason: string): AllocationDecision => ({ state: 'deferred', reason, identityKey: null });
  if (!Number.isFinite(now) || !Number.isFinite(Date.parse(mention.publishedAt)) || Date.parse(mention.publishedAt) > now) return reject('invalid_passage_date');
  if (sha256(mention.text) !== mention.contentSha256 || !exactSpan(mention.text, mention.name)) return reject('passage_evidence_mismatch');
  const chars = Array.from(mention.text);
  if (!Number.isInteger(mention.context.start) || !Number.isInteger(mention.context.end) ||
      mention.context.start < 0 || mention.context.end > chars.length ||
      mention.context.start > mention.name.start || mention.context.end < mention.name.end ||
      mention.context.end - mention.context.start > 2000) return reject('invalid_local_context');
  const context = chars.slice(mention.context.start, mention.context.end).join('');
  const prefix = chars.slice(Math.max(mention.context.start, mention.name.start - 160), mention.name.start).join('');
  const suffix = chars.slice(mention.name.end, Math.min(mention.context.end, mention.name.end + 80)).join('');
  if (/(?:Geography|Municipality|Municipal name)\s*[:=][^|;\n]*$/i.test(prefix) ||
      /^\s+(?:(?:Local|District|Metropolitan)\s+)?(?:Municipality|School|University|Foundation)\b/.test(suffix)) return reject('place_or_organization_reference');
  const matches = profiles.filter(profile => profileMatches(profile, mention, context, now));
  if (matches.length !== 1) return reject(matches.length ? 'ambiguous_identity' : 'insufficient_identity_context');
  return { state: 'allocated', reason: matches[0].personIdentity ? 'source_verified_person_context' : 'name_and_dated_local_context', identityKey: matches[0].identityKey };
}

/** Shared agent/client projection reevaluates the source; caller-provided flags are insufficient. */
export function verifiedProfileProjection(
  input: unknown, policy: RegisterPolicy, receipt: CollectionReceipt,
  existing: readonly ExistingIdentity[], recordId: string, now: number,
): VerifiedProfile | null {
  const decisions = verifyRegister(input, policy, receipt, existing, now);
  const matches = decisions.filter(decision => decision.recordId === recordId && decision.state === 'verified');
  return matches.length === 1 ? matches[0].profile : null;
}
