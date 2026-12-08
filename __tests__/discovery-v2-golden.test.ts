import { describe, expect, it } from 'vitest';
import { extractMentions } from '../lib/entities/discovery-v2/extract';
import { resolveMention, resolveOfficePhrases, resolveRecord, type Registry } from '../lib/entities/discovery-v2/resolve';

/**
 * Identity cases from docs/phase-3/entity-intelligence/golden-set/cases-v1.json (founder approved
 * 25 Nov 2026). Records are short test sentences that carry the context each case describes; the
 * real supporting passages stay in the private evidence folder.
 */
const registry: Registry = {
  offices: [{ key: 'minister-of-police', phrases: ['the police minister', 'police minister', 'minister of police'] }],
  people: [
    { id: 'nhlanhla-mkhwanazi', name: 'Nhlanhla Mkhwanazi', context: ['saps', 'kwazulu-natal', 'provincial', 'lieutenant-general', 'police'] },
    { id: 'julius-mkhwanazi', name: 'Julius Mkhwanazi', context: ['empd', 'ekurhuleni', 'blue-lights', 'metro'] },
    { id: 'dumisani-khumalo', name: 'Dumisani Khumalo', context: ['crime-intelligence', 'lt-gen', 'saps'] },
    { id: 'xolani-khumalo', name: 'Xolani Khumalo', context: ['sizokthola', 'actionsa', 'host'] },
    { id: 'sandile-khumalo', name: 'Sandile Khumalo', context: ['madlanga-commission', 'commissioner', 'advocate'] },
    { id: 'vuyiswa-ramokgopa', name: 'Vuyiswa Ramokgopa', context: ['mec', 'gauteng'] },
    { id: 'kgosientsho-ramokgopa', name: 'Kgosientsho Ramokgopa', context: ['minister'] },
    { id: 'gayton-mckenzie', name: 'Gayton McKenzie', context: ['patriotic-alliance', 'sport'] },
    { id: 'aiden-mckenzie', name: 'Aiden McKenzie', context: [] },
    { id: 'jacob-zuma', name: 'Jacob Zuma', context: ['former', 'president'] },
    { id: 'duduzane-zuma', name: 'Duduzane Zuma', context: ['first deputy president'] },
    { id: 'nkosazana-dlamini-zuma', name: 'Nkosazana Dlamini-Zuma', context: [] },
    { id: 'jacinta-ngobese-zuma', name: 'Jacinta Ngobese-Zuma', context: ['march-and-march'] },
    { id: 'nasiphi-moya', name: 'Nasiphi Moya', context: ['actionsa', 'tshwane', 'mayor', 'dr'] },
    { id: 'mbuyiseli-madlanga', name: 'Mbuyiseli Madlanga', context: ['madlanga-commission', 'chairperson', 'justice'] },
    { id: 'vusimuzi-matlala', name: 'Vusimuzi Matlala', aliases: ['Cat Matlala'], context: ['businessman'] },
    { id: 'firoz-cachalia', name: 'Firoz Cachalia', context: ['acting', 'police', 'minister'],
      offices: [{ office: 'minister-of-police', status: 'acting', from: '2025-08-01', to: null }] },
    { id: 'senzo-mchunu', name: 'Senzo Mchunu', context: ['police', 'minister'],
      offices: [{ office: 'minister-of-police', status: 'suspended', from: '2025-08-01', to: null },
        { office: 'minister-of-police', status: 'substantive', from: '2024-07-03', to: '2025-07-31' }] },
    { id: 'andrea-johnson', name: 'Andrea Johnson', context: ['idac', 'head'] },
    { id: 'eugene-johnson', name: 'Eugene Johnson', context: [] },
  ],
};

const DATE = '2026-11-20';
function resolveName(text: string, name: string, date = DATE) {
  const mention = extractMentions(text).find(m => m.name === name);
  if (!mention) throw new Error(`no mention ${name} in: ${text}`);
  return resolveMention(mention, { text, date }, registry);
}
const id = (r: ReturnType<typeof resolveName>) => (r.level === 'resolved' ? r.personId : r.level);

describe('discovery v2 golden identity cases', () => {
  it('A1–A4: Mkhwanazi resolves only with police-unit context', () => {
    expect(id(resolveName('KwaZulu-Natal police commissioner Lieutenant-General Nhlanhla Mkhwanazi said', 'Nhlanhla Mkhwanazi'))).toBe('nhlanhla-mkhwanazi');
    expect(id(resolveName('Former Ekurhuleni Metro Police Department (EMPD) deputy chief Julius Mkhwanazi', 'Julius Mkhwanazi'))).toBe('julius-mkhwanazi');
    expect(id(resolveName('The EMPD blue-lights escort was arranged, Mkhwanazi said.', 'Mkhwanazi'))).toBe('julius-mkhwanazi');
    expect(id(resolveName('Mkhwanazi declined to comment.', 'Mkhwanazi'))).toBe('unresolved');
  });

  it('A5–A7, A22: three Khumalos stay apart', () => {
    expect(id(resolveName('Crime Intelligence boss Lt-Gen Dumisani Khumalo', 'Dumisani Khumalo'))).toBe('dumisani-khumalo');
    expect(id(resolveName('Sizokthola host Xolani Khumalo joined ActionSA', 'Xolani Khumalo'))).toBe('xolani-khumalo');
    expect(id(resolveName('ActionSA wants Xolani Khumalo to occupy the deputy mayoral position in Ekurhuleni', 'Xolani Khumalo'))).toBe('xolani-khumalo');
    expect(id(resolveName('At the Madlanga Commission, Advocate Sandile Khumalo SC asked', 'Sandile Khumalo'))).toBe('sandile-khumalo');
    expect(id(resolveName('At the Madlanga Commission, Commissioner Khumalo asked', 'Khumalo'))).toBe('sandile-khumalo');
  });

  it('A8–A10: Ramokgopa by role, never alone', () => {
    expect(id(resolveName('MEC Vuyiswa Ramokgopa (Gauteng economic development)', 'Vuyiswa Ramokgopa'))).toBe('vuyiswa-ramokgopa');
    expect(id(resolveName('Minister Ramokgopa said the grid was stable', 'Ramokgopa'))).toBe('kgosientsho-ramokgopa');
    expect(id(resolveName('Ramokgopa said the plan was ready', 'Ramokgopa'))).toBe('unresolved');
  });

  it('A11–A13, A16, A18–A20: same-surname families stay separate', () => {
    expect(id(resolveName('Gayton McKenzie and Aiden McKenzie', 'Gayton McKenzie'))).toBe('gayton-mckenzie');
    expect(id(resolveName('Gayton McKenzie and Aiden McKenzie', 'Aiden McKenzie'))).toBe('aiden-mckenzie');
    const zumas = resolveRecord({ text: 'Jacob Zuma, Duduzane Zuma, Nkosazana Dlamini-Zuma and Jacinta Ngobese-Zuma attended.', date: DATE }, registry)
      .filter(r => r.resolution.level === 'resolved').map(r => (r.resolution as { personId: string }).personId);
    expect(new Set(zumas).size).toBe(4);
    expect(id(resolveName('March and March leader Jacinta Ngobese-Zuma', 'Jacinta Ngobese-Zuma'))).toBe('jacinta-ngobese-zuma');
    expect(id(resolveName("Jacob Zuma's uMkhonto weSizwe party", 'Jacob Zuma'))).toBe('jacob-zuma');
    expect(id(resolveName('The MK Party first deputy president, Zuma, said', 'Zuma'))).toBe('duduzane-zuma');
    expect(id(resolveName('Eugene Johnson and Andrea Johnson', 'Andrea Johnson'))).toBe('andrea-johnson');
    // Found on the real corpus: with Jacob Zuma written out, a bare "Zuma" is never another Zuma.
    const record = { text: 'Jacob Zuma spoke in Parliament. Zuma said the MK Party would vote against it.', date: DATE };
    const zumaOnly = { ...registry, people: registry.people.filter(p => p.id !== 'jacob-zuma') };
    const bare = resolveRecord(record, zumaOnly).find(r => r.mention.name === 'Zuma')!;
    expect(bare.resolution).toMatchObject({ level: 'unresolved', reasons: ['SURNAME_ONLY', 'SAME_RECORD_UNKNOWN_FULL_NAME'] });
    const full = resolveRecord(record, registry).find(r => r.mention.name === 'Zuma')!;
    expect(full.resolution).toMatchObject({ level: 'resolved', personId: 'jacob-zuma' });
  });

  it('generic party or legislature words never pick a surname on their own', () => {
    const only: Registry = { offices: [], people: [{ id: 'mp-zulu', name: 'Sifiso Zulu', context: ['ifp', 'parliament'] }] };
    const text = 'The IFP said in Parliament that Zulu was wrong.';
    const mention = extractMentions(text).find(m => m.name === 'Zulu')!;
    expect(resolveMention(mention, { text, date: DATE }, only)).toMatchObject({ level: 'unresolved' });
  });

  it('A15, A17: a given name alone never resolves', () => {
    for (const name of ['Julius', 'Solly', 'Mpho', 'Zandile']) {
      expect(id(resolveName(`${name} said it was over.`, name))).toBe('unresolved');
    }
  });

  it('C1–C5: office mentions resolve to the holder on the record date', () => {
    expect(id(resolveName("ActionSA's Nasiphi Moya retains the mayoral position in the City of Tshwane", 'Nasiphi Moya'))).toBe('nasiphi-moya');
    expect(id(resolveName('Dr Moya said the city would pay', 'Moya'))).toBe('nasiphi-moya');
    expect(id(resolveName('Mayor Moya said', 'Moya'))).toBe('nasiphi-moya');
    expect(id(resolveName('Acting Police Minister Firoz Cachalia', 'Firoz Cachalia'))).toBe('firoz-cachalia');
    expect(id(resolveName('former police minister Senzo Mchunu', 'Senzo Mchunu'))).toBe('senzo-mchunu');
    const [office] = resolveOfficePhrases(registry, { text: 'the Police Minister said the unit would be disbanded', date: DATE });
    expect(office.resolution).toMatchObject({ level: 'resolved', personId: 'firoz-cachalia' });
    const [before] = resolveOfficePhrases(registry, { text: 'the Police Minister said', date: '2025-03-01' });
    expect(before.resolution).toMatchObject({ level: 'resolved', personId: 'senzo-mchunu' });
  });

  it('C11, F3, F5, F8: an unknown full name is a new candidate, not a guess', () => {
    for (const [text, name] of [
      ['former Deputy President Dr Phumzile Mlambo-Ngcuka', 'Phumzile Mlambo-Ngcuka'],
      ["Suliman Carrim's lawyer, Ulrich Roux", 'Ulrich Roux'],
      ['Evidence leader Matthew Chaskalson', 'Matthew Chaskalson'],
      ['senior Idac investigator Brian Padayachee', 'Brian Padayachee'],
    ] as const) expect(resolveName(text, name)).toMatchObject({ level: 'new_candidate', name });
  });

  it('E2, E3: Madlanga the person, not the commission', () => {
    expect(id(resolveName('Commission chairperson, retired Justice Mbuyiseli Madlanga', 'Mbuyiseli Madlanga'))).toBe('mbuyiseli-madlanga');
    expect(id(resolveName('At the Madlanga Commission, Madlanga said the hearing would resume', 'Madlanga'))).toBe('mbuyiseli-madlanga');
  });

  it('F1: a quoted nickname does not stop the match', () => {
    expect(id(resolveName("businessman Vusimuzi 'Cat' Matlala", "Vusimuzi 'Cat' Matlala"))).toBe('vusimuzi-matlala');
  });

  it('F6, F7: protected witnesses are never resolved', () => {
    const results = resolveRecord({ text: 'Witness T and Witness C testified.', date: DATE }, registry);
    expect(results.map(r => r.resolution.level)).toEqual(['never_resolved', 'never_resolved']);
  });

  it('H2: Andrea Johnson resolves with IDAC present as a body', () => {
    const text = 'Former Investigating Directorate Against Corruption (Idac) head Andrea Johnson';
    expect(id(resolveName(text, 'Andrea Johnson'))).toBe('andrea-johnson');
    expect(extractMentions(text).some(m => m.organisationKey === 'idac')).toBe(true);
  });
});
