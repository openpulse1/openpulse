import { describe, expect, it } from 'vitest';
import { reviewOfficeTerms, type OfficeTermNotice } from '../lib/entities/connectors/reviewed-office-terms';
import { buildRegistry, type RegistryInput } from '../lib/entities/discovery-v2/registry';
import { resolveOfficePhrases } from '../lib/entities/discovery-v2/resolve';
import { sha256 } from '../lib/entities/non-parliament-evidence';

const emptyRegistry: RegistryInput = {
  members: [], cabinet: [], police: [], heads: [],
  policeVerifiedOn: '2026-12-08', headsVerifiedOn: '2026-12-08', cabinetCapturedOn: '2026-12-08',
};
const minister = 'Senzo Mchunu was appointed Minister of Police on 3 July 2024.';
const leave = 'Senzo Mchunu was placed on a leave of absence as Minister of Police on 13 July 2025.';
const end = 'Senzo Mchunu’s substantive term as Minister of Police ended on 13 July 2025.';
const acting = 'Firoz Cachalia was appointed Acting Minister of Police with effect from 1st August 2025.';
const deputy = 'Cassel Mathale was appointed Deputy Minister of Police on 3 July 2024.';
const head = 'General Example was appointed National Commissioner of the South African Police Service on 1 April 2022.';

function archive(html: string, options: Partial<OfficeTermNotice> = {}): OfficeTermNotice {
  const bytes = Buffer.from(html);
  return {
    kind: 'cabinet_notice', sourceUrl: 'https://www.gov.za/news/media-statements/synthetic-appointment',
    sourceSha256: sha256(bytes), retrievedAt: '2026-12-08T00:00:00Z', status: 200, bytes, ...options,
  };
}
const policeArchive = archive([minister, leave, end, acting, deputy].map(line => `<p>${line}</p>`).join(''));
const proof = (passage: string, page = policeArchive) => ({ sourceSha256: page.sourceSha256, passage });
const firstTerm = {
  person: { id: 'office-person:mchunu', name: 'Senzo Mchunu' }, office: { kind: 'police' }, status: 'substantive',
  from: '2024-07-03', to: '2025-07-13', reviewedBy: 'founder', reviewedOn: '2026-12-08',
  notice: proof(minister), endNotice: proof(end),
};
const suspendedTerm = { ...firstTerm, notice: proof(leave), from: '2025-07-13', to: null, endNotice: undefined, status: 'suspended' };
const actingTerm = {
  ...suspendedTerm, person: { id: 'office-person:cachalia', name: 'Firoz Cachalia' }, notice: proof(acting),
  from: '2025-08-01', status: 'acting',
};

function review(terms: readonly unknown[], pages: readonly OfficeTermNotice[] = [policeArchive]) {
  return reviewOfficeTerms(pages, { version: 'reviewed-office-terms-v1', terms });
}
const byOffice = (registry: ReturnType<typeof buildRegistry>, date: string, text = 'The Police Minister spoke.') =>
  resolveOfficePhrases(registry, { date, text }).map(match => match.resolution);

describe('reviewed office terms', () => {
  it('resolves the holder in March 2025 and honors the exclusive end and acting/suspended overlap', () => {
    const registry = buildRegistry({ ...emptyRegistry, reviewedTerms: review([firstTerm, suspendedTerm, actingTerm]) });
    expect(byOffice(registry, '2025-03-12')).toEqual([
      { level: 'resolved', personId: 'office-person:mchunu', reasons: ['OFFICE_HOLDER_ON_DATE', 'SUBSTANTIVE'] },
    ]);
    expect(byOffice(registry, '2025-07-12')[0]).toMatchObject({ level: 'resolved' });
    expect(byOffice(registry, '2025-07-13')[0]).toMatchObject({ level: 'unresolved' });
    expect(byOffice(registry, '2025-08-01')).toEqual([
      { level: 'resolved', personId: 'office-person:cachalia', reasons: ['OFFICE_HOLDER_ON_DATE', 'ACTING'] },
    ]);
  });

  it('allows a restored holder to resume from the explicit date ending their suspension', () => {
    const resumed = 'The suspension of Senzo Mchunu as Minister of Police was lifted. Senzo Mchunu will resume his full duties as Minister of Police on Monday 19 October, 2026.';
    const interimEnded = 'Firoz Cachalia’s appointment as Acting Minister of Police ended on 19 October 2026.';
    const restoreArchive = archive(`<p>${resumed}</p><p>${interimEnded}</p>`);
    const day = '2026-10-19';
    const registry = buildRegistry({ ...emptyRegistry, reviewedTerms: review([
      { ...firstTerm, endNotice: proof(leave) },
      { ...suspendedTerm, to: day, endNotice: proof(resumed, restoreArchive) },
      { ...actingTerm, to: day, endNotice: proof(interimEnded, restoreArchive) },
      { ...firstTerm, from: day, to: null, notice: proof(resumed, restoreArchive), endNotice: undefined },
    ], [policeArchive, restoreArchive]) });
    expect(byOffice(registry, '2026-10-18')[0]).toMatchObject({ personId: 'office-person:cachalia' });
    expect(byOffice(registry, '2026-10-19')[0]).toMatchObject({ personId: 'office-person:mchunu' });
  });

  it('does not resolve a deputy phrase to the minister even without a deputy in the registry', () => {
    const registry = buildRegistry({ ...emptyRegistry, reviewedTerms: review([firstTerm]) });
    expect(byOffice(registry, '2025-03-12', 'The Deputy Minister of Police spoke.')).toEqual([]);
  });

  it('accepts a dated Cabinet deputy and institution head from their bound sources', () => {
    const headArchive = archive(`<article>${head}</article>`, {
      kind: 'appointment_notice', body: 'saps', sourceUrl: 'https://www.gov.za/news/speeches/synthetic-saps-appointment',
    });
    const deputyTerm = {
      ...firstTerm, person: { id: 'office-person:mathale', name: 'Cassel Mathale' },
      office: { kind: 'cabinet', position: 'deputy_minister', portfolio: 'Police' }, notice: proof(deputy),
      to: null, endNotice: undefined,
    };
    const headTerm = {
      ...firstTerm, person: { id: 'office-person:example', name: 'General Example' },
      office: { kind: 'institution', body: 'saps' }, notice: proof(head, headArchive), from: '2022-04-01',
      to: null, endNotice: undefined,
    };
    const registry = buildRegistry({ ...emptyRegistry, reviewedTerms: review([firstTerm, deputyTerm, headTerm], [policeArchive, headArchive]) });
    expect(byOffice(registry, '2025-03-12', 'The Deputy Minister of Police met the SAPS National Commissioner.')).toMatchObject([
      { personId: 'office-person:mathale' }, { personId: 'office-person:example' },
    ]);
    expect(() => review([headTerm], [{ ...headArchive, body: 'npa' }])).toThrow('TERM_NOTICE_INVALID');
  });

  it('keeps the verification-date fallback and cannot widen dated terms with an undated observation', () => {
    const fallback: RegistryInput = {
      ...emptyRegistry, policeVerifiedOn: '2025-07-11', police: [{
        personName: 'Senzo Mchunu', office: 'Minister of Police', status: 'substantive',
        effectiveDate: null, departureDate: null, personKey: null,
      }],
    };
    expect(byOffice(buildRegistry(fallback), '2025-03-12')[0]).toMatchObject({ level: 'unresolved' });
    const term = { ...firstTerm, person: { ...firstTerm.person, id: 'office:senzo-mchunu' } };
    const registry = buildRegistry({ ...fallback, reviewedTerms: review([term]) });
    expect(byOffice(registry, '2025-07-13')[0]).toMatchObject({ level: 'unresolved' });
    expect(() => buildRegistry({ ...fallback, police: [{ ...fallback.police[0]!, effectiveDate: '2024-07-03' }] }))
      .toThrow('INVALID_OFFICE_TERM_REVIEW');
  });

  it('uses the verified acting fallback alongside a dated suspension only from the verification day', () => {
    const registry = buildRegistry({
      ...emptyRegistry, reviewedTerms: review([suspendedTerm]), police: [{
        personName: 'Firoz Cachalia', office: 'Acting Minister of Police', status: 'acting',
        effectiveDate: null, departureDate: null, personKey: null,
      }],
    });
    expect(byOffice(registry, '2026-12-07')[0]).toMatchObject({ level: 'unresolved' });
    expect(byOffice(registry, '2026-12-08')[0]).toMatchObject({
      personId: 'office:firoz-cachalia', reasons: ['OFFICE_HOLDER_ON_DATE', 'ACTING'],
    });
  });

  it('refuses missing proof, wrong dates, deputy evidence for a minister, and hidden passages', () => {
    expect(() => review([{ ...firstTerm, notice: { ...firstTerm.notice, passage: '' } }])).toThrow('INVALID_OFFICE_TERM_REVIEW');
    expect(() => review([{ ...firstTerm, from: '2024-07-02' }])).toThrow('TERM_PASSAGE_MISMATCH');
    expect(() => review([{ ...firstTerm, person: { id: 'office-person:mathale', name: 'Cassel Mathale' }, notice: proof(deputy) }]))
      .toThrow('TERM_PASSAGE_MISMATCH');
    const hidden = archive(`<div hidden>${minister}</div>`);
    expect(() => review([{ ...firstTerm, notice: proof(minister, hidden) }], [hidden])).toThrow('TERM_PASSAGE_NOT_FOUND');
    expect(() => review([firstTerm], [archive('different bytes', { sourceSha256: policeArchive.sourceSha256 })]))
      .toThrow('TERM_NOTICE_INVALID');
    expect(() => review([{ ...firstTerm, endNotice: undefined }])).toThrow('TERM_END_NOTICE_REQUIRED');
    expect(() => review([{ ...firstTerm, to: firstTerm.from }])).toThrow('INVALID_TERM_DATES');
  });

  it('refuses overlapping terms other than a distinct acting and suspended pair', () => {
    expect(() => review([firstTerm, firstTerm])).toThrow('OFFICE_TERMS_OVERLAP');
    expect(() => review([suspendedTerm, { ...actingTerm, person: { ...actingTerm.person, id: suspendedTerm.person.id } }]))
      .toThrow('OFFICE_TERMS_OVERLAP');
  });

  it('rejects forged reviewed arrays and roster keys with an unrelated name', () => {
    const reviewed = review([firstTerm]);
    expect(() => buildRegistry({ ...emptyRegistry, reviewedTerms: [...reviewed] })).toThrow('INVALID_OFFICE_TERM_REVIEW');
    const wrongPerson = review([{ ...firstTerm, person: { ...firstTerm.person, id: 'mp:example' } }]);
    expect(() => buildRegistry({ ...emptyRegistry, reviewedTerms: wrongPerson, members: [{
      authorityKey: 'example', officialName: 'Someone Else', rosterName: 'Someone Else', party: 'ANC',
    }] })).toThrow('UNBOUND_OFFICE_TERM_PERSON');
  });
});
