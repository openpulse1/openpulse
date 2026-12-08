import { describe, expect, it } from 'vitest';
import { EXTRACTION_VERSION, extractMentions } from '../lib/entities/discovery-v2/extract';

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

describe('organisation connector names', () => {
  it('reports the new extraction version', () => {
    expect(EXTRACTION_VERSION).toBe('entity-extraction-v2.3');
  });

  it.each([
    ["People's Movement for Change", undefined],
    ['People’s Movement for Change', undefined],
    ['Department of Health', undefined],
    ['Electoral Commission of South Africa', 'iec'],
    ['ActionSA Volunteers for Reform', undefined],
    ['Office of the President', undefined],
    ['Council for the Arts', undefined],
    ['Committee on Health', undefined],
    ['Department and Agency', undefined],
    ['Council the Arts', undefined],
    ['Institute de France', undefined],
  ])('joins %s as one organisation at the original offsets', (surface, organisationKey) => {
    const text = `intro: ${surface} met.`;
    const start = text.indexOf(surface);
    expect(extractMentions(text)).toEqual([
      { start, end: start + surface.length, surface, name: surface, kind: 'organisation', roleEvidence: [],
        ...(organisationKey ? { organisationKey } : {}) },
    ]);
  });

  it.each(['Minister', 'Deputy Minister', 'President', 'MEC', 'Premier', 'Mayor'])(
    'keeps %s separate and attaches the role evidence to its portfolio',
    title => {
      const text = `${title} of Police spoke.`;
      const mentions = extractMentions(text);
      const start = text.indexOf('Police');
      expect(mentions.filter(mention => mention.kind === 'organisation')).toEqual([]);
      expect(mentions.at(-1)).toMatchObject({
        start, end: start + 6, surface: 'Police', kind: 'common_word', roleEvidence: [title.toLowerCase()],
      });
      expect(mentions.every(mention => text.slice(mention.start, mention.end) === mention.surface)).toBe(true);
    },
  );

  it('keeps a person and an affiliated party as two distinct surfaces', () => {
    const text = 'Ramaphosa of the ANC spoke.';
    expect(extractMentions(text)).toEqual([
      { start: 0, end: 9, surface: 'Ramaphosa', name: 'Ramaphosa', kind: 'person', roleEvidence: [] },
      { start: 17, end: 20, surface: 'ANC', name: 'African National Congress', kind: 'organisation',
        roleEvidence: [], organisationKey: 'anc' },
    ]);
  });

  it('keeps a preceding name separate from the possessive organisation name in E7', () => {
    const text = 'Floyd Shivambu’s People’s Movement for Change spoke.';
    const mentions = extractMentions(text);
    expect(mentions.map(mention => [mention.surface, mention.name, mention.kind])).toEqual([
      ['Floyd Shivambu’s', 'Floyd Shivambu', 'person'],
      ['People’s Movement for Change', 'People’s Movement for Change', 'organisation'],
    ]);
    for (const mention of mentions) expect(text.slice(mention.start, mention.end)).toBe(mention.surface);
  });

  it('keeps a known party and a person separate in a conjunction', () => {
    const text = 'ANC and Cyril Ramaphosa met.';
    const mentions = extractMentions(text);
    expect(mentions.map(mention => [mention.surface, mention.kind])).toEqual([
      ['ANC', 'organisation'], ['Cyril Ramaphosa', 'person'],
    ]);
    for (const mention of mentions) expect(text.slice(mention.start, mention.end)).toBe(mention.surface);
  });

  it.each([
    'Movement. For Change',
    'Movement, for Change',
    'Movement” for Change',
    "Movement' for Change",
    'Movement for “Change”',
    'Movement\nfor Change',
    'Movement for\nChange',
  ])('does not join across the boundary in %j', text => {
    const mentions = extractMentions(text);
    const changeStart = text.indexOf('Change');
    expect(mentions.every(mention => mention.end <= changeStart || mention.start >= changeStart)).toBe(true);
    for (const mention of mentions) expect(text.slice(mention.start, mention.end)).toBe(mention.surface);
  });

  it('keeps name particles and cuts a joined body before a title and person', () => {
    const text = 'Department of Health Minister Marius de Beer spoke.';
    expect(extractMentions(text).map(mention => [mention.surface, mention.kind])).toEqual([
      ['Department of Health', 'organisation'], ['Marius de Beer', 'person'],
    ]);
    for (const mention of extractMentions(text)) expect(text.slice(mention.start, mention.end)).toBe(mention.surface);
  });

  it('retains horizontal whitespace in the exact span and folds it in the name', () => {
    const surface = 'Department\t of  Health';
    const text = `intro: ${surface} met.`;
    const start = text.indexOf(surface);
    expect(extractMentions(text)).toEqual([
      { start, end: start + surface.length, surface, name: 'Department of Health', kind: 'organisation', roleEvidence: [] },
    ]);
  });

  it('strips portfolio words that precede an office title inside a name run', () => {
    const text = 'Cooperative Governance Deputy Minister Namane Dickson Masemola has assured residents.';
    const [person] = extractMentions(text).filter(m => m.kind === 'person');
    expect(person.name).toBe('Namane Dickson Masemola');
    expect(text.slice(person.start, person.end)).toBe('Namane Dickson Masemola');
    expect(person.roleEvidence).toEqual(expect.arrayContaining(['minister']));
  });

  it('strips a portfolio before a single-word office title', () => {
    const text = 'Sport, Arts and Culture Minister Gayton McKenzie spoke.';
    const people = extractMentions(text).filter(m => m.kind === 'person');
    expect(people.map(m => m.name)).toContain('Gayton McKenzie');
    expect(people.some(m => /Minister/u.test(m.surface))).toBe(false);
  });

  it('never cuts a name at a word that is also a given name', () => {
    const text = 'Advocate Thabo Justice Mokoena and Ms Precious General Dlamini attended.';
    const names = extractMentions(text).filter(m => m.kind === 'person').map(m => m.name);
    expect(names).toEqual(expect.arrayContaining(['Thabo Justice Mokoena', 'Precious General Dlamini']));
  });

  it('keeps a bare office title with no name after it as role wording', () => {
    const text = 'The Cooperative Governance Minister said nothing.';
    expect(extractMentions(text).filter(m => m.kind === 'person')).toEqual([]);
  });

  it('strips the last portfolio word glued to a name after "Minister in the"', () => {
    for (const [text, name] of [
      ['Minister in the Presidency Khumbudzo Ntshavheni said on Sunday.', 'Khumbudzo Ntshavheni'],
      ['Minister in the Presidency for Women, Youth and Persons with Disabilities Sindisiwe Chikunga has called.', 'Sindisiwe Chikunga'],
      ['ANC Parliamentary Chief Whip Mdumiseni Ntuli says the party is ready.', 'Mdumiseni Ntuli'],
    ]) expect(extractMentions(text).filter(m => m.kind === 'person').map(m => m.name)).toContain(name);
  });

  it('drops a headline place name run into a person', () => {
    const text = 'flooding as rain batters Durban Mantashe says there is no relief.';
    const people = extractMentions(text).filter(m => m.kind === 'person');
    expect(people.map(m => m.name)).toEqual(['Mantashe']);
    expect(text.slice(people[0].start, people[0].end)).toBe('Mantashe');
  });
});
