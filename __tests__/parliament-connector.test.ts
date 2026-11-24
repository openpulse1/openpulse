import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import cases from '../docs/phase-3/entity-intelligence/golden-set/cases-v1.json';
import { sha256 } from '../lib/entities/discovery';
import { PARLIAMENT_POLICY, parseParliamentDirectory } from '../lib/entities/connectors/parliament';
import { parseParliamentMemberPage, ParliamentMemberPageError } from '../lib/entities/connectors/parliament-member';
import { reconcileParliamentRoster, type ParliamentRosterRow } from '../lib/entities/connectors/parliament-roster';

const fixture = (file: string) => readFileSync(new URL(`./fixtures/parliament-connector/${file}`, import.meta.url), 'utf8');
const directory = parseParliamentDirectory(fixture('directory.html'));
const capturedAt = '2026-11-24T23:27:00Z';
const profileUrl = (id: number) => `${PARLIAMENT_POLICY.origin}/person-details/${id}`;
const assembly = 'National Assembly';
const member = (id: number) => directory.find(row => row.id === id)!;
const parseProfile = (raw: string, id: number, url = profileUrl(id)) =>
  parseParliamentMemberPage(raw, url, capturedAt, member(id));

describe('retained Parliament member pages', () => {
  it.each([
    [5403, 'Kgosientso David Ramokgopa', assembly, 'African National Congress', 0],
    [5674, 'Jeanne Marguerite Adriaanse', 'National Council of Provinces', 'Democratic Alliance', 5],
    [5732, 'Siviwe Gwarube', assembly, 'Democratic Alliance', 0],
    [5867, 'Gayton McKenzie', assembly, 'Patriotic Alliance', 0],
    [5878, 'Juliet Queen Khumalo', assembly, 'African National Congress', 2],
    [6067, 'Zelna Saira Abader', assembly, 'uMkhonto weSizwe', 2],
  ] as const)('parses profile %d with stated party and house', (id, name, house, party, count) => {
    const raw = fixture(`member-${id}.html`);
    const result = parseProfile(raw, id);
    expect(result).toMatchObject({ authorityId: String(id), name, house, party, sourceSha256: sha256(raw),
      province: null, list: null, constituency: null, dates: { swornIn: null, termStart: null, termEnd: null } });
    expect(result.committees).toHaveLength(count);
    expect(directory.find(member => member.id === id)?.full_name).toBe(name);
    if (id === 5674) expect(result.committees[0]).toEqual({
      name: 'Select Committee on Education, Sciences and Creative Industries',
      url: `${PARLIAMENT_POLICY.origin}/committee-details/293`,
    });
  });

  it('rejects malformed or changed profile layouts and URLs with typed errors', () => {
    const raw = fixture('member-5674.html');
    for (const changed of [
      raw.replace('member-info', 'profile-info'),
      raw.replace('Party:', 'Affiliation:'),
      raw.replace('<h3>Member', '<section><h3>Member').replace(/<\/div>\s*$/u, '</section></div>'),
      raw.replace('Member of the following committees', 'Other roles'),
      raw.replace('National Council of Provinces</span>', 'Upper House</span>'),
    ]) {
      expect(() => parseProfile(changed, 5674)).toThrow(ParliamentMemberPageError);
      expect(() => parseProfile(changed, 5674)).toThrow('MEMBER_LAYOUT_CHANGED');
    }
    expect(() => parseProfile(raw, 5674, profileUrl(5674) + '?id=5867')).toThrow('INVALID_MEMBER_CAPTURE');
  });

  it('refuses mismatched official URLs and names', () => {
    expect(() => parseProfile(fixture('member-5674.html'), 5674, profileUrl(5867))).toThrow('MEMBER_IDENTITY_MISMATCH');
    expect(() => parseProfile(fixture('member-5867.html'), 5674)).toThrow('MEMBER_IDENTITY_MISMATCH');
  });

  it('reads explicitly labelled fields and refuses invalid dates', () => {
    const raw = fixture('member-5674.html');
    const labels = {
      'Province:': 'North West', 'Constituency:': 'Stated constituency', 'List:': 'Stated list',
      'Date sworn in:': '25 June 2024', 'Term start:': '2024-06-25', 'Term end:': '2026-11-24',
    };
    const extra = Object.entries(labels).map(([label, value]) => `<span class="dark-gold">${label}</span><span class="green">${value}</span>`).join('');
    const extended = raw.replace('<h2>', extra + '<h2>');
    expect(parseProfile(extended, 5674)).toMatchObject({
      province: 'North West', constituency: 'Stated constituency', list: 'Stated list',
      dates: { swornIn: '25 June 2024', termStart: '2024-06-25', termEnd: '2026-11-24' },
    });
    expect(() => parseProfile(extended.replace('2024-06-25', '2024-02-30'), 5674))
      .toThrow('MEMBER_LAYOUT_CHANGED');
  });

  it('projects only the allowed fields even when the source includes a contact section', () => {
    const raw = fixture('member-5674.html').replace('<h2>',
      '<div><h4>CONTACT DETAILS</h4><a href="mailto:fixture@example.invalid">fixture@example.invalid</a><span>000 000 0000</span></div><h2>');
    const result = JSON.stringify(parseProfile(raw, 5674));
    expect(result).not.toMatch(/CONTACT DETAILS|fixture@example\.invalid|000 000 0000/u);
  });
});

const roster = (name: string, row = 2, party = 'African National Congress (ANC)'): ParliamentRosterRow =>
  ({ row, name, party, house: assembly });

describe('private roster reconciliation', () => {
  it('uses party-confirmed full names with equivalent formatting and reports both sides of gaps', () => {
    const input = [roster('  JULIET QUEEN KHUMALO '), roster('Kgosientsho Ramokgopa', 3), roster('Zelna Saira Abader', 4)];
    const result = reconcileParliamentRoster(input, directory);
    expect(result.matched).toMatchObject([{ directory: { authorityId: '5878' }, nameVariant: true }]);
    expect(result.unmatched.map(row => row.reason)).toEqual(['NO_EXACT_FULL_NAME', 'PARTY_CONFLICT']);
    expect(result.directoryOnly).toHaveLength(5);
    expect(result.unmatched[0].candidates).toEqual([]);
  });

  it('does not allocate one ID across houses or pick from duplicate full names', () => {
    const row = roster('Juliet Queen Khumalo');
    const duplicateClaim = reconcileParliamentRoster([row, { ...row, house: 'National Council of Provinces' }], directory);
    expect(duplicateClaim.matched).toEqual([]);
    expect(duplicateClaim.unmatched.map(row => row.reason)).toEqual(['MULTIPLE_ROSTER_CLAIMS', 'MULTIPLE_ROSTER_CLAIMS']);
    const member = directory.find(member => member.id === 5878)!;
    const duplicateName = reconcileParliamentRoster([row], [...directory, { ...member, id: 1, party: 'DA' }]);
    expect(duplicateName.unmatched[0].reason).toBe('AMBIGUOUS_NAME');
  });

  it('rejects roster rows containing fields outside the lookup allowlist', () => {
    expect(() => reconcileParliamentRoster([{ ...roster('Juliet Queen Khumalo'), email: 'fixture@example.invalid' }], directory)).toThrow();
  });

  // This is a roster boundary test. The published article resolver has additional context available.
  const rejectedSurfaces = [
    ['A1', ['Nhlanhla Mkhwanazi']], ['A2', ['Julius Mkhwanazi']], ['A3', ['Mkhwanazi']], ['A4', ['Mkhwanazi']],
    ['A5', ['Dumisani Khumalo']], ['A6', ['Xolani Khumalo']], ['A7', ['Xolani Khumalo']],
    ['A8', ['Vuyiswa Ramokgopa']], ['A9', ['Minister Ramokgopa', 'Kgosientsho Ramokgopa']], ['A10', ['Ramokgopa']],
    ['A11', ['Aiden McKenzie']], ['A12', ['Bheki Cele', 'Sibonelo Cele']],
    ['A13', ['Jacob Zuma', 'Duduzane Zuma', 'Nkosazana Dlamini-Zuma', 'Jacinta Ngobese-Zuma']],
    ['A14', ['photo credit "Frennie Shivambu"', 'Floyd Shivambu']], ['A15', ['Julius']],
    ['A16', ['Eugene Johnson', 'Andrea Johnson']], ['A17', ['Solly', 'Mpho', 'Zandile']],
  ] as const;
  it.each(rejectedSurfaces)('does not merge the rejected surfaces from golden case %s', (id, names) => {
    expect(cases.cases.some(testCase => testCase.id === id)).toBe(true);
    const input = names.map((name, i) => roster(name, i + 2, id === 'A11' ? 'Patriotic Alliance (PA)' : undefined));
    input.push(roster('Gayton McKenzie', 10, 'Patriotic Alliance (PA)'), roster('Kgosientso David Ramokgopa', 11),
      roster('Juliet Queen Khumalo', 12));
    const result = reconcileParliamentRoster(input, directory);
    expect(result.unmatched.map(row => row.roster.name)).toEqual(names);
    expect(result.matched.map(row => row.directory.authorityId)).toEqual(['5867', '5403', '5878']);
  });
});
