import { createClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appointmentHarness, appointmentNow } from './fixtures/entity-appointment-proof/harness';
import { prepareAppointmentEvidence } from '@/lib/entities/appointment-evidence-package';
import { prepareAppointmentPublication, preflightAppointmentPublication, verifyAppointmentPublication } from '@/lib/entities/appointment-publication';
import { sha256 } from '@/lib/entities/discovery';
import { readOnlyAppointmentFetch } from '../scripts/prepare-appointment-publication';
import { createEntityEvidenceRepository } from '@/lib/entities/repository';

const implementation = 'a'.repeat(64);
function fixture() {
  const h = appointmentHarness();
  const publication = prepareAppointmentPublication([h.proof.sources], implementation, appointmentNow);
  const state = { bindings: [{ body: h.binding }], rows: h.state.rows.map(row => ({ ...row, revoked: false })), fail: false };
  const requests: string[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); requests.push(url.pathname);
    expect(init?.method ?? 'GET').toBe('GET');
    if (state.fail) return Response.json({ message: 'unavailable' }, { status: 503 });
    if (url.pathname.endsWith('/entity_authority_bindings')) return Response.json(state.bindings);
    if (url.pathname.endsWith('/entity_appointment_claims')) {
      expect(url.searchParams.has('identity_key')).toBe(true);
      return Response.json(state.rows);
    }
    throw new Error('UNEXPECTED_READ');
  };
  const db = createClient('https://database.test', 'test', { global: { fetch: readOnlyAppointmentFetch('https://database.test', transport) }, auth: { persistSession: false } });
  const preflight = () => preflightAppointmentPublication(db, h.repository, publication, implementation, appointmentNow);
  return { ...h, state, requests, db, publication, preflight };
}
afterEach(() => vi.restoreAllMocks());

describe('frozen appointment publication and current canonical preflight', () => {
  it('is deterministic across input order and retains every source byte', () => {
    const a = appointmentHarness(); const b = appointmentHarness('godongwana');
    const first = prepareAppointmentPublication([a.proof.sources, b.proof.sources], implementation, appointmentNow);
    expect(first).toEqual(prepareAppointmentPublication([b.proof.sources, a.proof.sources], implementation, appointmentNow));
    expect(verifyAppointmentPublication(first, implementation, appointmentNow)).toEqual(first);
    expect(first.claims.find(claim => claim.name === a.proof.name)?.sources).toEqual(a.proof.sources);
  });
  it('rejects changed source text, expired inputs, altered manifests and implementation drift', () => {
    const h = fixture();
    const tampered = structuredClone(h.publication); tampered.claims[0].sources.biography.raw += 'changed';
    expect(() => verifyAppointmentPublication(tampered, implementation, appointmentNow)).toThrow('APPOINTMENT_SOURCE_HASH_MISMATCH');
    expect(() => verifyAppointmentPublication(h.publication, implementation, appointmentNow + 8 * 86400000)).toThrow('APPOINTMENT_CAPTURE_STALE');
    expect(() => verifyAppointmentPublication({ ...h.publication, expiresAt: '2100-01-01T00:00:00Z' }, implementation, appointmentNow)).toThrow('APPOINTMENT_PUBLICATION_MISMATCH');
    expect(() => verifyAppointmentPublication(h.publication, 'b'.repeat(64), appointmentNow)).toThrow('APPOINTMENT_IMPLEMENTATION_CHANGED');
  });
  it('rejects repeated identity records and oversized batches', () => {
    const h = fixture();
    expect(() => prepareAppointmentPublication([h.proof.sources, h.proof.sources], implementation, appointmentNow)).toThrow('DUPLICATE_APPOINTMENT_IDENTITY');
    expect(() => prepareAppointmentPublication(Array(11).fill(h.proof.sources), implementation, appointmentNow)).toThrow('INVALID_APPOINTMENT_PUBLICATION_SIZE');
  });
  it('distinguishes a missing claim from exact replay using current database identity proof', async () => {
    const h = fixture();
    expect(await h.preflight()).toMatchObject({ ready: true, databaseWrites: 0, entries: [{ state: 'replay', entityId: h.binding.entityId }] });
    h.state.rows = [];
    expect(await h.preflight()).toMatchObject({ ready: true, entries: [{ state: 'ready' }] });
    expect(h.requests.every(path => !path.includes('/rpc/'))).toBe(true);
    expect(h.calls).toContain('find_nonperson_entity_register_names');
    expect(h.calls).toContain('find_person_entity_register_names_result');
  });
  it('blocks a missing canonical binding even when a matching name exists', async () => {
    const h = fixture(); h.state.bindings = [];
    expect(await h.preflight()).toMatchObject({ ready: false, entries: [{ state: 'blocked', reason: 'canonical_binding_mismatch' }] });
  });
  it('blocks a revoked identity and a revoked claim', async () => {
    const h = fixture(); h.state.rows[0].revoked = true;
    expect(await h.preflight()).toMatchObject({ ready: false, entries: [{ reason: 'revoked_claim' }] });
    const source = structuredClone(h.identity); source.receipt.revoked = true;
    const result = await preflightAppointmentPublication(h.db, { ...h.repository, loadIdentitySource: async () => source }, h.publication, implementation, appointmentNow);
    expect(result).toMatchObject({ ready: false, entries: [{ reason: 'canonical_identity_unavailable' }] });
  });
  it('blocks an old binding version before the database rejects publication', async () => {
    const h = fixture(); h.state.bindings[0].body = structuredClone(h.binding);
    h.state.bindings[0].body.versionId = 'b'.repeat(64);
    h.state.bindings[0].body.evidence.snapshotSha256 = 'b'.repeat(64);
    expect(await h.preflight()).toMatchObject({ ready: false, entries: [{ reason: 'canonical_binding_mismatch' }] });
  });
  it('detects conflicting active claims with different hashes for the same identity', async () => {
    const h = fixture(); const sources = structuredClone(h.proof.sources);
    sources.biography.raw = sources.biography.raw.replaceAll('3 July 2024', '4 July 2024');
    sources.biography.sourceSha256 = sha256(sources.biography.raw);
    const conflict = prepareAppointmentEvidence(sources, appointmentNow);
    h.state.rows = [{ ...h.state.rows[0], id: conflict.packageSha256, body: conflict }];
    expect(await h.preflight()).toMatchObject({ ready: false, entries: [{ reason: 'stored_claim_conflict' }] });
  });
  it('withholds malformed archived proof and storage failures', async () => {
    const h = fixture(); h.state.rows[0].body.appointment.effectiveDate = '2024-06-30';
    expect(await h.preflight()).toMatchObject({ ready: false, entries: [{ reason: 'stored_claim_conflict' }] });
    h.state.fail = true;
    await expect(h.preflight()).rejects.toThrow('APPOINTMENT_PREFLIGHT_STORAGE_UNAVAILABLE');
  });
  it('propagates cancellation before touching the database', async () => {
    const h = fixture();
    await expect(preflightAppointmentPublication(h.db, h.repository, h.publication, implementation, appointmentNow, AbortSignal.abort())).rejects.toThrow();
    expect(h.requests).toEqual([]);
  });
});

describe('preflight transport read boundary', () => {
  it('allows current split identity readers through the guarded preflight client', async () => {
    const h = appointmentHarness();
    const transport: typeof fetch = async (input, init) => new URL(String(input)).pathname.endsWith('/entity_appointment_claims')
      ? Response.json(h.state.rows.map(row => ({ ...row, revoked: false }))) : h.transport(input, init);
    const db = createClient('https://database.test', 'fixture', {
      global: { fetch: readOnlyAppointmentFetch('https://database.test', transport) },
      auth: { persistSession: false },
    });
    const publication = prepareAppointmentPublication([h.proof.sources], implementation, appointmentNow);
    expect(await preflightAppointmentPublication(db, createEntityEvidenceRepository(db), publication, implementation, appointmentNow))
      .toMatchObject({ ready: true, databaseWrites: 0, entries: [{ state: 'replay', entityId: h.binding.entityId }] });
    expect(h.calls).toContain('find_nonperson_entity_register_names');
    expect(h.calls).toContain('find_person_entity_register_names_result');
  });
  it.each([
    ['POST', '/rest/v1/entity_appointment_claims'], ['DELETE', '/rest/v1/entity_authority_bindings'],
    ['POST', '/rest/v1/rpc/store_entity_appointment_claim'], ['GET', '/auth/v1/user'],
  ])('rejects %s %s before sending it', async (method, path) => {
    const transport = vi.fn(); const read = readOnlyAppointmentFetch('https://database.test', transport);
    await expect(read('https://database.test' + path, { method })).rejects.toThrow('APPOINTMENT_PREFLIGHT_READ_ONLY');
    expect(transport).not.toHaveBeenCalled();
  });
  it('pins the origin, rejects redirects and permits only the named lookup procedures', async () => {
    const transport = vi.fn().mockResolvedValue(Response.json([])); const read = readOnlyAppointmentFetch('https://database.test', transport);
    await expect(read('https://other.test/rest/v1/entity_register_versions')).rejects.toThrow('APPOINTMENT_PREFLIGHT_READ_ONLY');
    await read('https://database.test/rest/v1/rpc/find_entity_register_names', { method: 'POST' });
    expect(transport).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: 'error' }));
  });
});
