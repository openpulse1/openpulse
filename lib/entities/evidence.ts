import type { AppointmentCitation, AppointmentEvidence } from './appointment-repository';
import { allocateTenureMention, type TenureEvidence, type TenurePeriodCitation } from './tenure-evidence';
import { projectIdentitySource } from './identity-source';
import { allocateMention, type AllocationDecision, type CollectionReceipt, type ExistingIdentity,
  type PassageMention, type RegisterPolicy, type VerifiedProfile } from './discovery';
import type { ObservationInput } from './observations';

export interface IdentitySource {
  personCollection?: import('./connectors/parliament').RegisterCollection;
  organizationCollection?: import('./connectors/parliament').RegisterCollection;
  institutionCollection?: import('./connectors/parliament').RegisterCollection;
  snapshot: unknown;
  policy: RegisterPolicy;
  receipt: CollectionReceipt;
  existing: ExistingIdentity[];
  recordId: string;
}

export interface InstitutionAllocator {
  allocateInstitutionPassage(mention: PassageMention, now: number): { state: 'allocated' | 'deferred'; reason: string; identityKey: string | null };
}

export interface EntityEvidenceRepository {
  loadAppointmentEvidence?(profile: VerifiedProfile, now: number, signal?: AbortSignal): Promise<AppointmentEvidence>;
  loadAppointmentClaims?(profile: VerifiedProfile, now: number, signal?: AbortSignal): Promise<AppointmentCitation[]>;
  loadIdentitySource(identityKey: string, signal?: AbortSignal): Promise<IdentitySource | null>;
  loadIdentitySourcesForName(name: string, limit: number, signal?: AbortSignal): Promise<{ complete: boolean; sources: IdentitySource[] }>;
  loadPassageMentions(identityKey: string, limit: number, signal?: AbortSignal, tenures?: TenureEvidence[]): Promise<Array<{
    sourceId: string;
    sourceUrl: string;
    sourceClass: ObservationInput['sourceClass'];
    page: number | null;
    pageEnd?: number | null;
    mention: PassageMention;
    /** The binding the stored connection was proved under, when it is not the requested one. */
    identityKey?: string;
  }>>;
  /** Optional institution allocator for non-person profiles. */
  institutionAllocator?: InstitutionAllocator;
}

export interface EntityEvidenceBundle {
  profile: VerifiedProfile;
  appointments?: AppointmentCitation[];
  tenures?: TenureEvidence[];
  passages: Array<{ sourceId: string; sourceUrl: string; sourceClass: ObservationInput['sourceClass'];
    evidenceKind: 'mention' | 'bounded_tenure_mention'; tenurePeriod?: TenurePeriodCitation;
    page: number | null; pageEnd?: number | null; text: string; publishedAt: string }>;
}

const bindingKind = (profile: VerifiedProfile) => profile.personIdentity ? 'person_identity' : profile.role ? 'dated_role' : 'other';

/** A mention supports a binding when allocation chose it, or chose another binding of the same permanent
 *  entity from a different register kind and this binding also matched (a dated-role record and a
 *  general-person record bound to one canonical person). Two matching bindings of the same kind stay
 *  unattributable. The binding must itself be bound to an entity; the caller keeps its own proof. */
export function allocationSupportsBinding(decision: AllocationDecision, identityKey: string,
  profiles: readonly VerifiedProfile[]): boolean {
  if (decision.state !== 'allocated' || decision.identityKey === null) return false;
  if (decision.identityKey === identityKey) return true;
  if (!decision.boundIdentityKeys?.includes(identityKey)) return false;
  const bound = decision.boundIdentityKeys.map(key => profiles.find(profile => profile.identityKey === key));
  if (bound.some(profile => !profile)) return false;
  const own = bound.find(profile => profile!.identityKey === identityKey)!;
  const chosen = bound.find(profile => profile!.identityKey === decision.identityKey);
  if (!own.existingEntityId || own.existingEntityId !== chosen?.existingEntityId) return false;
  return bound.filter(profile => bindingKind(profile!) === bindingKind(own)).length === 1;
}

function validCitation(sourceUrl: string, page: number | null, pageEnd: number | null): boolean {
  if (page !== null && (!Number.isInteger(page) || page < 1)) return false;
  if ((page === null) !== (pageEnd === null) || (page !== null && (pageEnd! < page || !Number.isInteger(pageEnd)))) return false;
  try {
    const url = new URL(sourceUrl);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

function validateRequest(identityKey: string, limit: number) {
  if (!/^[a-f0-9]{64}$/.test(identityKey) || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error('INVALID_ENTITY_EVIDENCE_REQUEST');
  }
}

function matchesRequestedIdentity(profile: VerifiedProfile | null, key: string): profile is VerifiedProfile {
  return profile !== null && profile.identityKey === key;
}

async function identityCandidates(repository: EntityEvidenceRepository, profile: VerifiedProfile, now: number, signal?: AbortSignal) {
  const result = await repository.loadIdentitySourcesForName(profile.name, 50, signal);
  signal?.throwIfAborted();
  if (!result.complete || result.sources.length > 50) return null;
  const candidates = new Map<string, VerifiedProfile>();
  for (const source of result.sources) {
    const verified = projectIdentitySource(source, now);
    // Stale competitors still prevent a confident allocation.
    if (!verified) return null;
    candidates.set(verified.identityKey, verified);
  }
  if (profile.personIdentity && new Set([...candidates.values()].map(candidate => candidate.existingEntityId ?? candidate.identityKey)).size !== 1) return null;
  return candidates.has(profile.identityKey) ? [...candidates.values()] : null;
}

/** One evidence contract for entity pages and agent retrieval. Internal candidates never enter it. */
export async function loadVerifiedEntityEvidence(
  repository: EntityEvidenceRepository, identityKey: string, now: number, limit = 10,
  options: { includePartyStatements?: boolean; signal?: AbortSignal } = {},
): Promise<EntityEvidenceBundle | null> {
  validateRequest(identityKey, limit);
  options.signal?.throwIfAborted();
  const source = await repository.loadIdentitySource(identityKey, options.signal);
  options.signal?.throwIfAborted();
  if (!source) return null;
  const profile = projectIdentitySource(source, now);
  if (!matchesRequestedIdentity(profile, identityKey)) return null;
  const evidence = repository.loadAppointmentEvidence ? await repository.loadAppointmentEvidence(profile, now, options.signal) : null;
  const appointments = evidence?.appointments ?? (repository.loadAppointmentClaims ? await repository.loadAppointmentClaims(profile, now, options.signal) : undefined);
  const tenures = evidence?.tenures ?? [];
  options.signal?.throwIfAborted();
  const facts = { ...(appointments === undefined ? {} : { appointments }), ...(tenures.length ? { tenures } : {}) };
  // Stable person correspondence is separate from dated office/tenure allocation.
  const isInstitution = profile.type !== 'person';
  if (!isInstitution && !profile.personIdentity && !profile.role && !tenures.some(tenure => tenure.intervals.length)) return { profile, passages: [], ...facts };
  const candidates = !isInstitution ? await identityCandidates(repository, profile, now, options.signal) : null;
  if (!isInstitution && !candidates) return { profile, passages: [], ...facts };
  const rows = await repository.loadPassageMentions(identityKey, limit, options.signal, tenures);
  options.signal?.throwIfAborted();
  const passages: EntityEvidenceBundle['passages'] = [];
  for (const row of rows.slice(0, limit)) {
    if (row.sourceClass === 'party_statement' && !options.includePartyStatements) continue;
    const pageEnd = row.pageEnd === undefined ? row.page : row.pageEnd;
    if (!validCitation(row.sourceUrl, row.page, pageEnd)) continue;
    if (isInstitution) {
      if (!repository.institutionAllocator) continue;
      const instDecision = repository.institutionAllocator.allocateInstitutionPassage(row.mention, now);
      if (instDecision.state !== 'allocated' || instDecision.identityKey !== identityKey) continue;
      passages.push({ sourceId: row.sourceId, sourceUrl: row.sourceUrl, sourceClass: row.sourceClass,
        evidenceKind: 'mention', page: row.page, pageEnd,
        text: Array.from(row.mention.text).slice(row.mention.context.start, row.mention.context.end).join(''),
        publishedAt: row.mention.publishedAt });
      continue;
    }
    // Non-institution: candidates must be non-null (guarded above).
    const verifiedCandidates = candidates!;
    const decision = allocateMention(verifiedCandidates, row.mention, now);
    const temporal = verifiedCandidates.length === 1 ? tenures.map(tenure => allocateTenureMention(profile, tenure, row.mention, now))
      .find(match => match.state === 'allocated' && match.identityKey === identityKey) : undefined;
    // A connection stored under another binding of this same canonical person is validated against its
    // own binding, which must resolve to the requested profile's entity.
    const binding = row.identityKey ?? identityKey;
    const bindingProfile = verifiedCandidates.find(candidate => candidate.identityKey === binding);
    const sameCanonical = binding === identityKey
      || Boolean(bindingProfile?.existingEntityId && bindingProfile.existingEntityId === profile.existingEntityId);
    if (!(sameCanonical && allocationSupportsBinding(decision, binding, verifiedCandidates)) && !temporal) continue;
    // Return exactly the validated local context, not an entire unrelated document.
    passages.push({ sourceId: row.sourceId, sourceUrl: row.sourceUrl, sourceClass: row.sourceClass,
      evidenceKind: temporal ? 'bounded_tenure_mention' : 'mention', ...(temporal?.period ? { tenurePeriod: temporal.period } : {}), page: row.page, pageEnd,
      text: Array.from(row.mention.text).slice(row.mention.context.start, row.mention.context.end).join(''),
      publishedAt: row.mention.publishedAt });
  }
  return { profile, passages, ...facts };
}
