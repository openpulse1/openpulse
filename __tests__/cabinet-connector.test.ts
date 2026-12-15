import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import golden from '../docs/phase-3/entity-intelligence/golden-set/cases-v1.json';
import approved from './fixtures/cabinet-connector/accepted-example.json';
import policeGolden from './fixtures/cabinet-connector/police-office-golden.json';
import { CABINET_DIRECTORY_URL, CabinetDirectoryError, linkCabinetToParliament, parseCabinetDirectory, resolveDatedCabinetOffice } from '../lib/entities/connectors/cabinet';
import type { AppointmentRecord } from '../lib/entities/connectors/official-appointments';
import { parseParliamentDirectory } from '../lib/entities/connectors/parliament';
import { POLICE_OFFICE_REVIEW, resolveCurrentPoliceOffice } from '../lib/entities/connectors/police-office';
import { reconcileParliamentRoster, ReviewedParliamentMatchError } from '../lib/entities/connectors/parliament-roster';

const read = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8');
const raw = read('cabinet-connector/directory.html');
const at = '2026-11-25T01:04:00Z';
const members = [...parseParliamentDirectory(read('parliament-connector/directory.html')),
  { id: 9728, full_name: 'Jack Brian Bloom', party: 'DA', province: '', national: 1 as const },
  { id: 5407, full_name: 'Maropene Lydia Ramokgopa', party: 'ANC', province: '', national: 1 as const }];
const roster = [
  { row: 22, name: 'Jack Bloom', party: 'Democratic Alliance (DA)', house: 'National Assembly' },
  { row: 23, name: 'Siviwe Gwarube', party: 'Democratic Alliance (DA)', house: 'National Assembly' },
];

describe('founder-reviewed Parliament matches', () => {
  const tamper = (patch: Partial<(typeof approved.accepted)[number]>) => ({
    ...approved, accepted: [{ ...approved.accepted[0], ...patch }],
  });

  it('accepts the tier A file format and preserves the exact and reviewed methods', () => {
    const result = reconcileParliamentRoster(roster, members, approved);
    expect(result.matched.map(entry => [entry.matchType, entry.directory.authorityId])).toEqual([['reviewed', '9728'], ['exact', '5732']]);
    expect(result.matched[0]).toMatchObject({ review: approved.accepted[0] });
    expect(reconcileParliamentRoster(roster, members).unmatched.map(entry => entry.roster.name)).toEqual(['Jack Bloom']);
  });

  it.each([
    ['unknown ID', tamper({ authority_id: '999999' }), roster, 'REVIEW_UNKNOWN_ID'],
    ['changed existing ID', tamper({ authority_id: '5732' }), roster, 'REVIEW_NAME_CONFLICT'],
    ['wrong party', approved, [{ ...roster[0], party: 'ANC' }, roster[1]], 'REVIEW_PARTY_CONFLICT'],
    ['missing rationale', tamper({ rationale: '' }), roster, 'REVIEW_FILE_INVALID'],
    ['tier C', tamper({ tier: 'C' }), roster, 'REVIEW_FILE_INVALID'],
    ['duplicate reviewed row', { ...approved, accepted: [...approved.accepted, ...approved.accepted] }, roster, 'REVIEW_DUPLICATE_CLAIM'],
    ['another reviewed row claims the ID', { ...approved, accepted: [...approved.accepted, { ...approved.accepted[0], row: 25, roster_name: 'J. Bloom' }] },
      [...roster, { ...roster[0], row: 25, name: 'J. Bloom' }], 'REVIEW_DUPLICATE_CLAIM'],
    ['exact row claims the ID', approved, [...roster, { ...roster[0], row: 25, name: 'Jack Brian Bloom' }], 'REVIEW_DUPLICATE_CLAIM'],
  ] as const)('refuses %s without returning any assignments', (scenario, input, rows, code) => {
    const inputs = scenario === 'tier C' ? [input] : [input, {
      ...input, accepted: input.accepted.map(entry => ({ ...entry, tier: 'B' })),
    }];
    for (const candidate of inputs) {
      const replay = () => reconcileParliamentRoster(rows, members, candidate);
      expect(replay).toThrow(ReviewedParliamentMatchError);
      expect(replay).toThrow(code);
    }
  });

  it('keeps tier A and B receipts distinct across files and refuses overlapping claims', () => {
    const ramokgopa = { ...roster[0], row: 319, name: 'Kgosientsho Ramokgopa', party: 'ANC' };
    const acceptedB = tamper({
      row: 319, roster_name: ramokgopa.name, authority_id: '5403',
      official_name: 'Kgosientso David Ramokgopa', tier: 'B',
    });
    const rows = [...roster, ramokgopa];
    const reconciled = reconcileParliamentRoster(rows, members, [approved, acceptedB]);
    expect(reconciled.matched.map(entry => [entry.directory.authorityId, entry.matchType === 'reviewed' ? entry.review.tier : undefined]))
      .toEqual([['9728', 'A'], ['5732', undefined], ['5403', 'B']]);
    const secondClaim = tamper({ tier: 'B' });
    expect(() => reconcileParliamentRoster(rows, members, [approved, secondClaim])).toThrow('REVIEW_DUPLICATE_CLAIM');

    const { records } = parseCabinetDirectory(raw, CABINET_DIRECTORY_URL, at);
    const linked = linkCabinetToParliament(records, members, reconciled);
    expect(linked.find(record => record.name === 'Kgosientsho Ramokgopa')).toMatchObject({
      parliamentAuthorityId: '5403', matchType: 'reviewed',
    });
    expect(members.find(member => member.id === 5407)?.full_name).toBe('Maropene Lydia Ramokgopa');
  });
});

describe('official Cabinet directory', () => {
  it('parses distinct executive sections, observed names and stated portfolios', () => {
    const { records } = parseCabinetDirectory(raw, CABINET_DIRECTORY_URL, at);
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Paul Shipokosa Mashatile', office: 'deputy_president', portfolio: null }),
      expect.objectContaining({ name: 'Firoz Cachalia', office: 'minister', portfolio: 'Police' }),
      expect.objectContaining({ name: 'Gayton McKenzie', office: 'minister', portfolio: 'Sport, Arts and Culture' }),
      expect.objectContaining({ name: 'Alexandra Lilian Amelia Abrahams', office: 'deputy_minister', portfolio: 'Electricity and Energy' }),
      expect.objectContaining({ name: 'Senzo Mchunu', office: null, issue: 'PORTFOLIO_MISSING' }),
      expect.objectContaining({ name: 'Jack Bloom', office: null, portfolio: 'Water and Sanitation', issue: 'OFFICE_CONFLICT' }),
    ]));
    expect(records.every(record => record.effectiveDate === null && record.departureDate === null)).toBe(true);
  });

  it.each([
    raw.replace('government-leaders', 'all-leaders'),
    raw.replace('Deputy Ministers</h3>', 'Officials</h3>'),
    raw.replace('views-row', 'new-layout'),
    raw.replace('Siviwe , Ms', 'Siviwe'),
    raw.replace('Basic Education [ Ministry of ]', '<time datetime="2026-01-02">2 January 2026</time>'),
  ])('refuses an unsupported layout', changed => {
    expect(() => parseCabinetDirectory(changed, CABINET_DIRECTORY_URL, at)).toThrow(CabinetDirectoryError);
    expect(() => parseCabinetDirectory(changed, CABINET_DIRECTORY_URL, at)).toThrow('CABINET_LAYOUT_CHANGED');
  });

  it('links by an exact name or an approved variant and keeps the same ID after an office move', () => {
    const { records } = parseCabinetDirectory(raw, CABINET_DIRECTORY_URL, at);
    const reconciliation = reconcileParliamentRoster(roster, members, approved);
    const gayton = records.find(record => record.name === 'Gayton McKenzie');
    if (gayton?.office !== 'minister') throw new Error('Expected the captured minister record');
    const linked = linkCabinetToParliament([...records, { ...gayton, portfolio: 'Another portfolio', profileUrl: CABINET_DIRECTORY_URL }], members, reconciliation);
    expect(linked.filter(record => record.name === 'Gayton McKenzie').map(record => record.parliamentAuthorityId)).toEqual(['5867', '5867']);
    expect(linked.find(record => record.name === 'Jack Bloom')).toMatchObject({ parliamentAuthorityId: '9728', matchType: 'reviewed' });
    expect(linked.find(record => record.name === 'Kgosientsho Ramokgopa')).toMatchObject({ parliamentAuthorityId: null, gap: 'NO_EXACT_OR_REVIEWED_NAME' });
    const ambiguous = linkCabinetToParliament(records, [...members, { ...members[0], id: 1, full_name: 'Jack Bloom' }], reconciliation);
    expect(ambiguous.find(record => record.name === 'Jack Bloom')).toMatchObject({ parliamentAuthorityId: null, gap: 'AMBIGUOUS_NAME' });
  });
});

// Synthetic bounded intervals test the rule. The current directory supplies no such dates.
function term(personName: string, parliamentAuthorityId: string | null, position: string, start: string, end: string): AppointmentRecord {
  return {
    sourceUrl: CABINET_DIRECTORY_URL, sourceSha256: '0'.repeat(64), sourceText: `${personName}, ${position}, ${start} to ${end}`,
    personName, parliamentAuthorityId, identityEvidence: 'fixture',
    position, positionType: position === 'Deputy President' ? 'deputy_president' : 'minister',
    announcementDate: null, announcementDateEvidence: null,
    effectiveDate: start, effectiveDateEvidence: start, departureDate: end, departureDateEvidence: end, deferralReason: null,
  };
}

describe('dated Cabinet office attribution', () => {
  const expected = (id: string) => golden.cases.find(entry => entry.id === id)?.expected.resolve;
  const power = term('Kgosientsho Ramokgopa', '5403', 'Minister of Electricity and Energy', '2026-01-01', '2026-06-01');
  const planning = term('Maropene Ramokgopa', '5407', 'Minister of Planning, Monitoring and Evaluation', '2026-01-01', '2026-12-01');
  const surname = { office: 'minister' as const, surname: 'Ramokgopa' };

  it('requires both stated term dates and discriminating office evidence for A9', () => {
    expect(resolveDatedCabinetOffice([power, planning], surname)).toBeNull();
    expect(resolveDatedCabinetOffice([power, planning], { ...surname, date: '2026-03-01' })).toBeNull();
    const energy = { ...surname, portfolio: 'Electricity and Energy', date: '2026-03-01' };
    const result = resolveDatedCabinetOffice([power, planning], energy);
    expect(result?.personName).toBe(expected('A9'));
    expect(result?.parliamentAuthorityId).toBe('5403');
    expect(resolveDatedCabinetOffice([{ ...power, departureDate: null }, planning], energy)).toBeNull();
    expect(resolveDatedCabinetOffice([power], { ...energy, date: '2026-06-01' })).toBeNull();
    expect(resolveDatedCabinetOffice([power, planning], { ...energy, portfolio: 'Planning, Monitoring and Evaluation' })?.parliamentAuthorityId).toBe('5407');
  });

  it('requires the stated office for C10 and C13', () => {
    const president = term('Paul Mashatile', null, 'Deputy President', '2026-01-01', '2026-12-01');
    const sport = term('Gayton McKenzie', '5867', 'Minister of Sport, Arts and Culture', '2026-01-01', '2026-12-01');
    const date = '2026-03-01';
    expect(resolveDatedCabinetOffice([president, sport], { date, office: 'deputy_president' })?.personName).toBe(expected('C10'));
    expect(resolveDatedCabinetOffice([president, sport], { date, office: 'minister', portfolio: 'Sport, Arts and Culture' })?.personName).toBe(expected('C13'));
    expect(resolveDatedCabinetOffice([president, sport], { date, office: 'minister', portfolio: 'Finance' })).toBeNull();
  });
});


describe('founder-verified current Police office (C3–C5)', () => {
  const asOf = '2026-11-25';
  const reviewDue = '2027-01-07';
  const { C3, C4, C5 } = policeGolden.cases;
  const verification = { kind: 'founder_verified', reviewedBy: 'founder', verifiedOn: asOf, reverifiedOn: '2026-12-08', reviewDue };

  it('records the acting minister and keeps the verification separate from the gov.za listing (C3)', () => {
    const { records } = parseCabinetDirectory(raw, CABINET_DIRECTORY_URL, at);
    const listed = records.find(record => record.name === C3.resolve);
    expect(listed).toMatchObject({ office: 'minister', portfolio: 'Police', effectiveDate: null });
    expect(listed).not.toHaveProperty('status');
    expect(POLICE_OFFICE_REVIEW).toMatchObject(verification);
    const fact = resolveCurrentPoliceOffice({ asOf, personName: C3.resolve });
    expect(fact).toMatchObject({ personName: C3.resolve, status: 'acting', departureDate: null });
    expect(C3.facts.map(office => office.toLowerCase())).toContain(fact?.office.toLowerCase());
    expect(fact?.office).not.toBe('Minister of Police');
  });

  it('preserves the named minister as suspended despite the article wording (C4)', () => {
    const { records } = parseCabinetDirectory(raw, CABINET_DIRECTORY_URL, at);
    expect(records.find(record => record.name === C4.resolve)).toMatchObject({ office: null, portfolio: null });
    const fact = resolveCurrentPoliceOffice({ asOf, personName: C4.resolve });
    expect(fact).toMatchObject({
      personName: C4.resolve, parliamentAuthorityId: '5861', effectiveDate: null, departureDate: null,
      supportingDocument: {
        publisher: 'Parliament of the Republic of South Africa', publicationDate: '2026-12-09',
        url: 'https://www.parliament.gov.za/news/ad-hoc-committee-receives-legal-input-following-minister-mchunus-response-findings',
        locator: 'Parliament news statement of 9 December 2026, paragraph 2',
        passage: 'The Minister is currently suspended and on special leave.',
      },
    });
    const officeWithStatus = `${fact?.office}, ${fact?.status}`;
    expect(C4.facts.map(office => office.split(' (')[0])).toContain(officeWithStatus);
    expect(C4.not_facts.map(office => office.split(' (')[0])).not.toContain(fact?.office);
    expect(officeWithStatus).not.toBe('Minister of Police');
  });

  it('does not resolve an office before the verification date, including by name', () => {
    const before = '2026-11-24';
    expect(resolveCurrentPoliceOffice({ asOf: before })).toBeNull();
    expect(resolveCurrentPoliceOffice({ asOf: before, personName: C3.resolve })).toBeNull();
    expect(resolveCurrentPoliceOffice({ asOf: before, personName: C4.resolve })).toBeNull();
  });

  it.each([asOf, '2026-12-25', '2027-01-06'])('returns current verified facts on %s (C5)', date => {
    const generic = resolveCurrentPoliceOffice({ asOf: date });
    expect(generic).toMatchObject({
      personName: C5.resolve, status: 'acting', parliamentAuthorityId: null, verification,
    });
    expect(C5.facts.map(office => office.toLowerCase())).toContain(generic?.office.toLowerCase());
    expect(C5.not).not.toContain(generic?.personName);
    expect(resolveCurrentPoliceOffice({ asOf: date, personName: C3.resolve })).toEqual(generic);
    expect(resolveCurrentPoliceOffice({ asOf: date, personName: C4.resolve })).toMatchObject({
      personName: C4.resolve, status: 'suspended', parliamentAuthorityId: '5861', verification,
    });
    expect(resolveCurrentPoliceOffice({ asOf: date, personName: 'Mchunu' })).toBeNull();
  });

  it.each([reviewDue, '2027-01-08'])('returns the last verified facts marked review_due on %s', date => {
    const generic = resolveCurrentPoliceOffice({ asOf: date });
    expect(generic).toMatchObject({
      personName: C5.resolve, status: 'review_due', lastVerifiedStatus: 'acting', verification,
    });
    expect(resolveCurrentPoliceOffice({ asOf: date, personName: C3.resolve })).toEqual(generic);
    expect(resolveCurrentPoliceOffice({ asOf: date, personName: C4.resolve })).toMatchObject({
      personName: C4.resolve, status: 'review_due', lastVerifiedStatus: 'suspended',
      parliamentAuthorityId: '5861', verification,
    });
    expect(resolveCurrentPoliceOffice({ asOf: date, personName: 'Mchunu' })).toBeNull();
  });

  it.each(['today', '2026-11-31'])('rejects an invalid as-of date (%s)', date => {
    expect(resolveCurrentPoliceOffice({ asOf: date })).toBeNull();
  });
});
