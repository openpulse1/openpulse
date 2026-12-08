import { describe, expect, it } from 'vitest';
import { extractMentions } from '../lib/entities/discovery-v2/extract';

const people = (text: string) => extractMentions(text).filter(m => m.kind === 'person').map(m => m.name);
const orgs = (text: string) => extractMentions(text).filter(m => m.kind === 'organisation').map(m => m.organisationKey);

describe('discovery v2 extraction (golden-set surfaces)', () => {
  it('strips ranks and keeps them as role evidence (A1, A5)', () => {
    const [m] = extractMentions('KwaZulu-Natal police commissioner Lieutenant-General Nhlanhla Mkhwanazi said').filter(x => x.kind === 'person');
    expect(m.name).toBe('Nhlanhla Mkhwanazi');
    expect(m.roleEvidence).toContain('lieutenant-general');
    const [k] = extractMentions('Crime Intelligence boss Lt-Gen Dumisani Khumalo').filter(x => x.kind === 'person');
    expect(k.name).toBe('Dumisani Khumalo');
    expect(k.roleEvidence).toContain('lt-gen');
  });

  it('gives exact spans into the record', () => {
    const text = 'Acting Police Minister Firoz Cachalia spoke.';
    const [m] = extractMentions(text).filter(x => x.kind === 'person');
    expect(text.slice(m.start, m.end)).toBe('Firoz Cachalia');
  });

  it('normalises possessives (C7, A19, E7)', () => {
    expect(people("Floyd Shivambu's Afrika Mayibuye Movement")).toEqual(['Floyd Shivambu']);
    expect(orgs("Floyd Shivambu's Afrika Mayibuye Movement")).toContain('afrika-mayibuye-movement');
    expect(people("Jacob Zuma's uMkhonto weSizwe party")).toEqual(['Jacob Zuma']);
    expect(orgs("Jacob Zuma's uMkhonto weSizwe party")).toEqual(['mk-party']);
  });

  it('reads mixed-case abbreviations as the body (D1, D2, D7, D9)', () => {
    expect(orgs('Investigating Directorate Against Corruption (Idac) head')).toEqual(['idac', 'idac']);
    expect(orgs('a senior Idac investigator')).toEqual(['idac']);
    expect(orgs('the NPA in Gauteng')).toEqual(['npa']);
    expect(orgs('Saps said')).toEqual(['saps']);
  });

  it('keeps the armed wing apart from the party (D4)', () => {
    const text = 'ANC stalwart and uMkhonto weSizwe veteran';
    expect(orgs(text)).not.toContain('mk-party');
    expect(people(text)).toEqual([]);
  });

  it('resolves PA only when the record expands it (D5, D6)', () => {
    expect(orgs('the Patriotic Alliance (PA) said the PA')).toEqual(['patriotic-alliance', 'patriotic-alliance', 'patriotic-alliance']);
    expect(orgs('sources such as PA were reviewed')).toEqual([]);
  });

  it('never makes a person of a place, event, month or body (E4, E5, E6, B3)', () => {
    expect(people("looting at Tembisa Hospital")).toEqual([]);
    expect(extractMentions("Ekurhuleni's Tembisa").map(m => m.kind)).toEqual(['place', 'place']);
    expect(orgs('March and March leader Jacinta Ngobese-Zuma')).toEqual(['march-and-march']);
    expect(people('March and March leader Jacinta Ngobese-Zuma')).toEqual(['Jacinta Ngobese-Zuma']);
    expect(extractMentions('In March the party met').filter(m => m.kind === 'person')).toEqual([]);
    expect(extractMentions('LGE 2026').map(m => m.kind)).toEqual(['event']);
  });

  it('labels protected witnesses and never as people (F6, F7, F9)', () => {
    const found = extractMentions('Witness T and Witness C testified; Marius van der Merwe testified as Witness D.');
    expect(found.filter(m => m.kind === 'protected_witness').map(m => m.name)).toEqual(['Witness T', 'Witness C', 'Witness D']);
    expect(found.filter(m => m.kind === 'person').map(m => m.name)).toEqual(['Marius van der Merwe']);
  });

  it('marks photo credits as false surfaces (A14)', () => {
    const found = extractMentions('Floyd Shivambu addressed supporters.\nPhoto: Frennie Shivambu');
    expect(found.find(m => m.name === 'Frennie Shivambu')?.kind).toBe('photo_credit');
    expect(people('Floyd Shivambu addressed supporters.\nPhoto: Frennie Shivambu')).toEqual(['Floyd Shivambu']);
  });

  it('drops the SC suffix and keeps nicknames inside the surface (A22, F1)', () => {
    expect(people('Advocate Sandile Khumalo SC asked')).toEqual(['Sandile Khumalo']);
    expect(people("businessman Vusimuzi 'Cat' Matlala")).toEqual(["Vusimuzi 'Cat' Matlala"]);
  });

  it('returns single given names and surnames as person surfaces for the resolver to judge (A4, A15, A17)', () => {
    expect(people('Mkhwanazi said')).toEqual(['Mkhwanazi']);
    expect(people('Solly and Mpho met Zandile')).toEqual(['Solly', 'Mpho', 'Zandile']);
  });

  it('reads names inside a "Photo by" credit as photo credits, including after an agency', () => {
    const text = 'People queued. (Photo by Gallo Images/Frennie Shivambu) Later (Photo by Lefty Shivambu/Gallo Images) Floyd Shivambu spoke.';
    const kinds = extractMentions(text).filter(m => /Shivambu/.test(m.name)).map(m => [m.name, m.kind]);
    expect(kinds).toEqual([['Frennie Shivambu', 'photo_credit'], ['Lefty Shivambu', 'photo_credit'], ['Floyd Shivambu', 'person']]);
  });

  it('keeps the armed wing apart from the party, including its lower-case spelling', () => {
    const found = extractMentions('The ANC stalwart and uMkhonto weSizwe veteran joined the uMkhonto weSizwe Party (MKP).')
      .filter(m => m.kind === 'organisation').map(m => [m.surface, m.organisationKey]);
    expect(found).toEqual([['ANC', 'anc'], ['uMkhonto weSizwe', 'mk-armed-wing'], ['uMkhonto weSizwe Party', 'mk-party'], ['MKP', 'mk-party']]);
  });
});
