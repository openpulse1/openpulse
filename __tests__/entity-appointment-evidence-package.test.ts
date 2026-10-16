import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { prepareAppointmentEvidence, verifyAppointmentEvidence, type AppointmentSources } from '@/lib/entities/appointment-evidence-package';
import { sha256 } from '@/lib/entities/discovery';

function capture(name: string) {
  const directory = resolve(__dirname, 'fixtures/entity-appointment-proof');
  const metadata = JSON.parse(readFileSync(resolve(directory, name + '.meta.json'), 'utf8'));
  return { raw: readFileSync(resolve(directory, name + '.html'), 'utf8'), sourceUrl: metadata.sourceUrl as string,
    sourceSha256: metadata.sourceSha256 as string, retrievedAt: metadata.retrievedAt as string };
}
function sources(): AppointmentSources {
  return { biography: capture('government-biography'), ministers: capture('parliament-ministers'),
    members: capture('parliament-members'), profile: capture('parliament-profile') };
}
const now = Date.parse('2026-10-14T00:00:00Z');

describe('real source appointment evidence package', () => {
  it('does not allow returned objects to poison cached public-source parsing', () => {
    const input = sources(); const result = prepareAppointmentEvidence(input, now);
    result.appointment.effectiveDate = '2024-06-30'; result.sources.profile.raw += 'changed';
    const next = prepareAppointmentEvidence(sources(), now);
    expect(next.appointment.effectiveDate).toBe('2024-07-03');
    expect(next.sources.profile.sourceSha256).toBe(sha256(next.sources.profile.raw));
    expect(() => prepareAppointmentEvidence(sources(), now + 8 * 86400000)).toThrow('APPOINTMENT_CAPTURE_STALE');
  });
  it('corroborates Gwarube with an explicit date, ministry and stable Parliament ID', () => {
    const result = prepareAppointmentEvidence(sources(), now);
    expect(result.authorityId).toBe('5732');
    expect(result.name).toBe('Siviwe Gwarube');
    expect(result.appointment).toEqual({ title: 'Minister of Basic Education', effectiveDate: '2024-07-03',
      datePrecision: 'day', effectiveDateSourceText: '3 July 2024', departureDate: null, ongoingTenureEstablished: false });
    expect(result.evidence).toHaveLength(5);
    expect(result.clientVisible).toBe(false);
    expect(result.state).toBe('corroborated_candidate');
    expect(verifyAppointmentEvidence(result, now)).toEqual(result);
  });
  it('produces deterministic packages without model calls', () => {
    expect(prepareAppointmentEvidence(sources(), now).packageSha256).toBe(prepareAppointmentEvidence(sources(), now).packageSha256);
  });
  it('does not promote an old current-role biography claim', () => {
    const result = prepareAppointmentEvidence(sources(), now);
    expect(result.sources.biography.raw).toContain('currently the chief whip');
    expect(result.evidence[0].sourceText).not.toContain('chief whip');
  });
  it.each(['biography', 'ministers', 'members', 'profile'] as const)('rejects changed %s bytes', key => {
    const input = sources(); input[key].raw += 'alteration';
    expect(() => prepareAppointmentEvidence(input, now)).toThrow('APPOINTMENT_SOURCE_HASH_MISMATCH');
  });
  it('rejects an altered package even if source captures are intact', () => {
    const result = prepareAppointmentEvidence(sources(), now);
    result.appointment.effectiveDate = '2024-06-30';
    expect(() => verifyAppointmentEvidence(result, now)).toThrow('APPOINTMENT_PACKAGE_MISMATCH');
  });
  it('rejects stale and future capture receipts', () => {
    expect(() => prepareAppointmentEvidence(sources(), now + 8 * 86400000)).toThrow('APPOINTMENT_CAPTURE_STALE');
    expect(() => prepareAppointmentEvidence(sources(), now - 8 * 86400000)).toThrow('APPOINTMENT_CAPTURE_STALE');
  });
  it('rejects a different profile ID', () => {
    const input = sources(); input.profile.sourceUrl = 'https://www.parliament.gov.za/person-details/5377';
    expect(() => prepareAppointmentEvidence(input, now)).toThrow('APPOINTMENT_PROFILE_ID_MISMATCH');
  });
  it('rejects a changed role instead of matching by name alone', () => {
    const input = sources(); input.profile.raw = input.profile.raw.replaceAll('Minister of Basic Education', 'Minister of Finance');
    input.profile.sourceSha256 = sha256(input.profile.raw);
    expect(() => prepareAppointmentEvidence(input, now)).toThrow('APPOINTMENT_PROFILE_CONFLICT');
  });
  it('rejects impossible calendar dates', () => {
    const input = sources(); input.biography.raw = input.biography.raw.replaceAll('3 July 2024', '31 February 2024');
    input.biography.sourceSha256 = sha256(input.biography.raw);
    expect(() => prepareAppointmentEvidence(input, now)).toThrow('INVALID_APPOINTMENT_DATE');
  });
  it('does not use a publication date when the explicit appointment phrase is absent', () => {
    const input = sources(); input.biography.raw = input.biography.raw.replace('from 3 July 2024', 'following the election');
    input.biography.sourceSha256 = sha256(input.biography.raw);
    expect(() => prepareAppointmentEvidence(input, now)).toThrow('APPOINTMENT_CLAIM_UNSUPPORTED');
  });
  it('rejects unrelated publisher hosts', () => {
    const input = sources(); input.biography.sourceUrl = 'https://example.org/about-government/contact-directory/basic-education-ministry/siviwe-gwarube-ms';
    expect(() => prepareAppointmentEvidence(input, now)).toThrow('APPOINTMENT_SOURCE_NOT_APPROVED');
  });
});


describe('reviewed additional minister sources', () => {
  it.each([['schreiber', '5377', 'Leon Amos Schreiber', 'Minister of Home Affairs'],
    ['godongwana', '5708', 'Enoch Godongwana', 'Minister of Finance']])('corroborates %s without inferring tenure', (slug, id, name, title) => {
    const input = { ...sources(), biography: capture('government-' + slug), profile: capture('profile-' + slug), parties: capture('parliament-parties') };
    const proof = prepareAppointmentEvidence(input, Date.parse('2026-10-14T01:00:00Z'));
    expect(proof).toMatchObject({ authorityId: id, name, appointment: { title, effectiveDate: '2024-07-03', departureDate: null, ongoingTenureEstablished: false } });
    expect(verifyAppointmentEvidence(proof, Date.parse('2026-10-14T01:00:00Z'))).toEqual(proof);
    if (slug === 'godongwana') expect(proof.evidence[0].sourceText).toContain('19 June 2024');
  });
});
