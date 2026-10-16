import { describe, expect, it } from 'vitest';
import { appointmentHarness, appointmentNow } from './fixtures/entity-appointment-proof/harness';
import { allocateTenureMention, checkAttribution, prepareTenureEvidence, tenurePeriodCitations, verifyTenureEvidence } from '@/lib/entities/tenure-evidence';
import { sha256 } from '@/lib/entities/discovery';

function fixture(slug = 'godongwana') {
  const h = appointmentHarness(slug);
  return { ...h, tenure: prepareTenureEvidence(h.proof.sources, h.proof.authorityId, appointmentNow) };
}
function mention(text = 'The Minister of Finance Enoch Godongwana delivered the statement.', publishedAt = '2023-03-15T10:00:00Z') {
  const name = 'Enoch Godongwana'; const start = Array.from(text.slice(0, text.indexOf(name))).length;
  return { text, contentSha256: sha256(text), publishedAt, name: { text: name, start, end: start + name.length },
    context: { start: 0, end: Array.from(text).length } };
}

describe('source-bound, day-precision tenure evidence', () => {
  it('derives Parliament ID 5708 and a reported prior period without inventing an end reason', () => {
    const h = fixture();
    expect(h.tenure).toMatchObject({ authorityId: '5708', identityKey: h.proof.identityKey, clientVisible: false, state: 'corroborated_candidate' });
    expect(h.tenure.intervals).toMatchObject([{ startDate: '2021-08-05', endDate: '2024-06-19',
      startMeaning: 'reported_start', endMeaning: 'reported_end', boundaryPrecision: 'day_time_unknown' }]);
    expect(h.tenure.unresolved).toMatchObject([{ knownStart: '2024-07-03', knownEnd: null, reason: 'missing_departure' }]);
    expect(tenurePeriodCitations(h.tenure)[0].sourceText).toBe(h.proof.evidence[0].sourceText);
    expect(verifyTenureEvidence(JSON.parse(JSON.stringify(h.tenure)), appointmentNow)).toEqual(h.tenure);
  });
  it.each(['schreiber', 'godongwana'])('rejects a caller-selected unrelated authority for %s', slug => {
    const h = fixture(slug);
    expect(() => prepareTenureEvidence(h.proof.sources, '9999', appointmentNow)).toThrow('TENURE_AUTHORITY_PROOF_MISMATCH');
  });
  it.each(['schreiber', 'godongwana'])('never allocates an unbounded current term for %s', slug => {
    const h = fixture(slug);
    expect(checkAttribution(h.tenure, '2024-09-01', h.proof.appointment.title, appointmentNow).eligible).toBe(false);
  });
  it('requires all official identity captures, rather than a biography and supplied ID', () => {
    const h = fixture();
    const partial = { biography: h.proof.sources.biography };
    expect(() => prepareTenureEvidence(partial as typeof h.proof.sources, '5708', appointmentNow)).toThrow();
  });
  it('does not admit secondary sources into the authoritative interval proof', () => {
    const h = fixture();
    expect(() => prepareTenureEvidence({ ...h.proof.sources, cabinetReference: h.proof.sources.biography } as typeof h.proof.sources, '5708', appointmentNow)).toThrow('TENURE_SOURCE_NOT_APPROVED');
  });
  it('rejects unapproved hosts and altered retained bytes', () => {
    const h = fixture(); const sources = structuredClone(h.proof.sources);
    sources.biography.sourceUrl = sources.biography.sourceUrl.replace('www.gov.za', 'example.test');
    expect(() => prepareTenureEvidence(sources, '5708', appointmentNow)).toThrow('APPOINTMENT_SOURCE_NOT_APPROVED');
    sources.biography = { ...h.proof.sources.biography, raw: h.proof.sources.biography.raw + 'changed' };
    expect(() => prepareTenureEvidence(sources, '5708', appointmentNow)).toThrow('APPOINTMENT_SOURCE_HASH_MISMATCH');
  });
  it.each(['2021-08-04', '2021-08-05', '2024-06-19', '2024-06-25', '2024-07-03', '2025-01-15'])('withholds unsupported or unknown-boundary day %s', date => {
    expect(checkAttribution(fixture().tenure, date, 'Minister of Finance', appointmentNow).eligible).toBe(false);
  });
  it('accepts only an interior supported day and correct portfolio', () => {
    const h = fixture();
    expect(checkAttribution(h.tenure, '2023-03-15', 'Minister of Finance', appointmentNow).eligible).toBe(true);
    expect(checkAttribution(h.tenure, '2023-03-15', 'Minister of Home Affairs', appointmentNow).eligible).toBe(false);
  });
  it.each(['not-a-date', '2023-02-29', '2023-13-01', '2027-01-01'])('rejects invalid or future passage date %s', day => {
    expect(checkAttribution(fixture().tenure, day, 'Minister of Finance', appointmentNow).eligible).toBe(false);
  });
  it('rebuilds evidence before checking attribution, rejecting fabricated intervals and stale proof', () => {
    const h = fixture(); const altered = structuredClone(h.tenure); altered.intervals[0].endDate = '2026-12-31';
    expect(() => verifyTenureEvidence(altered, appointmentNow)).toThrow('TENURE_PACKAGE_MISMATCH');
    expect(checkAttribution(altered, '2025-01-01', 'Minister of Finance', appointmentNow).eligible).toBe(false);
    expect(checkAttribution(h.tenure, '2023-03-15', 'Minister of Finance', appointmentNow + 8 * 86400000).eligible).toBe(false);
  });
  it('keeps internally issued proof immutable while revalidating deserialized input', () => {
    const h = fixture();
    expect(Object.isFrozen(h.tenure)).toBe(true);
    expect(Object.isFrozen(h.tenure.intervals[0])).toBe(true);
    expect(Object.isFrozen(h.tenure.sources.biography)).toBe(true);
    const clone = JSON.parse(JSON.stringify(h.tenure)); clone.clientVisible = true;
    expect(() => verifyTenureEvidence(clone, appointmentNow)).toThrow('TENURE_PACKAGE_MISMATCH');
  });
  it.each([
    ['5 August 2021 to 19 June 2024', '5 August 2025 to 19 June 2024'],
    ['5 August 2021 to 19 June 2024', '5 August 2021 to 19 June 2025'],
    ['5 August 2021 to 19 June 2024', '5 August 2021 to 31 February 2024'],
  ])('rejects reversed, overlapping or impossible source periods', (original, changed) => {
    const h = fixture(); const sources = structuredClone(h.proof.sources);
    sources.biography.raw = sources.biography.raw.replace(original, changed); sources.biography.sourceSha256 = sha256(sources.biography.raw);
    expect(() => prepareTenureEvidence(sources, '5708', appointmentNow)).toThrow();
  });
  it('does not use unrelated paragraphs or a default Finance position to invent history', () => {
    const h = fixture('schreiber'); const sources = structuredClone(h.proof.sources);
    sources.biography.raw = sources.biography.raw.replace('</body>', '<p>He also held this position from 5 August 2021 to 19 June 2024.</p></body>');
    sources.biography.sourceSha256 = sha256(sources.biography.raw);
    expect(prepareTenureEvidence(sources, h.proof.authorityId, appointmentNow).intervals).toEqual([]);
  });
});

describe('historical passage allocation requires identity, local role, dates and unchanged text', () => {
  it('accepts exact adjacent role and name with the official support passage', () => {
    const h = fixture(); const result = allocateTenureMention(h.profile, h.tenure, mention(), appointmentNow);
    expect(result).toMatchObject({ state: 'allocated', identityKey: h.proof.identityKey, period: { sourceText: h.proof.evidence[0].sourceText } });
  });
  it.each([
    'Enoch Godongwana said the Minister of Finance was someone else.',
    'The Minister of Finance Jane Doe criticised Enoch Godongwana.',
    'The Minister of Finance Enoch Godongwana Foundation received a donation.',
  ])('rejects co-occurrence or organization reference: %s', text => {
    const h = fixture(); expect(allocateTenureMention(h.profile, h.tenure, mention(text), appointmentNow).state).toBe('deferred');
  });
  it('handles Unicode code-point spans and rejects altered text', () => {
    const h = fixture(); const value = mention('🔥 The Minister of Finance Enoch Godongwana delivered a statement.');
    expect(allocateTenureMention(h.profile, h.tenure, value, appointmentNow).state).toBe('allocated');
    value.text += 'altered'; expect(allocateTenureMention(h.profile, h.tenure, value, appointmentNow).state).toBe('deferred');
  });
  it('does not use publication times that fall on an unknown boundary in either UTC or South African time', () => {
    const h = fixture();
    expect(allocateTenureMention(h.profile, h.tenure, mention(undefined, '2024-06-18T23:30:00Z'), appointmentNow).state).toBe('deferred');
  });
  it('does not promote a time match into historical party membership or a canonical link', () => {
    const h = fixture();
    expect(allocateTenureMention({ ...h.profile, existingEntityId: null }, h.tenure, mention(), appointmentNow).state).toBe('deferred');
    expect(h.tenure.events.every(event => !Object.hasOwn(event, 'party'))).toBe(true);
  });
});
