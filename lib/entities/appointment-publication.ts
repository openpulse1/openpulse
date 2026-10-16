import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { prepareAppointmentEvidence, verifyAppointmentEvidence, type AppointmentSources } from './appointment-evidence-package';
import { authorityBindingSchema, type ConnectionIdentityRepository } from './connections';
import { sha256, stableJson, verifiedProfileProjection } from './discovery';

type Claim = ReturnType<typeof prepareAppointmentEvidence>;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const envelopeSchema = z.object({
  version: z.literal('appointment-publication-v1'), implementationSha256: digest,
  expiresAt: z.iso.datetime(), claims: z.array(z.unknown()).min(1).max(10), packageSha256: digest,
}).strict();

/** A bounded, portable package of retained sources; canonical IDs come from the current database. */
export function prepareAppointmentPublication(sources: AppointmentSources[], implementationSha256: string, now = Date.now()) {
  digest.parse(implementationSha256);
  if (!sources.length || sources.length > 10 || Buffer.byteLength(stableJson(sources)) > 10_000_000) {
    throw new Error('INVALID_APPOINTMENT_PUBLICATION_SIZE');
  }
  const claims = sources.map(source => prepareAppointmentEvidence(source, now))
    .sort((a, b) => a.identityKey.localeCompare(b.identityKey));
  if (new Set(claims.map(claim => claim.identityKey)).size !== claims.length) throw new Error('DUPLICATE_APPOINTMENT_IDENTITY');
  const expiresAt = new Date(Math.min(...claims.flatMap(claim => Object.values(claim.sources)
    .map(source => Date.parse(source.retrievedAt) + 7 * 86400000)))).toISOString();
  const body = { version: 'appointment-publication-v1' as const, implementationSha256, expiresAt, claims };
  return { ...body, packageSha256: sha256(stableJson(body)) };
}
export type AppointmentPublication = ReturnType<typeof prepareAppointmentPublication>;

export function verifyAppointmentPublication(input: unknown, implementationSha256: string, now = Date.now()): AppointmentPublication {
  const parsed = envelopeSchema.parse(input);
  if (parsed.implementationSha256 !== implementationSha256) throw new Error('APPOINTMENT_IMPLEMENTATION_CHANGED');
  const claims = parsed.claims.map(claim => verifyAppointmentEvidence(claim as Claim, now));
  const rebuilt = prepareAppointmentPublication(claims.map(claim => claim.sources), implementationSha256, now);
  if (stableJson(rebuilt) !== stableJson(parsed)) throw new Error('APPOINTMENT_PUBLICATION_MISMATCH');
  return rebuilt;
}

export interface AppointmentPublicationEntry {
  claimId: string; identityKey: string; name: string; title: string; effectiveDate: string;
  entityId: string | null;
  state: 'ready' | 'replay' | 'blocked';
  reason: 'canonical_identity_unavailable' | 'canonical_binding_mismatch' | 'revoked_claim' | 'stored_claim_conflict' | null;
}
const storedSchema = z.object({ id: digest, entity_id: z.uuid(), identity_key: digest, body: z.unknown(), revoked: z.boolean() });

/** No writes. Current canonical proof and storage must both be available before a release can proceed. */
export async function preflightAppointmentPublication(db: SupabaseClient, identities: ConnectionIdentityRepository,
  input: unknown, implementationSha256: string, now = Date.now(), signal?: AbortSignal) {
  const publication = verifyAppointmentPublication(input, implementationSha256, now);
  signal?.throwIfAborted();
  let bindingsQuery = db.from('entity_authority_bindings').select('body')
    .in('identity_key', publication.claims.map(claim => claim.identityKey)).limit(11);
  let claimsQuery = db.from('entity_appointment_claims').select('id,entity_id,identity_key,body,revoked')
    .in('identity_key', publication.claims.map(claim => claim.identityKey)).limit(61);
  if (signal) { bindingsQuery = bindingsQuery.abortSignal(signal); claimsQuery = claimsQuery.abortSignal(signal); }
  const [bindingsResult, claimsResult] = await Promise.all([bindingsQuery, claimsQuery]);
  signal?.throwIfAborted();
  if (bindingsResult.error || claimsResult.error) throw new Error('APPOINTMENT_PREFLIGHT_STORAGE_UNAVAILABLE');
  const bindings = z.array(z.object({ body: authorityBindingSchema })).max(10).parse(bindingsResult.data ?? []);
  const stored = z.array(storedSchema).max(60).parse(claimsResult.data ?? []);
  if (new Set(bindings.map(row => row.body.identityKey)).size !== bindings.length || new Set(stored.map(row => row.id)).size !== stored.length) {
    throw new Error('APPOINTMENT_PREFLIGHT_DUPLICATE_ROW');
  }
  const entries: AppointmentPublicationEntry[] = [];
  for (const claim of publication.claims) {
    signal?.throwIfAborted();
    const source = await identities.loadIdentitySource(claim.identityKey, signal);
    signal?.throwIfAborted();
    const profile = source && verifiedProfileProjection(source.snapshot, source.policy, source.receipt, source.existing, source.recordId, now);
    const binding = bindings.find(row => row.body.identityKey === claim.identityKey)?.body;
    const entry: AppointmentPublicationEntry = { claimId: claim.packageSha256, identityKey: claim.identityKey,
      name: claim.name, title: claim.appointment.title, effectiveDate: claim.appointment.effectiveDate,
      entityId: profile?.existingEntityId ?? null, state: 'blocked', reason: 'canonical_identity_unavailable' };
    if (profile?.existingEntityId) {
      entry.reason = 'canonical_binding_mismatch';
      if (binding && binding.entityId === profile.existingEntityId && binding.authorityId === claim.authorityId
        && binding.versionId === profile.evidence.snapshotSha256
        && binding.evidence.name === profile.name && binding.evidence.recordText === profile.evidence.recordText
        && binding.evidence.sourceSha256 === profile.evidence.sourceSha256
        && profile.identityKey === claim.identityKey && profile.name === claim.name
        && profile.evidence.sourceSha256 === claim.sources.members.sourceSha256) {
        Object.assign(entry, storedDecision(stored.filter(row => row.identity_key === claim.identityKey), claim, profile.existingEntityId, now));
      }
    }
    entries.push(entry);
  }
  return { packageSha256: publication.packageSha256, evaluatedAt: new Date(now).toISOString(),
    ready: entries.every(entry => entry.state !== 'blocked'), entries, databaseWrites: 0, providerCalls: 0 };
}

function storedDecision(rows: z.infer<typeof storedSchema>[], claim: Claim, entityId: string, now: number):
  Pick<AppointmentPublicationEntry, 'state' | 'reason'> {
  const exact = rows.find(row => row.id === claim.packageSha256);
  if (exact?.revoked) return { state: 'blocked', reason: 'revoked_claim' };
  const active = rows.filter(row => !row.revoked);
  // The reader accepts at most five active claims for an identity.
  if (active.length + (exact ? 0 : 1) > 5) return { state: 'blocked', reason: 'stored_claim_conflict' };
  for (const row of active) {
    try {
      const proof = verifyAppointmentEvidence(row.body as Claim, now);
      if (row.id !== proof.packageSha256 || row.entity_id !== entityId || proof.identityKey !== claim.identityKey
        || proof.name !== claim.name || proof.sources.members.sourceSha256 !== claim.sources.members.sourceSha256
        || (proof.appointment.title === claim.appointment.title && proof.appointment.effectiveDate !== claim.appointment.effectiveDate)) {
        return { state: 'blocked', reason: 'stored_claim_conflict' };
      }
    } catch { return { state: 'blocked', reason: 'stored_claim_conflict' }; }
  }
  return { state: exact ? 'replay' : 'ready', reason: null };
}
