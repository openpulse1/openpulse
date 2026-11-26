import { describe, expect, it } from 'vitest';
import golden from '../docs/phase-3/entity-intelligence/golden-set/cases-v1.json';
import { INSTITUTION_BODIES, resolveInstitutionBody } from '../lib/entities/connectors/institutions';
import { proposeInstitutionFacts, resolveInstitutionHead, reviewInstitutionFacts, type InstitutionPage } from '../lib/entities/connectors/institution-heads';
import { sha256 } from '../lib/entities/non-parliament-evidence';

const goldenCase = (id: string) => golden.cases.find(item => item.id === id);
const verifiedOn = '2026-11-26';
const reviewDue = '2026-12-26';

function page(
  body: InstitutionPage['body'], passage: string, options: Partial<Omit<InstitutionPage, 'body' | 'bytes' | 'sourceSha256'>> = {},
): InstitutionPage {
  const host = resolveInstitutionBody(body)?.host;
  if (!host) throw new Error('Unknown test institution');
  // Synthetic markup and dates exercise the parser without making an authority claim.
  const bytes = Buffer.from('<main><p>' + passage + '</p></main>');
  return {
    body, bytes, sourceSha256: sha256(bytes), sourceUrl: 'https://' + host + '/fixture-leadership',
    kind: 'body_page', retrievedAt: '2026-11-25T12:00:00Z', status: 200, ...options,
  };
}

function reviewFile(ids: readonly string[]) {
  return {
    version: 'institution-reviewed-facts-v1',
    accepted: ids.map(proposal_id => ({
      proposal_id, reviewed_by: 'founder', reviewed_at: verifiedOn, rationale: 'Synthetic acceptance fixture',
    })),
  };
}

function acceptFixture(pages: readonly InstitutionPage[]) {
  return reviewInstitutionFacts(pages, reviewFile(pages.flatMap(proposeInstitutionFacts).map(proposal => proposal.proposalId)));
}

describe('institutions capture register', () => {
  it('keeps the ordered roster and IEC row reference with domains unconfirmed', () => {
    expect(INSTITUTION_BODIES.map(body => body.id)).toEqual([
      'iec', 'saps', 'dpci', 'npa', 'idac', 'crime-intelligence', 'treasury', 'sars', 'siu', 'dcs',
      'ssa', 'bma', 'sahrc', 'ipid', 'nicoc', 'agsa', 'public-protector', 'jsc',
    ]);
    expect(INSTITUTION_BODIES.every(body => body.domainStatus === 'unconfirmed' && body.headTitle)).toBe(true);
    expect(resolveInstitutionBody('IEC')).toMatchObject({ existingRegisterRow: true, headTitle: 'Chairperson' });
  });

  it.each([
    ['D1', 'Investigating Directorate Against Corruption', 'IDAC (organisation)'],
    ['D2', 'Idac', 'IDAC (organisation)'],
    ['D7', 'NPA in Gauteng', 'NPA (organisation)'],
  ])('resolves the registered authority for %s', (id, surface, label) => {
    const result = resolveInstitutionBody(surface);
    expect(label).toBe(goldenCase(id)?.expected.resolve);
    expect(result).toBe(resolveInstitutionBody(label.split(' ')[0]!));
  });

  it('normalises SAPS and preserves a single IEC identity (D9, D11)', () => {
    expect(resolveInstitutionBody('Saps')?.officialName).toBe(goldenCase('D9')?.expected.resolve);
    expect(resolveInstitutionBody('SAPS')).toBe(resolveInstitutionBody('Saps'));
    expect(goldenCase('D11')?.expected.resolve).toBe('one organisation');
    expect(resolveInstitutionBody('Electoral Commission of South Africa')).toBe(resolveInstitutionBody('IEC'));
  });

  it('gates CI and PP on explicit institution context and never conflates the two', () => {
    for (const alias of ['CI', 'PP']) expect(resolveInstitutionBody(alias)).toBeNull();
    expect(resolveInstitutionBody('cI', 'South African Police Service')?.id).toBe('crime-intelligence');
    expect(resolveInstitutionBody('ci', 'Public Protector')).toBeNull();
    expect(resolveInstitutionBody('pp', 'Public Protector South Africa')?.id).toBe('public-protector');
    expect(resolveInstitutionBody('PP', 'SAPS')).toBeNull();
    expect(resolveInstitutionBody('PP', 'Chapter 9')).toBeNull();
  });

  it.each([
    ['D8', 'EMPD', 'Ekurhuleni Metropolitan Police Department'],
    ['D10', 'LPC', 'new candidate: Legal Practice Council'],
    ['E4', 'Tembisa Hospital', 'Tembisa Hospital (institution)'],
  ])('leaves %s to its own source and cohort', (id, surface, label) => {
    expect(goldenCase(id)?.expected.resolve).toBe(label);
    expect(resolveInstitutionBody(surface)).toBeNull();
  });

  it('keeps the founder-provided SAPS task team distinction (E8, E9)', () => {
    const team = resolveInstitutionBody('Madlanga Task Team');
    expect(team).toMatchObject({ id: 'saps-task-team', parent: 'saps' });
    expect(team).toBe(resolveInstitutionBody('SAPS task team set up by General Masemola'));
    expect(resolveInstitutionBody('Madlanga Commission')).toBeNull();
    expect(proposeInstitutionFacts(page('saps-task-team', 'Madlanga Task Team is part of the Madlanga Commission.'))).toEqual([]);
    const statement = page('saps-task-team', 'Madlanga Task Team is part of SAPS.');
    expect(resolveInstitutionHead({ body: 'Madlanga Task Team', asOf: verifiedOn }, acceptFixture([statement]))).toBeNull();
    expect(acceptFixture([statement])).toMatchObject([{ type: 'part of', body: 'saps-task-team', parent: 'saps' }]);
  });
});

describe('founder institution review', () => {
  it('retains the exact passage, bytes hash and stated dates for a proposed acting head', () => {
    const passage = 'The Acting Coordinator of NICOC is Stanton Example, effective 2026-11-22, until 2027-01-01.';
    const capture = page('nicoc', passage, { kind: 'appointment_notice' });
    const proposals = proposeInstitutionFacts(capture);
    expect(proposals).toMatchObject([{
      body: 'nicoc', personName: 'Stanton Example', headTitle: 'Coordinator', status: 'acting',
      effectiveDate: '2026-11-22', departureDate: '2027-01-01',
      evidence: { passage, sourceUrl: capture.sourceUrl, sourceSha256: sha256(capture.bytes) },
    }]);
    expect(resolveInstitutionHead({ body: 'NICOC', asOf: verifiedOn })).toBeNull();
    expect(resolveInstitutionHead({ body: 'NICOC', asOf: verifiedOn }, reviewInstitutionFacts([capture], reviewFile([])))).toBeNull();

    const accepted = acceptFixture([capture]);
    expect(resolveInstitutionHead({ body: 'NICOC', asOf: '2026-11-25' }, accepted)).toBeNull();
    for (const asOf of [verifiedOn, '2026-12-25']) {
      expect(resolveInstitutionHead({ body: 'NICOC', asOf }, accepted)).toMatchObject({
        personName: 'Stanton Example', status: 'acting', verification: { verifiedOn, reviewDue },
      });
    }
    for (const asOf of [reviewDue, '2026-12-31']) {
      expect(resolveInstitutionHead({ body: 'NICOC', asOf }, accepted)).toMatchObject({
        personName: 'Stanton Example', status: 'review_due', lastVerifiedStatus: 'acting',
        verification: { verifiedOn, reviewDue },
      });
    }
    expect(resolveInstitutionHead({ body: 'NICOC', asOf: '2027-01-01' }, accepted)).toBeNull();
    expect(resolveInstitutionHead({ body: 'NICOC', asOf: 'today' }, accepted)).toBeNull();
    expect(resolveInstitutionHead({ body: 'NICOC', asOf: verifiedOn }, [...accepted])).toBeNull();
  });

  it('does not infer dates, select two equally reviewed heads, or promote news', () => {
    const leadership = page('treasury', 'The Director-General of National Treasury is Riley Example.');
    const alternate = page('treasury', 'The Acting Director-General of National Treasury is Casey Example.');
    const news = { ...alternate, kind: 'news' as const, sourceUrl: 'https://example.test/story' };
    expect(proposeInstitutionFacts(leadership)).toMatchObject([{ status: 'substantive', effectiveDate: null, departureDate: null }]);
    expect(proposeInstitutionFacts(news)).toEqual([]);
    expect(() => proposeInstitutionFacts({
      ...alternate, kind: 'appointment_notice', sourceUrl: 'https://www.gov.za/news/fixture',
    })).toThrow('INVALID_CAPTURE');
    expect(resolveInstitutionHead({ body: 'Treasury', asOf: verifiedOn }, acceptFixture([leadership, news]))?.personName).toBe('Riley Example');
    const matchingNotice = { ...leadership, kind: 'appointment_notice' as const, sourceUrl: 'https://www.gov.za/documents/notices/example' };
    expect(resolveInstitutionHead({ body: 'Treasury', asOf: verifiedOn }, acceptFixture([leadership, matchingNotice]))?.personName).toBe('Riley Example');
    expect(resolveInstitutionHead({ body: 'Treasury', asOf: verifiedOn }, acceptFixture([leadership, alternate]))).toBeNull();
  });

  it('refuses unknown, tampered or duplicate review entries and changed source bytes', () => {
    const capture = page('iec', 'The Chairperson of IEC is Taylor Example.');
    const id = proposeInstitutionFacts(capture)[0]!.proposalId;
    const receipt = reviewFile([id]);
    expect(() => reviewInstitutionFacts([], receipt)).toThrow('UNKNOWN_PROPOSAL');
    expect(() => reviewInstitutionFacts([capture], reviewFile([id, id]))).toThrow('DUPLICATE_REVIEW');
    expect(() => reviewInstitutionFacts([capture], {
      ...receipt, accepted: [{ ...receipt.accepted[0], reviewed_by: 'editor' }],
    })).toThrow('INVALID_REVIEW');
    expect(() => reviewInstitutionFacts([capture], {
      ...receipt, accepted: [{ ...receipt.accepted[0], reviewed_at: '2026-11-24' }],
    })).toThrow('INVALID_REVIEW');
    expect(() => reviewInstitutionFacts([{ ...capture, bytes: Buffer.from('tampered') }], receipt)).toThrow('INVALID_CAPTURE');
    expect(() => reviewInstitutionFacts([{ ...capture, status: 404 }], receipt)).toThrow('INVALID_CAPTURE');
    const replaced = page('iec', 'The Chairperson of IEC is Morgan Example.');
    expect(() => reviewInstitutionFacts([replaced], receipt)).toThrow('UNKNOWN_PROPOSAL');
  });

  it('requires a body page or matched statute for an explicit part-of statement', () => {
    const direct = page('dpci', 'DPCI is part of SAPS.');
    const statute = page('idac', 'IDAC forms part of NPA.', {
      kind: 'statute', sourceUrl: 'https://www.gov.za/documents/acts/synthetic-example',
    });
    const appointment = { ...direct, kind: 'appointment_notice' as const };
    const news = { ...direct, kind: 'news' as const };
    const coMention = page('dpci', 'Hawks and SAPS attended a briefing together.');
    const wrongAuthority = { ...direct, sourceUrl: 'https://www.npa.gov.za/dpci' };
    const falseStatute = { ...statute, sourceUrl: 'https://www.gov.za/news/fixture' };
    expect(proposeInstitutionFacts(appointment)).toEqual([]);
    expect(proposeInstitutionFacts(news)).toEqual([]);
    expect(proposeInstitutionFacts(coMention)).toEqual([]);
    expect(() => proposeInstitutionFacts(wrongAuthority)).toThrow('INVALID_CAPTURE');
    expect(() => proposeInstitutionFacts(falseStatute)).toThrow('INVALID_CAPTURE');
    expect(acceptFixture([direct, statute])).toMatchObject([
      { type: 'part of', body: 'dpci', parent: 'saps', evidence: { kind: 'body_page' } },
      { type: 'part of', body: 'idac', parent: 'npa', evidence: { kind: 'statute' } },
    ]);
  });

  it('keeps an ended IDAC relationship as history (H2, R9)', () => {
    const subject = goldenCase('H2')?.expected.resolve;
    expect(subject).toBe('Andrea Johnson');
    const capture = page('idac', 'The Head of IDAC is ' + subject + ', effective 2025-01-01, until 2026-10-01.');
    const accepted = acceptFixture([capture]);
    expect(accepted).toMatchObject([{
      type: goldenCase('R9')?.expected.type, body: 'idac', personName: subject, departureDate: '2026-10-01',
    }]);
    expect(goldenCase('R9')?.expected.ended).toBe(true);
    expect(resolveInstitutionHead({ body: 'Idac', asOf: verifiedOn }, accepted)).toBeNull();
  });

  it('binds the Crime Intelligence head to the full name and SAPS context (A5)', () => {
    const subject = goldenCase('A5')?.expected.resolve;
    expect(subject).toBe('Dumisani Khumalo');
    const capture = page('crime-intelligence', 'The Divisional Commissioner of SAPS Crime Intelligence is ' + subject + '.');
    const accepted = acceptFixture([capture]);
    expect(resolveInstitutionHead({ body: 'CI', asOf: verifiedOn }, accepted)).toBeNull();
    expect(resolveInstitutionHead({ body: 'CI', context: 'SAPS', asOf: verifiedOn }, accepted)).toMatchObject({
      personName: subject, body: 'crime-intelligence', headTitle: 'Divisional Commissioner',
    });
    expect(resolveInstitutionHead({ body: 'SAPS', asOf: verifiedOn }, accepted)).toBeNull();
  });
});
