import { projectIdentitySource } from './identity-source';
import type { AppointmentCitation } from './appointment-repository';
import type { TenurePeriodCitation } from './tenure-evidence';
import { z } from 'zod';
import { allocateMention, authorityKey, sha256, stableJson, verifyRegister,
  type RegistrySnapshot, type VerifiedProfile } from './discovery';
import { allocateInstitutionMention, type InstitutionIdentity } from './institution-adapter';
import { allocationSupportsBinding, type EntityEvidenceRepository, type IdentitySource } from './evidence';
import { createObservation, observationInputSchema, OBSERVATION_VERSION, type DiscoveryObservation } from './observations';
import { observationRecordId } from './current-observation';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const entityId = z.uuid();
const text = z.string().min(1).max(256);

export const authorityBindingSchema = z.object({
  id: digest, identityKey: digest, entityId,
  registerId: text, authorityId: text, versionId: digest,
  evidence: z.object({
    sourceUrl: z.url(), sourceSha256: digest, snapshotSha256: digest,
    recordId: text, asOf: z.iso.datetime({ offset: true }), recordText: z.string().min(1).max(20000),
    existingEntityId: entityId, name: text,
  }).strict(),
}).strict().refine(value => value.identityKey === authorityKey(value.registerId, value.authorityId)
  && value.id === sha256(stableJson([value.identityKey, value.entityId]))
  && value.evidence.existingEntityId === value.entityId && value.evidence.snapshotSha256 === value.versionId,
  'AUTHORITY_BINDING_EVIDENCE_MISMATCH');
export type AuthorityBinding = z.infer<typeof authorityBindingSchema>;

/** An existing authority key must establish the canonical link; a matching name cannot. */
export function buildAuthorityBinding(source: IdentitySource, requestedEntityId: string, now = Date.now()): AuthorityBinding {
  const profile = projectIdentitySource(source, now);
  if (!profile || profile.existingEntityId !== requestedEntityId) throw new Error('CANONICAL_AUTHORITY_PROOF_REQUIRED');
  const snapshot = source.snapshot as RegistrySnapshot;
  const record = snapshot.records.find(record => record.recordId === source.recordId)!;
  return authorityBindingFor(profile, snapshot.registerId, record.authorityId, requestedEntityId);
}

function authorityBindingFor(profile: VerifiedProfile, registerId: string, authorityId: string, requestedEntityId: string): AuthorityBinding {
  return authorityBindingSchema.parse({
    id: sha256(stableJson([profile.identityKey, requestedEntityId])), identityKey: profile.identityKey,
    entityId: requestedEntityId, registerId, authorityId,
    versionId: profile.evidence.snapshotSha256,
    evidence: { ...profile.evidence, existingEntityId: requestedEntityId, name: profile.name },
  });
}

/** Revalidate one complete register/canonical census for a bounded batch; no cached acceptance flags. */
export function buildAuthorityBindings(
  source: Omit<IdentitySource, 'recordId'>, requests: readonly { recordId: string; entityId: string }[], now = Date.now(),
): AuthorityBinding[] {
  if (requests.length > 500 || new Set(requests.map(request => request.recordId)).size !== requests.length) {
    throw new Error('INVALID_AUTHORITY_BINDING_BATCH');
  }
  const decisions = verifyRegister(source.snapshot, source.policy, source.receipt, source.existing, now);
  const profiles = new Map(decisions.filter(decision => decision.state === 'verified').map(decision => [decision.recordId, decision.profile!]));
  const snapshot = source.snapshot as RegistrySnapshot;
  const records = new Map(snapshot.records.map(record => [record.recordId, record]));
  return requests.map(request => {
    const profile = profiles.get(request.recordId);
    if (!profile || profile.existingEntityId !== request.entityId) throw new Error('CANONICAL_AUTHORITY_PROOF_REQUIRED');
    return authorityBindingFor(profile, snapshot.registerId, records.get(request.recordId)!.authorityId, request.entityId);
  });
}

export const evidenceConnectionSchema = z.object({
  id: digest, observationId: digest, identityKey: digest, allocationVersionId: digest,
  sourceIdentity: z.enum(['articles', 'knowledge_chunks', 'pmg_content']),
  sourceRecordId: text, sourceSha256: digest, contentSha256: digest,
  name: text, spanStart: z.number().int().nonnegative(), spanEnd: z.number().int().positive(),
  sourceUrl: z.url(), publishedAt: z.iso.datetime({ offset: true }),
  sourceClass: z.enum(['document', 'news', 'parliament']),
  pageStart: z.number().int().positive().nullable(), pageEnd: z.number().int().positive().nullable(),
  allocationReason: z.enum(['name_and_dated_local_context', 'source_verified_institution_context', 'source_verified_organization_context', 'source_verified_person_context']),
}).strict().refine(value => value.spanEnd > value.spanStart
  && ((value.pageStart === null && value.pageEnd === null)
    || (value.pageStart !== null && value.pageEnd !== null && value.pageEnd >= value.pageStart))
  && value.id === sha256(stableJson([value.observationId, value.identityKey])), 'CONNECTION_EVIDENCE_MISMATCH');
export type EvidenceConnection = z.infer<typeof evidenceConnectionSchema>;

/** Rebuild the observation rather than trusting its ID, state, spans or stored flags. */
export function parseStoredObservation(payload: unknown): DiscoveryObservation {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('INVALID_STORED_OBSERVATION');
  const stored = payload as Record<string, unknown>;
  const input = Object.fromEntries(Object.entries(stored).filter(([key]) => !['id', 'normalizedName', 'state', 'clientVisible', 'version'].includes(key)));
  const version=z.enum(['entity-discovery-v1',OBSERVATION_VERSION]).parse(stored.version);
  const observation = createObservation(observationInputSchema.parse(input),version);
  if (stableJson(observation) !== stableJson(stored) || !observationRecordId(observation)) throw new Error('INVALID_STORED_OBSERVATION');
  return observation;
}

/** Reevaluate all supplied source-bound candidates; a string or acceptance flag cannot allocate evidence. */
export function buildEvidenceConnection(
  payload: DiscoveryObservation, identityKey: string, sources: readonly IdentitySource[], now = Date.now(),
): EvidenceConnection {
  const observation = parseStoredObservation(payload);
  if (!sources.length || sources.length > 50 || !observation.sourceUrl || !observation.publishedAt) throw new Error('ALLOCATION_PROOF_REQUIRED');
  const profiles = sources.map(source => projectIdentitySource(source, now));
  if (profiles.some(profile => !profile)) throw new Error('ALLOCATION_PROOF_REQUIRED');
  const verified = [...new Map(profiles.map(profile => [profile!.identityKey, profile!])).values()];
  const decision = allocateMention(verified, { text: observation.text, contentSha256: observation.contentSha256,
    name: { text: observation.name, start: observation.start, end: observation.end },
    context: { start: 0, end: Array.from(observation.text).length }, publishedAt: observation.publishedAt }, now);
  const profile = verified.find(profile => profile.identityKey === identityKey);
  // The requested binding keeps its own proof even when another binding of the same person ranks first.
  if (!profile || !allocationSupportsBinding(decision, identityKey, verified)) throw new Error('ALLOCATION_PROOF_REQUIRED');
  return evidenceConnectionSchema.parse({ id: sha256(stableJson([observation.id, identityKey])), observationId: observation.id,
    identityKey, allocationVersionId: profile.evidence.snapshotSha256,
    sourceIdentity: observation.sourceIdentity, sourceRecordId: observation.sourceRecordId,
    sourceSha256: observation.sourceSha256, contentSha256: observation.contentSha256,
    name: observation.name, spanStart: observation.start, spanEnd: observation.end,
    sourceUrl: observation.sourceUrl, publishedAt: observation.publishedAt, sourceClass: observation.sourceClass,
    pageStart: observation.pageStart, pageEnd: observation.pageEnd, allocationReason: decision.reason });
}

/** Build an institution evidence connection using the source-verified institution allocator.
 *  Unlike person connections, institution allocation does not require dated roles
 *  or body/jurisdiction context matching. The institution identities must be
 *  re-extracted from retained source evidence (not caller-supplied). */
export function buildInstitutionEvidenceConnection(
  payload: DiscoveryObservation, identityKey: string,
  identities: readonly InstitutionIdentity[], allocationVersionId: string, now = Date.now(),
): EvidenceConnection {
  const observation = parseStoredObservation(payload);
  if (!observation.sourceUrl || !observation.publishedAt) throw new Error('ALLOCATION_PROOF_REQUIRED');
  const decision = allocateInstitutionMention(identities, {
    text: observation.text, contentSha256: observation.contentSha256,
    name: { text: observation.name, start: observation.start, end: observation.end },
    context: { start: 0, end: Array.from(observation.text).length },
    publishedAt: observation.publishedAt,
  }, now);
  if (decision.state !== 'allocated' || decision.identityKey !== identityKey) throw new Error('ALLOCATION_PROOF_REQUIRED');
  return evidenceConnectionSchema.parse({
    id: sha256(stableJson([observation.id, identityKey])), observationId: observation.id,
    identityKey, allocationVersionId,
    sourceIdentity: observation.sourceIdentity, sourceRecordId: observation.sourceRecordId,
    sourceSha256: observation.sourceSha256, contentSha256: observation.contentSha256,
    name: observation.name, spanStart: observation.start, spanEnd: observation.end,
    sourceUrl: observation.sourceUrl, publishedAt: observation.publishedAt, sourceClass: observation.sourceClass,
    pageStart: observation.pageStart, pageEnd: observation.pageEnd, allocationReason: decision.reason,
  });
}
export interface EntityEvidenceCitation {
  tenurePeriod?: TenurePeriodCitation;
  connectionId: string; identityKey: string; sourceId: string; name: string; sourceUrl: string;
  sourceClass: DiscoveryObservation['sourceClass']; publishedAt: string;
  pageStart: number | null; pageEnd: number | null; contextText: string;
  mentionSpan: { start: number; end: number; text: string }; allocationReason: string;
}
export interface EntityEvidencePage {
  appointments?: AppointmentCitation[]; citations: EntityEvidenceCitation[]; nextCursor: string | null }
export interface ConnectionRepository {
  bindAuthority(binding: AuthorityBinding): Promise<{ inserted: number; unchanged: number }>;
  storeEvidence(connections: EvidenceConnection[]): Promise<{ inserted: number; unchanged: number }>;
  lookupEntityEvidence(entityId: string, limit?: number, cursor?: string | null,
    options?: { signal?: AbortSignal }): Promise<EntityEvidencePage>;
}
export type ConnectionIdentityRepository = Pick<EntityEvidenceRepository, 'loadIdentitySource' | 'loadIdentitySourcesForName' | 'institutionAllocator'>;
