import { z } from 'zod';
import { exactRosterIdentity, type ReviewedM2 } from './m2-reviewed-package';
import { parliamentNameKey } from './connectors/parliament-roster';
import { resolveCurrentPoliceOffice } from './connectors/police-office';

const goldenCases = z.object({ cases: z.array(z.object({
  id: z.string().regex(/^[A-Z]\d+$/u), kind: z.enum(['identity', 'matter', 'relationship']),
  expected: z.object({ resolve: z.string().nullable().optional() }).passthrough(),
})) });

type Case = z.infer<typeof goldenCases>['cases'][number];
type Assertion = { check: string; passed: boolean };

const gaps = [
  ['A2', 'The commission describes the deputy-chief title but does not establish the former-office date.'],
  ['A3', 'No reviewed blue-lights case text binds this abbreviated mention to the EMPD officer.'],
  ['A6 A7', 'No reviewed presenter, party or Ekurhuleni deputy-mayor evidence for Xolani Khumalo.'],
  ['A8', 'No reviewed Gauteng MEC appointment.'],
  ['A9', 'The Cabinet directory has no term dates for disambiguating the two Ramokgopas by office.'],
  ['A11', 'Gayton McKenzie has a Cabinet and party link. Aiden McKenzie has no reviewed identity in this package.'],
  ['A12 A13 A16 A18 A19 A20', 'The full set of named identities and historical or organisational affiliations is outside the reviewed inputs.'],
  ['A14 A21', 'No article or image span is available to check caption, photo-credit or artwork treatment.'],
  ['A22', 'Sandile and Dumisani are distinguishable in the reviewed records. Xolani has no reviewed identity in the package.'],
  ['B1 B2 B3', 'Legacy name-surface correction and context-entity classification require an approved legacy identity crosswalk.'],
  ['C1 C2 H1', 'No reviewed Tshwane mayoral appointment or title evidence.'],
  ['C6', 'The statement identifies Sibiya as the accused in bail proceedings and does not establish the former office or city appointment.'],
  ['C7 R7 R11', 'No reviewed leadership register for the movement named in this case.'],
  ['C8 C9 C11 C12 G1 G2', 'No reviewed historical tenure or affiliation evidence for this case.'],
  ['C10', 'The Cabinet Deputy President label is present, but the directory and roster name variants have no exact or founder-reviewed Cabinet link.'],
  ['C13', 'The Cabinet snapshot lists the portfolio. It does not state a term interval.'],
  ['D1 D2 D7 D8 D9 D10 D11 H2 R9', 'The reviewed package has no authority register or dated appointment for the institution in this case.'],
  ['D3 D4', 'The inputs do not establish an alias and historical disambiguation rule for the political party and former armed wing.'],
  ['D6 E3 E4 E5 E6 H3', 'No reviewed contextual occurrence and source or organisation authority for this wording.'],
  ['E7 R8 R12 R13', 'No approved leadership, membership or relationship evidence for the named people and organisations.'],
  ['F1', 'The commission names Matlala but does not establish the nickname in this reviewed record.'],
  ['F3 F5', 'The reviewed record states the person and role. New-candidate classification needs a canonical legacy identity check.'],
  ['F4 M5 R4', 'No reviewed NPA charge record for the perjury matter.'],
  ['F8', 'No reviewed IDAC appointment or investigator record.'],
  ['H4', 'No reviewed news corpus or syndication records in this package.'],
  ['M1 M2 M3 M4 M6 M7', 'No authoritative anchor or reviewed source cross-reference for the matters in this case.'],
  ['M8 M9', 'The commission inquiry is captured as a separate candidate. No reviewed Parliament ad hoc inquiry anchor is present.'],
  ['M10 M11', 'The reviewed candidates remain separate. Authoritative matter anchors are missing for an identity-level check.'],
  ['R5 R6', 'No reviewed source with the exact allegation attribution and scope required by this case.'],
  ['R14', 'The source notes identify the office. There is no page-bound dated office record for each cited statement.'],
] as const;
const uncovered = new Map(gaps.flatMap(([ids, reason]) => ids.split(' ').map(id => [id, reason] as const)));

const dayBefore = (isoDate: string) => new Date(Date.parse(isoDate) - 86_400_000).toISOString().slice(0, 10);

function runPolice(data: ReviewedM2, row: Case, asOf: string): Assertion {
  const name = row.id === 'C5' ? undefined : row.expected.resolve ?? undefined;
  const result = resolveCurrentPoliceOffice({ asOf, personName: name });
  const lastDay = resolveCurrentPoliceOffice({ asOf: dayBefore(data.police.reviewDue), personName: name });
  const overdue = resolveCurrentPoliceOffice({ asOf: data.police.reviewDue, personName: name });
  const state = row.id === 'C4' ? 'suspended' : 'acting';
  const exported = data.police.facts.find(fact => fact.personName === row.expected.resolve);
  const office = state === 'suspended' ? 'Minister of Police' : 'Acting Minister of Police';
  return {
    check: 'Reviewed Police office resolver and package agree through the day before review is due and flag review due from that date.',
    passed: !!result && result.personName === row.expected.resolve && result.status === state
      && exported?.status === state && exported.office === office && lastDay?.status === state
      && overdue?.status === 'review_due' && overdue.lastVerifiedStatus === state
      && resolveCurrentPoliceOffice({ asOf: '2026-11-24', personName: name }) === null,
  };
}

function runCase(data: ReviewedM2, row: Case, asOf: string): Assertion | undefined {
  const participant = data.madlanga.participants.find(entry => entry.name === row.expected.resolve);
  const hasRole = (name: string, role: RegExp) =>
    data.madlanga.officeHolders.some(entry => entry.name === name && role.test(entry.role));
  const relation = (subject: RegExp, type: RegExp, object: string) => data.madlanga.relationships.some(entry =>
    subject.test(entry.subject) && type.test(entry.relationAsReviewed) && entry.object === object);
  const witness = data.madlanga.disclosedWitnesses;
  switch (row.id) {
    case 'A1': return { check: 'Full name and the KwaZulu-Natal office agree in the reviewed participant record.',
      passed: !!participant && /SAPS Provincial Commissioner for KwaZulu-Natal/u.test(participant.otherFactsAsReviewed ?? '') };
    case 'A4': return { check: 'Two reviewed Mkhwanazi participants remain separate and the surname alone yields no exact link.',
      passed: data.madlanga.participants.filter(p => p.name.endsWith(' Mkhwanazi')).length === 2
        && exactRosterIdentity(data, 'Mkhwanazi') === null };
    case 'A5': return { check: 'Full name and the Crime Intelligence office agree in the reviewed participant record.',
      passed: !!participant && /SAPS Divisional Commissioner for Crime Intelligence/u.test(participant.otherFactsAsReviewed ?? '') };
    case 'A10': {
      const [first, second] = ['Kgosientsho Ramokgopa', 'Maropene Ramokgopa'].map(name => exactRosterIdentity(data, name));
      return { check: 'Two distinct Parliament links exist and the surname alone stays unresolved.',
        passed: !!first && !!second && first.authorityKey !== second.authorityKey && exactRosterIdentity(data, 'Ramokgopa') === null };
    }
    case 'A15':
    case 'A17': return { check: 'The accepted exact-name lookup refuses these first-name-only mentions.',
      passed: (row.id === 'A15' ? ['Julius'] : ['Solly', 'Mpho', 'Zandile']).every(name => exactRosterIdentity(data, name) === null) };
    case 'C3':
    case 'C4':
    case 'C5': return runPolice(data, row, asOf);
    case 'D5': return { check: 'The reviewed roster confirms the spelled-out party and its stated abbreviation.',
      passed: data.parliament.linked.some(entry => parliamentNameKey(entry.party) === 'patriotic alliance (pa)') };
    case 'E1': return { check: 'The reviewed body has its own inquiry name and Commission alias.',
      passed: data.madlanga.body.some(entry => entry.field === 'Official name' && entry.value.startsWith('Judicial Commission of Inquiry'))
        && data.madlanga.body.some(entry => entry.field === 'Common name' && entry.value === 'Madlanga Commission') };
    case 'E2': return { check: 'The chair is represented by a person-specific office record.',
      passed: hasRole('Mbuyiseli Madlanga', /^Chairperson\b/u) && data.madlanga.body.every(entry => entry.value !== 'Mbuyiseli Madlanga') };
    case 'F2': return { check: 'The named person has a reviewed commission participant record.', passed: !!participant };
    case 'F6':
    case 'F7': return { check: 'The package creates no protected alias for the case’s witness.',
      passed: witness.every(entry => entry.alias !== (row.id === 'F6' ? 'Witness T' : 'Witness C')) };
    case 'F9': return { check: 'Only the explicitly disclosed alias links to the participant, and the reported death date is retained.',
      passed: witness.length === 1 && witness[0].alias === 'Witness D' && witness[0].name === row.expected.resolve
        && !!participant && /killed 5 Dec 2025/u.test(participant.roleAsReviewed) };
    case 'F10': return { check: 'Cabonge appears as mentioned, and the reviewed wording attributes the rejection to the commission.',
      passed: !!participant && /previously been mentioned/u.test(participant.roleAsReviewed)
        && /commission rejects .* allegations as false/u.test(participant.roleAsReviewed)
        && !relation(/Cabonge/u, /testified at/u, 'the commission') };
    case 'R1': return { check: 'The reviewed relationship explicitly binds the chair to the Commission.',
      passed: relation(/^Mbuyiseli Madlanga$/u, /^holds office in \(chairperson\)$/u, 'the commission') };
    case 'R2': return { check: 'The reviewed relationship explicitly binds Chaskalson as chief evidence leader.',
      passed: relation(/^Matthew Chaskalson SC$/u, /^holds office in \(chief evidence leader/u, 'the commission') };
    case 'R3': return { check: 'Mogotsi is enumerated in the reviewed testified-at relationship.',
      passed: relation(/\bMogotsi\b/u, /^testified at$/u, 'the commission') };
    case 'R10': return { check: 'The reviewed relationship identifies Roux as Carrim’s legal representative.',
      passed: relation(/^Ulrich Roux$/u, /^legal representative of$/u, 'Suliman Carrim') };
    default: return undefined;
  }
}

export function evaluateReviewedM2Cases(data: ReviewedM2, input: unknown, asOf: string) {
  const { cases } = goldenCases.parse(input);
  if (cases.length !== 97 || new Set(cases.map(row => row.id)).size !== 97) throw new Error('GOLDEN_CASE_CENSUS_MISMATCH');
  const results = cases.map(row => {
    const assertion = runCase(data, row, asOf);
    if (assertion) return { id: row.id, kind: row.kind, status: assertion.passed ? 'pass' : 'fail', reason: assertion.check };
    const reason = uncovered.get(row.id);
    if (!reason) throw new Error('GOLDEN_CASE_UNACCOUNTED_FOR');
    return { id: row.id, kind: row.kind, status: 'uncovered', reason };
  });
  const count = (status: string) => results.filter(row => row.status === status).length;
  const distinctMatterCandidates = (titles: RegExp[]) => {
    const matches = titles.map(title => data.madlanga.matters.filter(row => title.test(row.title)));
    return matches.every(rows => rows.length === 1)
      && new Set(matches.flatMap(rows => rows.map(row => row.reviewReference))).size === titles.length;
  };
  const candidateChecks = [
    { id: 'M10', passed: distinctMatterCandidates([/commission.s inquiry itself/u, /Carrim bail-condition dispute/u]) },
    { id: 'M11', passed: distinctMatterCandidates([/Criminal charges against Carrim/u, /Carrim bail-condition dispute/u,
      /Legal Practice Council referral of Roux/u]) },
  ];
  return { scope: 'offline_reviewed_package', asOf, total: results.length, passed: count('pass'),
    failed: count('fail'), uncovered: count('uncovered'), candidateChecks, cases: results };
}
