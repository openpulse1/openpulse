import { describe, expect, it } from 'vitest';
import { buildRegistry, type RegistryInput } from '../lib/entities/discovery-v2/registry';
import { resolveOfficePhrases, resolveRecord } from '../lib/entities/discovery-v2/resolve';

const input: RegistryInput = {
  policeVerifiedOn: '2026-11-25',
  cabinetCapturedOn: '2026-12-08',
  headsVerifiedOn: '2026-12-08',
  members: [
    { authorityKey: 'k-godongwana', officialName: 'Enoch Godongwana', rosterName: 'Enoch Godongwana', party: 'African National Congress (ANC)' },
    { authorityKey: 'k-mchunu', officialName: 'Edward Senzo Mchunu', rosterName: 'Senzo Mchunu', party: 'African National Congress (ANC)' },
    { authorityKey: 'k-deputy', officialName: 'Cassel Charlie Mathale', rosterName: 'Cassel Mathale', party: 'African National Congress (ANC)' },
    { authorityKey: 'k-other', officialName: 'Enoch Other', rosterName: 'Enoch Other', party: 'Democratic Alliance (DA)' },
  ],
  cabinet: [
    { name: 'Enoch Godongwana', office: 'minister', portfolio: 'Finance', personKey: 'k-godongwana' },
    { name: 'Cassel Mathale', office: 'deputy_minister', portfolio: 'Police', personKey: 'k-deputy' },
    // The directory lists the acting minister as a substantive minister, without an authority key.
    { name: 'Firoz Cachalia', office: 'minister', portfolio: 'Police', personKey: null },
    // Same name as a member but no authority key: must not join that member.
    { name: 'Enoch Other', office: 'deputy_minister', portfolio: 'Finance', personKey: null },
  ],
  police: [
    { personName: 'Senzo Mchunu', office: 'Minister of Police', status: 'suspended', effectiveDate: null, departureDate: null, personKey: 'k-mchunu' },
    { personName: 'Firoz Cachalia', office: 'Acting Minister of Police', status: 'acting', effectiveDate: null, departureDate: null, personKey: null },
  ],
  heads: [
    { body: 'npa', bodyName: 'National Prosecuting Authority', personName: 'Andy Mothibi', headTitle: 'National Director of Public Prosecutions', status: 'substantive', effectiveDate: null, departureDate: null },
    { body: 'idac', bodyName: 'Investigating Directorate Against Corruption', personName: 'Ntuthuzelo Vanara', headTitle: 'Head', status: 'acting', effectiveDate: null, departureDate: null },
  ],
};
const registry = buildRegistry(input);
const DATE = '2026-12-08';
const nameOf = (id: string) => registry.people.find(p => p.id === id)!.name;

describe('discovery v2 registry from admitted records', () => {
  it('joins a Cabinet member to their member record only through the authority key', () => {
    const godongwana = registry.people.filter(p => p.name === 'Enoch Godongwana');
    expect(godongwana).toHaveLength(1);
    expect(godongwana[0].id).toBe('mp:k-godongwana');
    expect(registry.people.filter(p => p.name === 'Enoch Other').map(p => p.id).sort()).toEqual(['cabinet:enoch-other', 'mp:k-other']);
  });

  it('resolves office phrases to the holder, the longest phrase winning', () => {
    const found = resolveOfficePhrases(registry, { text: 'The Finance Minister and the Deputy Minister of Police met the Police Minister.', date: DATE });
    expect(found.map(f => [f.office, f.resolution.level === 'resolved' ? nameOf(f.resolution.personId) : f.resolution.level])).toEqual([
      ['minister-of-finance', 'Enoch Godongwana'],
      ['deputy-minister-of-police', 'Cassel Charlie Mathale'],
      ['minister-of-police', 'Firoz Cachalia'],
    ]);
  });

  it.each([
    ['Minister of Police Senzo Mchunu remains on leave', 'mp:k-mchunu'],
    ['Acting Minister of Police Firoz Cachalia spoke', 'cabinet:firoz-cachalia'],
    ['Police Minister Senzo Mchunu spoke', 'mp:k-mchunu'],
  ])('binds a title to the named person in %s', (text, personId) => {
    const record = { text, date: '2026-12-15' };
    const person = resolveRecord(record, registry).find(r => r.mention.kind === 'person');
    expect(person?.resolution).toMatchObject({ level: 'resolved', personId });
    expect(resolveOfficePhrases(registry, record)[0].resolution).toMatchObject({ level: 'resolved', personId });
  });

  it('keeps a mismatched title ambiguous instead of assigning another holder', () => {
    const text = 'Police Minister Enoch Godongwana spoke.';
    expect(resolveOfficePhrases(registry, { text, date: DATE })[0].resolution)
      .toMatchObject({ level: 'ambiguous', candidates: ['mp:k-godongwana'] });
  });

  it('does not extend a named term before verification', () => {
    const text = 'Minister of Police Senzo Mchunu spoke.';
    expect(resolveOfficePhrases(registry, { text, date: '2026-11-24' })[0].resolution.level).toBe('ambiguous');
  });

  it.each(['Police Minister', 'The Police Minister met Senzo Mchunu.'])('uses the acting holder for %s', text => {
    expect(resolveOfficePhrases(registry, { text, date: DATE })[0].resolution)
      .toMatchObject({ level: 'resolved', personId: 'cabinet:firoz-cachalia' });
  });

  it('keeps one Cachalia, with the founder-verified acting term replacing the directory term', () => {
    const cachalia = registry.people.filter(p => p.name === 'Firoz Cachalia');
    expect(cachalia).toHaveLength(1);
    expect(cachalia[0].offices).toEqual([{ office: 'minister-of-police', status: 'acting', from: '2026-11-25', to: null }]);
  });

  it('never reads an undated verified term back before its verification date', () => {
    const [old] = resolveOfficePhrases(registry, { text: 'the Police Minister said', date: '2025-03-01' });
    expect(old.resolution).toMatchObject({ level: 'unresolved', reasons: ['NO_OFFICE_HOLDER_ON_DATE'] });
    const [oldFinance] = resolveOfficePhrases(registry, { text: 'the Finance Minister said', date: '2022-05-01' });
    expect(oldFinance.resolution.level).toBe('unresolved');
    const [oldHead] = resolveOfficePhrases(registry, { text: 'the IDAC head said', date: '2026-01-10' });
    expect(oldHead.resolution.level).toBe('unresolved');
  });

  it('reads the IDAC head and the NDPP from institution heads', () => {
    const found = resolveOfficePhrases(registry, { text: 'The IDAC head and the National Director of Public Prosecutions of the National Prosecuting Authority spoke.', date: DATE });
    expect(found.map(f => f.resolution.level === 'resolved' ? nameOf(f.resolution.personId) : f.resolution.level)).toEqual(['Ntuthuzelo Vanara', 'Andy Mothibi']);
  });

  it('resolves a roster short name and its surname through the same record', () => {
    const results = resolveRecord({ text: 'Senzo Mchunu appeared before the committee. Mchunu denied it.', date: DATE }, registry)
      .filter(r => r.mention.kind === 'person');
    expect(results.map(r => r.resolution.level === 'resolved' ? r.resolution.personId : r.resolution.level)).toEqual(['mp:k-mchunu', 'mp:k-mchunu']);
  });

  it('does not treat "the President" alone as an office mention', () => {
    const withPresident = buildRegistry({ ...input, cabinet: [...input.cabinet, { name: 'Matamela Cyril Ramaphosa', office: 'president', portfolio: null, personKey: null }] });
    expect(resolveOfficePhrases(withPresident, { text: 'The President of the United States said', date: DATE })).toEqual([]);
  });
});
