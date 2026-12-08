import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import golden from '../docs/phase-3/entity-intelligence/golden-set/cases-v1.json';
import { INSTITUTION_BODIES, resolveInstitutionBody } from '../lib/entities/connectors/institutions';
import { InstitutionReviewError, proposeInstitutionFacts, resolveInstitutionHead, reviewInstitutionFacts, type InstitutionPage } from '../lib/entities/connectors/institution-heads';
import { stableJson } from '../lib/entities/discovery';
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

  it.each([
    'https://www.gov.za/news/media-statements/fixture',
    'https://www.thepresidency.gov.za/news/fixture',
    'https://www.thepresidency.gov.za/media-statements/fixture',
  ])('accepts appointment source %s but cannot relabel it as a body page', sourceUrl => {
    const notice = page('iec', 'The Chairperson of IEC is Taylor Example.', { kind: 'appointment_notice', sourceUrl });
    expect(proposeInstitutionFacts(notice)).toMatchObject([{ personName: 'Taylor Example', evidence: { sourceUrl } }]);
    expect(() => proposeInstitutionFacts({ ...notice, kind: 'body_page' })).toThrow('INVALID_CAPTURE');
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

  it('accepts a body page on the bare domain of its registered www host but no other host', () => {
    const passage = 'The Chairperson of SAHRC is Thandiwe Example.';
    const bare = page('sahrc', passage, { sourceUrl: 'https://sahrc.org.za/fixture-leadership' });
    expect(proposeInstitutionFacts(bare)).toEqual([
      expect.objectContaining({ body: 'sahrc', personName: 'Thandiwe Example', headTitle: 'Chairperson' }),
    ]);
    for (const sourceUrl of ['https://evil-sahrc.org.za/x', 'https://sahrc.org.za.evil.test/x', 'https://m.sahrc.org.za/x']) {
      expect(() => proposeInstitutionFacts(page('sahrc', passage, { sourceUrl }))).toThrow('INVALID_CAPTURE');
    }
  });

  it('accepts a founder attestation without a page and lets it outrank pages only when marked to', () => {
    const capture = page('saps', 'The National Commissioner of SAPS is Pagey Example.');
    const pageReceipt = proposeInstitutionFacts(capture).map(proposal => ({
      proposal_id: proposal.proposalId, reviewed_by: 'founder', reviewed_at: '2026-12-09', rationale: 'Later page review',
    }));
    const attestation = {
      reviewed_by: 'founder', reviewed_at: '2026-12-08', rationale: 'Founder authority: current National Commissioner.',
      attestation: {
        body: 'saps', type: 'holds office in', personName: 'Fannie Masemola', headTitle: 'National Commissioner',
        status: 'substantive', overridesPageEvidence: true,
      },
    };
    const facts = reviewInstitutionFacts([capture], { version: 'institution-reviewed-facts-v1', accepted: [...pageReceipt, attestation] });
    expect(resolveInstitutionHead({ body: 'SAPS', asOf: '2026-12-10' }, facts)).toMatchObject({
      personName: 'Fannie Masemola', status: 'substantive',
      evidence: { kind: 'founder_attestation', attestedOn: '2026-12-08' },
    });
    expect(resolveInstitutionHead({ body: 'SAPS', asOf: '2026-12-07' }, facts)).toBeNull();
    expect(resolveInstitutionHead({ body: 'SAPS', asOf: '2027-01-07' }, facts)).toMatchObject({ status: 'review_due', lastVerifiedStatus: 'substantive' });
    const only = reviewInstitutionFacts([], { version: 'institution-reviewed-facts-v1', accepted: [attestation] });
    expect(only).toHaveLength(1);
    const ordinary = { ...attestation, attestation: { ...attestation.attestation, overridesPageEvidence: false } };
    const dated = reviewInstitutionFacts([capture], { version: 'institution-reviewed-facts-v1', accepted: [...pageReceipt, ordinary] });
    expect(resolveInstitutionHead({ body: 'SAPS', asOf: '2026-12-10' }, dated)).toMatchObject({ personName: 'Pagey Example' });
    const unmarked: Record<string, unknown> = { ...attestation.attestation };
    delete unmarked.overridesPageEvidence;
    expect(() => reviewInstitutionFacts([], { version: 'institution-reviewed-facts-v1', accepted: [{ ...attestation, attestation: unmarked }] }))
      .toThrow('INVALID_REVIEW');
  });

  it('refuses an attestation with the wrong title, a single name or a future effective date', () => {
    const base = { reviewed_by: 'founder', reviewed_at: '2026-12-08', rationale: 'Founder authority.' };
    const claim = {
      body: 'saps', type: 'holds office in', personName: 'Fannie Masemola', headTitle: 'National Commissioner',
      status: 'substantive', overridesPageEvidence: false,
    };
    for (const attestation of [
      { ...claim, headTitle: 'Minister' }, { ...claim, personName: 'Masemola' }, { ...claim, effectiveDate: '2026-12-09' },
    ]) {
      expect(() => reviewInstitutionFacts([], { version: 'institution-reviewed-facts-v1', accepted: [{ ...base, attestation }] }))
        .toThrow('PASSAGE_FACT_MISMATCH');
    }
  });

  it('accepts a Justice Ministry statement as an appointment notice but no other Justice path', () => {
    const passage = 'The Acting Head of IDAC is Ntuthuzelo Vanara.';
    const notice = page('idac', passage, { kind: 'appointment_notice', sourceUrl: 'https://www.justice.gov.za/m_statements/2026/fixture.html' });
    expect(proposeInstitutionFacts(notice)).toEqual([expect.objectContaining({ personName: 'Ntuthuzelo Vanara', status: 'acting' })]);
    expect(() => proposeInstitutionFacts({ ...notice, sourceUrl: 'https://www.justice.gov.za/legislation/fixture.html' }))
      .toThrow('INVALID_CAPTURE');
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

describe('founder-reviewed passage proposals', () => {
  // A synthetic leadership page using a realistic profile card layout.
  const bytes = readFileSync(new URL('./fixtures/institution-heads/leadership-card.html', import.meta.url));
  const capture: InstitutionPage = {
    ...page('treasury', ''), bytes, sourceSha256: sha256(bytes),
  };
  const founder = { reviewed_by: 'founder', reviewed_at: verifiedOn, rationale: 'Visible profile card fixture' };
  const passage = 'Taylor Example\n  Acting Director-General\nEffective from 26 November 2026 Term ends 1 January 2027';
  const proposal = {
    body: 'treasury', type: 'holds office in', personName: 'Taylor Example', headTitle: 'Director-General',
    status: 'acting', effectiveDate: '2026-11-26', departureDate: '2027-01-01',
    sourceSha256: capture.sourceSha256, passage,
  };
  const review = (facts: Array<typeof proposal | Record<string, unknown>>) => ({
    ...reviewFile([]), accepted: facts.map(proposal => ({ ...founder, proposal })),
  });

  it('accepts a visible profile card the sentence parser cannot use and hashes the unchanged passage', () => {
    expect(proposeInstitutionFacts(capture)).toEqual([]);
    const accepted = reviewInstitutionFacts([capture], review([proposal]));
    const { verification, proposalId, ...record } = accepted[0]!;
    expect(proposalId).toBe(sha256(stableJson(record)));
    expect(verification).toMatchObject({ verifiedOn, reviewDue });
    expect(resolveInstitutionHead({ body: 'Treasury', asOf: verifiedOn }, accepted)).toMatchObject({
      personName: 'Taylor Example', status: 'acting', effectiveDate: '2026-11-26', departureDate: '2027-01-01',
      evidence: { passage, sourceSha256: capture.sourceSha256 },
    });
  });

  it('accepts a registered title alias without inferring dates', () => {
    const source = page('npa', 'Acting NDPP Taylor Example.');
    const accepted = reviewInstitutionFacts([source], review([{
      body: 'npa', type: proposal.type, personName: proposal.personName, headTitle: 'NDPP',
      status: 'acting', sourceSha256: source.sourceSha256, passage: 'Acting NDPP Taylor Example.',
    }]));
    expect(accepted).toMatchObject([{
      headTitle: 'National Director of Public Prosecutions', effectiveDate: null, departureDate: null,
    }]);
  });

  it.each([
    [{ sourceSha256: '0'.repeat(64) }, 'UNKNOWN_SOURCE_SHA256'],
    [{ passage: undefined }, 'PASSAGE_NOT_FOUND'],
    [{ passage: 'Taylor Example is appointed.' }, 'PASSAGE_NOT_FOUND'],
    [{ passage: 'Acting Director-General Taylor Example starts on 26 November 2026.' }, 'PASSAGE_NOT_FOUND'],
    [{ passage: 'Riley Hidden — Director-General 2026-11-26' }, 'PASSAGE_NOT_FOUND'],
    [{ passage: 'Morgan Hidden — Director-General 2026-11-26' }, 'PASSAGE_NOT_FOUND'],
    [{ passage: 'Casey Hidden — Director-General 2026-11-26' }, 'PASSAGE_NOT_FOUND'],
    [{ passage: 'Alex Hidden — Director-General 2026-11-26' }, 'PASSAGE_NOT_FOUND'],
    [{ personName: 'Taylor Examp' }, 'PASSAGE_FACT_MISMATCH'],
    [{ headTitle: 'Commissioner' }, 'PASSAGE_FACT_MISMATCH'],
    [{ passage: 'Taylor Example', effectiveDate: null, departureDate: null }, 'PASSAGE_FACT_MISMATCH'],
    [{ status: 'substantive' }, 'PASSAGE_FACT_MISMATCH'],
    [{ effectiveDate: '2026-11-25' }, 'PASSAGE_FACT_MISMATCH'],
    [{ departureDate: '2027-01-02' }, 'PASSAGE_FACT_MISMATCH'],
    [{ effectiveDate: '2027-01-01', departureDate: '2026-11-26' }, 'PASSAGE_FACT_MISMATCH'],
    [{ body: 'npa' }, 'PASSAGE_FACT_MISMATCH'],
  ])('refuses an unsupported reviewed claim (%j)', (patch, code) => {
    const accept = () => reviewInstitutionFacts([capture], review([{ ...proposal, ...patch }]));
    expect(accept).toThrow(InstitutionReviewError);
    expect(accept).toThrow(code);
  });

  it('keeps proposal IDs compatible with sentence receipts and refuses duplicate acceptance', () => {
    const source = page('treasury', 'The Director-General of National Treasury is Taylor Example.');
    const parsed = proposeInstitutionFacts(source)[0]!;
    const claim = {
      ...proposal, effectiveDate: null, departureDate: null, status: 'substantive',
      sourceSha256: source.sourceSha256, passage: 'passage' in parsed.evidence ? parsed.evidence.passage : '',
    };
    const annotated = review([claim]);
    expect(reviewInstitutionFacts([source], annotated)[0]?.proposalId).toBe(parsed.proposalId);
    expect(() => reviewInstitutionFacts([source], {
      ...annotated, accepted: [...annotated.accepted, { ...founder, proposal_id: parsed.proposalId }],
    })).toThrow('DUPLICATE_REVIEW');
  });
});
