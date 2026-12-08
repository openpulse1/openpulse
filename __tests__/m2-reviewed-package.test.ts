import { describe, expect, it } from 'vitest';
import golden from '../docs/phase-3/entity-intelligence/golden-set/cases-v1.json';
import { evaluateReviewedM2Cases } from '../lib/entities/m2-golden-checks';
import { checkedReviewTable, compareOfficialCounts, csv, exactRosterIdentity, spotCheckRows, type ReviewedM2 } from '../lib/entities/m2-reviewed-package';

const sourceUrl = 'https://official.example/list';
const row = {
  authorityKey: 'a'.repeat(64), officialName: 'Example Member', rosterName: 'Example Member',
  house: 'National Assembly' as const, party: 'Example Party', matchTier: 'exact' as const, sourceUrl,
};
const participant = { name: 'Example Participant', roleAsReviewed: 'Reviewed witness', otherFactsAsReviewed: null,
  sourceReference: 'Reviewed statement', sourceUrl };
const sampleData: ReviewedM2 = {
  parliament: { source: { registerId: 'za-parliament-members', sourceUrl, sourceSha256: 'a'.repeat(64), snapshotSha256: 'b'.repeat(64),
    retrievedAt: '2026-11-25T00:00:00Z', asOf: '2026-11-25T00:00:00Z', revoked: false }, directoryMembers: 440,
  linked: [row], gaps: [] },
  cabinet: { source: { url: sourceUrl, retrievedAt: '2026-11-25T00:00:00Z', sha256: 'c'.repeat(64) }, entries: [] },
  madlanga: {
    source: { url: sourceUrl, reviewedFile: 'MADLANGA-DRAFT-1.md', reviewedFileSha256: 'd'.repeat(64) },
    body: [], officeHolders: [], legalRepresentative: { name: 'Example firm', role: 'Attorneys for the commission', datesAsReviewed: '2026', sourceReference: 'Notice' },
    participants: [], matters: [], relationships: [], disclosedWitnesses: [],
  },
  police: { kind: 'founder_verified', reviewedBy: 'founder', verifiedOn: '2026-11-25', reverifiedOn: '2026-12-08', reviewDue: '2027-01-07', facts: [] },
  version: 'm2-reviewed-package-v1',
};

describe('reviewed milestone 2 offline package', () => {
  it('reads a reviewed table only when the heading and columns agree', () => {
    const content = '## Body\n| Field | Value |\n|---|---|\n| Example | **Reviewed** |\n';
    expect(checkedReviewTable(content, 'Body', ['Field', 'Value'])).toEqual([['Example', 'Reviewed']]);
    expect(() => checkedReviewTable(content, 'Body', ['Value', 'Field'])).toThrow('REVIEWED_TABLE_LAYOUT_CHANGED');
    expect(() => checkedReviewTable(content + '| Truncated |\n', 'Body', ['Field', 'Value']))
      .toThrow('REVIEWED_TABLE_LAYOUT_CHANGED');
  });

  it('refuses shortened and contested names in the exact roster lookup', () => {
    expect(exactRosterIdentity(sampleData, 'example member')).toEqual(row);
    expect(exactRosterIdentity(sampleData, 'Member')).toBeNull();
    expect(exactRosterIdentity({ ...sampleData, parliament: { ...sampleData.parliament,
      linked: [row, { ...row, authorityKey: 'b'.repeat(64) }] } }, row.officialName)).toBeNull();
  });

  it('reports census drift as a failure even when all available links are unique', () => {
    expect(compareOfficialCounts(sampleData)).toMatchObject({ verdict: 'fail', roster: { official: 450, observed: 1, linked: 1 } });
  });

  it('samples the required numbers without replacing the held rows', () => {
    const linked = Array.from({ length: 50 }, (_, i) =>
      ({ ...row, authorityKey: String(i), rosterName: 'Roster Member ' + i, officialName: 'Official Member ' + i }));
    const data: ReviewedM2 = {
      ...sampleData,
      parliament: { ...sampleData.parliament, linked, gaps: Array.from({ length: 6 }, (_, i) => ({
        name: 'Review Gap ' + i, house: 'National Assembly', party: 'Example Party', tier: 'C',
        reason: 'UNACCEPTED_TIER_C', sourceUrl,
      })) },
      cabinet: { ...sampleData.cabinet, entries: linked.slice(0, 12).map(person => ({
        name: person.officialName, personKey: person.authorityKey, matchType: 'exact', listedOffice: 'minister',
        office: 'minister', portfolio: 'Example portfolio', issue: null, gap: null, effectiveDate: null, departureDate: null,
        sourceUrl, officialProfileUrl: sourceUrl + '/' + person.authorityKey,
      })) },
      madlanga: { ...sampleData.madlanga, participants: Array.from({ length: 16 }, (_, i) => ({ ...participant, name: 'Participant ' + i })) },
    };
    const sampled = spotCheckRows(data, 'seed');
    expect(sampled).toEqual(spotCheckRows(data, 'seed'));
    expect(sampled).not.toEqual(spotCheckRows(data, 'different seed'));
    expect(sampled.filter(entry => entry[0] === 'Parliament link')).toHaveLength(40);
    expect(sampled.filter(entry => entry[0] === 'Parliament gap').map(entry => entry[1]))
      .toEqual(data.parliament.gaps.map(gap => gap.name));
    expect(sampled.filter(entry => entry[0] === 'Cabinet link')).toHaveLength(10);
    expect(sampled.filter(entry => entry[0] === 'Madlanga participant')).toHaveLength(16);
    expect(sampled.every(entry => entry[6] === sourceUrl)).toBe(true);
  });

  it('quotes CSV values and protects formula-like cells', () => {
    expect(csv([['Field', 'Value'], ['Example, Member', '=HYPERLINK("fixture")']]))
      .toBe('"Field","Value"\r\n"Example, Member","\'=HYPERLINK(""fixture"")"\r\n');
  });

  it('accounts for every golden case and never turns missing evidence into a pass', () => {
    const result = evaluateReviewedM2Cases(sampleData, golden, '2026-12-08');
    expect(result.total).toBe(97);
    expect(result.passed + result.failed + result.uncovered).toBe(97);
    expect(result.cases.find(item => item.id === 'A9')).toMatchObject({ status: 'uncovered' });
    expect(result.cases.find(item => item.id === 'C10')).toMatchObject({ status: 'uncovered' });
    expect(result.cases.find(item => item.id === 'C5')).toMatchObject({ status: 'fail' });
    expect(result.cases.find(item => item.id === 'F6')).toMatchObject({ status: 'pass' });
    expect(result.cases.every(item => item.reason.length > 0)).toBe(true);
  });
});
