import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import golden from '../docs/phase-3/entity-intelligence/golden-set/cases-v1.json';
import approved from './fixtures/cabinet-connector/accepted-example.json';
import { CABINET_DIRECTORY_URL, CabinetDirectoryError, linkCabinetToParliament, parseCabinetDirectory, resolveDatedCabinetOffice } from '../lib/entities/connectors/cabinet';
import type { AppointmentRecord } from '../lib/entities/connectors/official-appointments';
import { parseParliamentDirectory } from '../lib/entities/connectors/parliament';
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
    ['tier B', tamper({ tier: 'B' }), roster, 'REVIEW_FILE_INVALID'],
    ['duplicate reviewed row', { ...approved, accepted: [...approved.accepted, ...approved.accepted] }, roster, 'REVIEW_DUPLICATE_CLAIM'],
    ['another reviewed row claims the ID', { ...approved, accepted: [...approved.accepted, { ...approved.accepted[0], row: 25, roster_name: 'J. Bloom' }] },
      [...roster, { ...roster[0], row: 25, name: 'J. Bloom' }], 'REVIEW_DUPLICATE_CLAIM'],
    ['exact row claims the ID', approved, [...roster, { ...roster[0], row: 25, name: 'Jack Brian Bloom' }], 'REVIEW_DUPLICATE_CLAIM'],
  ] as const)('refuses %s without returning any assignments', (_, input, rows, code) => {
    const replay = () => reconcileParliamentRoster(rows, members, input);
    expect(replay).toThrow(ReviewedParliamentMatchError);
    expect(replay).toThrow(code);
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

  it('uses the dated acting appointment and keeps the former Police Minister in his own period (C3–C5)', () => {
    const former = term('Senzo Mchunu', '5861', 'Minister of Police', '2026-01-01', '2026-04-01');
    const acting = term('Firoz Cachalia', null, 'Acting Minister of Police', '2026-04-01', '2026-12-01');
    const police = { office: 'minister' as const, portfolio: 'Police' };
    expect(resolveDatedCabinetOffice([former, acting], { ...police, acting: true, date: '2026-05-01' })?.personName).toBe(expected('C3'));
    expect(resolveDatedCabinetOffice([former, acting], { ...police, date: '2026-03-01' })?.personName).toBe(expected('C4'));
    expect(resolveDatedCabinetOffice([former, acting], { ...police, date: '2026-05-01' })?.personName).toBe(expected('C5'));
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
