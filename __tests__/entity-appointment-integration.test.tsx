import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { appointmentHarness, appointmentNow, appointmentEntityId } from './fixtures/entity-appointment-proof/harness';
import { prepareAppointmentEvidence } from '@/lib/entities/appointment-evidence-package';
import { sha256 } from '@/lib/entities/discovery';
import { loadAppointmentClaims, publishAppointmentClaim } from '@/lib/entities/appointment-repository';
import { createConnectionRepository } from '@/lib/entities/connection-repository';
import { loadVerifiedEntityEvidence } from '@/lib/entities/evidence';
import { appendEntityEvidence } from '@/lib/entities/runtime';
import { loadEntityDetailEvidence, loadWatchlistEvidencePreviews } from '@/lib/entities/dashboard-evidence';
import EntityEvidencePanel from '@/app/dashboard/entities/entity-evidence-panel';

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(appointmentNow);
  vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'true'); vi.stubEnv('ENTITY_APPOINTMENTS_ENABLED', 'true');
  vi.stubGlobal('fetch', () => { throw new Error('UNEXPECTED_NETWORK'); });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('real appointment sources through shared consumers', () => {
  it.each(['schreiber', 'godongwana'])('delivers %s through shared reader, dashboard, watchlist, rendered UI and PULSE', async slug => {
    const h = appointmentHarness(slug);
    const reader = createConnectionRepository(h.db);
    const page = await reader.lookupEntityEvidence(appointmentEntityId);
    expect(page.citations).toEqual([]);
    expect(page.appointments).toHaveLength(1);
    expect(page.appointments![0].sourceText).toBe(h.proof.evidence[0].sourceText);
    const dashboard = await loadEntityDetailEvidence(reader, appointmentEntityId);
    expect(dashboard?.appointments).toEqual(page.appointments);
    const html = renderToStaticMarkup(<EntityEvidencePanel entityId={appointmentEntityId} initialEvidence={dashboard} />);
    expect(html).toContain('2024-07-03'); expect(html).toContain(h.proof.evidence[0].sourceUrl);
    expect(html).not.toContain('No attributable passages found');
    const watchlist = await loadWatchlistEvidencePreviews(reader, [appointmentEntityId]);
    expect(watchlist.get(appointmentEntityId)?.appointments).toEqual(page.appointments);
    const bundle = await loadVerifiedEntityEvidence(h.repository, h.proof.identityKey, appointmentNow);
    expect(bundle?.profile.role).toBeNull(); expect(bundle?.passages).toEqual([]);
    const prompt = appendEntityEvidence('retained context', 'appointment question', [bundle!], 4000);
    expect(prompt).toContain(h.proof.evidence[0].sourceText);
    expect(prompt).toContain('does not establish continuous or current tenure');
    expect(prompt).toContain('"publicationDate":null');
    expect(prompt).not.toContain('ENTITY_MENTION_EVIDENCE');
  });
  it('requires canonical authority proof before publishing and passes the rebuilt package to storage', async () => {
    const h = appointmentHarness();
    expect(await publishAppointmentClaim(h.db, h.repository, h.proof, appointmentEntityId, appointmentNow)).toEqual({ id: h.proof.packageSha256, replayed: false });
    h.state.revoked = true;
    await expect(publishAppointmentClaim(h.db, h.repository, h.proof, appointmentEntityId, appointmentNow)).rejects.toThrow('APPOINTMENT_CANONICAL_PROOF_REQUIRED');
  });
  it('withdraws a tampered stored claim instead of trusting its accepted state', async () => {
    const h = appointmentHarness(); h.state.rows[0].body.appointment.effectiveDate = '2024-06-30';
    expect(await loadAppointmentClaims(h.db, h.profile, appointmentNow)).toEqual([]);
  });
  it('withdraws facts when register identity is revoked', async () => {
    const h = appointmentHarness(); h.state.revoked = true;
    expect((await createConnectionRepository(h.db).lookupEntityEvidence(appointmentEntityId)).appointments).toEqual([]);
    expect(h.calls).not.toContain('entity_appointment_claims');
  });
  it('withholds two otherwise valid source packages that disagree about the appointment date', async () => {
    const h = appointmentHarness();
    const sources = structuredClone(h.proof.sources);
    sources.biography.raw = sources.biography.raw.replaceAll('3 July 2024', '4 July 2024');
    sources.biography.sourceSha256 = sha256(sources.biography.raw);
    const conflict = prepareAppointmentEvidence(sources, appointmentNow);
    h.state.rows.push({ ...h.state.rows[0], id: conflict.packageSha256, body: conflict });
    expect(await loadAppointmentClaims(h.db, h.profile, appointmentNow)).toEqual([]);
  });
  it('rejects a stored claim assigned to a different canonical entity', async () => {
    const h = appointmentHarness(); h.state.rows[0].entity_id = '22222222-2222-4222-8222-222222222222';
    expect(await loadAppointmentClaims(h.db, h.profile, appointmentNow)).toEqual([]);
  });
  it('disabled feature performs no appointment query', async () => {
    const h = appointmentHarness(); vi.stubEnv('ENTITY_APPOINTMENTS_ENABLED', 'false');
    expect(await loadAppointmentClaims(h.db, h.profile, appointmentNow)).toEqual([]);
    expect(h.calls).toEqual([]);
  });
  it('withholds truncated, expired and cancelled evidence', async () => {
    const h = appointmentHarness(); h.state.rows = Array(6).fill(h.state.rows[0]);
    expect(await loadAppointmentClaims(h.db, h.profile, appointmentNow)).toEqual([]);
    expect(await loadAppointmentClaims(h.db, h.profile, appointmentNow + 8 * 86400000)).toEqual([]);
    await expect(loadAppointmentClaims(h.db, h.profile, appointmentNow, AbortSignal.abort())).rejects.toThrow();
  });
});
