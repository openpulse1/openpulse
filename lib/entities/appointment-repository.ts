import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { prepareAppointmentEvidence, verifyAppointmentEvidence } from './appointment-evidence-package';
import { verifiedProfileProjection, type VerifiedProfile } from './discovery';
import type { ConnectionIdentityRepository } from './connections';
import { prepareTenureEvidence, tenureEvidenceEnabled, tenurePeriodCitations, type TenureEvidence, type TenurePeriodCitation } from './tenure-evidence';

export interface AppointmentCitation {
  tenurePeriods?: TenurePeriodCitation[];
  id: string; identityKey: string; name: string; title: string;
  effectiveDate: string; datePrecision: 'day'; departureDate: null;
  sourceUrl: string; sourceSha256: string; sourceText: string; publicationDate: null;
}
export interface AppointmentEvidence { appointments: AppointmentCitation[]; tenures: TenureEvidence[] }
type Package = ReturnType<typeof prepareAppointmentEvidence>;
const storedSchema = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), entity_id: z.uuid(),
  identity_key: z.string().regex(/^[a-f0-9]{64}$/), body: z.unknown() });

export function appointmentsEnabled() { return process.env.ENTITY_APPOINTMENTS_ENABLED === 'true'; }

function matchesProfile(proof: Package, profile: VerifiedProfile, entityId: string) {
  return profile.existingEntityId === entityId && profile.identityKey === proof.identityKey && profile.name === proof.name
    && profile.evidence.sourceSha256 === proof.sources.members.sourceSha256;
}

/** Rebuild official evidence and require the existing canonical binding before storage. */
export async function publishAppointmentClaim(db: SupabaseClient, identities: ConnectionIdentityRepository,
  input: Package, entityId: string, now = Date.now()) {
  z.uuid().parse(entityId);
  const proof = verifyAppointmentEvidence(input, now);
  const source = await identities.loadIdentitySource(proof.identityKey);
  const profile = source && verifiedProfileProjection(source.snapshot, source.policy, source.receipt, source.existing, source.recordId, now);
  if (!profile || !matchesProfile(proof, profile, entityId)) throw new Error('APPOINTMENT_CANONICAL_PROOF_REQUIRED');
  const { data, error } = await db.rpc('store_entity_appointment_claim', { p_entity_id: entityId, p_package: proof });
  if (error) throw new Error('APPOINTMENT_PUBLICATION_FAILED', { cause: error });
  return z.object({ id: z.literal(proof.packageSha256), replayed: z.boolean() }).parse(data);
}

/** Read retained evidence, never external sites or decision models, on the request path. */
export async function loadAppointmentEvidence(db: SupabaseClient, profile: VerifiedProfile, now: number, signal?: AbortSignal): Promise<AppointmentEvidence> {
  const empty: AppointmentEvidence = { appointments: [], tenures: [] };
  if (!appointmentsEnabled() || !profile.existingEntityId || Date.parse(profile.expiresAt) <= now) return empty;
  signal?.throwIfAborted();
  let query = db.from('entity_appointment_claims').select('id,entity_id,identity_key,body')
    .eq('entity_id', profile.existingEntityId).eq('identity_key', profile.identityKey).eq('revoked', false)
    .order('created_at', { ascending: false }).limit(6);
  if (signal) query = query.abortSignal(signal);
  const { data, error } = await query;
  signal?.throwIfAborted();
  if (error) throw new Error('APPOINTMENT_LOOKUP_FAILED', { cause: error });
  const rows = z.array(storedSchema).max(6).parse(data ?? []);
  // Do not hide an unseen conflict behind a truncated result set.
  if (rows.length > 5) return empty;
  const claims = new Map<string, AppointmentCitation>();
  const dates = new Map<string, string>();
  const tenures: TenureEvidence[] = [];
  let unresolvedHistory = false;
  for (const row of rows) {
    let proof: Package;
    try { proof = verifyAppointmentEvidence(row.body as Package, now); }
    catch { return empty; }
    if (row.id !== proof.packageSha256 || row.entity_id !== profile.existingEntityId || row.identity_key !== profile.identityKey ||
        !matchesProfile(proof, profile, row.entity_id)) return empty;
    const previous = dates.get(proof.appointment.title);
    if (previous && previous !== proof.appointment.effectiveDate) return empty;
    dates.set(proof.appointment.title, proof.appointment.effectiveDate);
    const key = proof.appointment.title + ':' + proof.appointment.effectiveDate;
    const periods = derivePeriods(proof, tenures, now);
    if (periods === null) unresolvedHistory = true;
    if (!claims.has(key)) claims.set(key, { id: row.id, identityKey: proof.identityKey, name: proof.name,
      title: proof.appointment.title, effectiveDate: proof.appointment.effectiveDate, datePrecision: 'day', departureDate: null,
      sourceUrl: proof.evidence[0].sourceUrl, sourceSha256: proof.evidence[0].sourceSha256,
      sourceText: proof.evidence[0].sourceText, publicationDate: null, ...(periods?.length ? { tenurePeriods: periods } : {}) });
  }
  const histories = tenures.map(tenure => JSON.stringify(tenure.intervals.map(interval =>
    [interval.position, interval.startDate, interval.endDate])));
  if (unresolvedHistory || new Set(histories).size > 1) {
    return { appointments: [...claims.values()].map(claim => {
      const copy = { ...claim, sourceText: claim.sourceText.slice(0, claim.sourceText.indexOf('.') + 1) };
      delete copy.tenurePeriods; return copy;
    }), tenures: [] };
  }
  return { appointments: [...claims.values()], tenures: tenures.slice(0, 1) };
}

function derivePeriods(proof: Package, tenures: TenureEvidence[], now: number) {
  if (!tenureEvidenceEnabled()) return [];
  try {
    const tenure = prepareTenureEvidence(proof.sources, proof.authorityId, now);
    tenures.push(tenure);
    return tenurePeriodCitations(tenure);
  } catch { return null; }
}

export async function loadAppointmentClaims(db: SupabaseClient, profile: VerifiedProfile, now: number, signal?: AbortSignal): Promise<AppointmentCitation[]> {
  return (await loadAppointmentEvidence(db, profile, now, signal)).appointments;
}
