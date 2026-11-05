import { describe, expect, it } from 'vitest';
import { discoverPeopleForResearch } from '@/lib/entities/person-discovery';
import { parseStoredObservation } from '@/lib/entities/connections';
import { corpusSourceFor } from '@/lib/entities/corpus-discovery';
import { observationMatchesCurrentSource } from '@/lib/entities/current-observation';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const article = (n: number, content: string, host = 'news.example.org') => ({ id: id(n), url: `https://${host}/article-${n}`,
  title: null, content, published_at: '2026-10-16T18:00:00Z', platform: 'rss' as const });
const input = (articles: ReturnType<typeof article>[], canonical_entities: unknown[] = []) => ({ exported_at: '2026-10-16T19:00:00Z', articles, canonical_entities });

describe('corpus-first person discovery', () => {
  it('finds civic and other news subjects without a government record', () => {
    const report = discoverPeopleForResearch(input([article(1, 'Activist Jane Dlamini said the community needs water. John Smith testified about a contract.')]));
    expect(report.selected.map(row => row.name)).toEqual(expect.arrayContaining(['Jane Dlamini', 'John Smith']));
    expect(report).toMatchObject({ providerCalls: 0, productionWrites: 0, identityEstablished: false, clientPublicationEligible: false });
    expect(report.selected.every(row => row.state === 'unresolved' && !row.clientVisible && !row.identityEstablished)).toBe(true);
  });
  it('reconciles existing names and attested aliases as suggestions without creating duplicates', () => {
    const report = discoverPeopleForResearch(input([article(1, 'Jane Dlamini said it was urgent. John Smith spoke at a meeting.')],
      [{ id: id(900), name: 'Jane Elizabeth Dlamini', type: 'person', aliases: ['Jane Dlamini'] }]));
    expect(report.selected.map(row => row.name)).toEqual(['John Smith']);
    expect(report.existing[0].existingMatches).toEqual([{ id: id(900), name: 'Jane Elizabeth Dlamini', type: 'person', matchedForm: 'Jane Dlamini' }]);
    expect(report.existing[0].identityEstablished).toBe(false);
  });
  it('preserves competing canonical people with the same name', () => {
    const report = discoverPeopleForResearch(input([article(1, 'John Smith said the meeting would continue.')],
      [{ id: id(901), name: 'John Smith', type: 'person' }, { id: id(902), name: 'John Smith', type: 'person' }]));
    expect(report.existing[0].existingMatches).toHaveLength(2);
    expect(report.existing[0]).not.toHaveProperty('canonicalId');
  });
  it('prioritises diverse publishers and distinct articles rather than repeated occurrences', () => {
    const report = discoverPeopleForResearch(input([article(1, 'Jane Dlamini said yes. Jane Dlamini said yes. John Smith spoke today.'),
      article(2, 'John Smith said it was urgent.', 'other.example.org')]));
    expect(report.selected[0]).toMatchObject({ name: 'John Smith', distinctArticles: 2, distinctPublishers: 2 });
    expect(report.selected.find(row => row.name === 'Jane Dlamini')?.distinctArticles).toBe(1);
  });
  it('removes observed titles without inventing shortened personal names', () => {
    const report = discoverPeopleForResearch(input([article(1, 'Minister Jane Elizabeth Dlamini said it was urgent.')]));
    expect(report.selected.map(row => row.name)).toEqual(['Jane Elizabeth Dlamini']);
    expect(report.selected[0].observedForms).toEqual(['Jane Elizabeth Dlamini']);
  });
  it('retains source-valid Unicode spans and deterministic observation IDs', () => {
    const row = article(1, '🔥 Activist José O’Sullivan said the source evidence mattered.');
    const observation = discoverPeopleForResearch(input([row])).selected[0].observations[0];
    expect(parseStoredObservation(observation)).toEqual(observation);
    expect(observationMatchesCurrentSource(observation, corpusSourceFor('articles', row))).toBe(true);
    expect(Array.from(observation.text).slice(observation.start, observation.end).join('')).toBe('José O’Sullivan');
  });
  it('does not manufacture canonical IDs or legal labels for accused people', () => {
    const report = discoverPeopleForResearch(input([article(1, 'Businessperson John Smith appeared in court.')]));
    expect(report.cohort.targets[0]).toMatchObject({ canonical_id: null, canonical_name: 'John Smith', entity_type: 'person' });
    expect(report.selected[0]).not.toHaveProperty('legalStatus');
    expect(report.selected[0]).not.toHaveProperty('role');
  });
  it('rejects obvious organisation phrases and isolated surnames', () => {
    const report = discoverPeopleForResearch(input([article(1, 'The National Prosecuting Authority said an investigation continues. Smith said yes.')]));
    expect(report.selected).toEqual([]);
  });
  it('rejects countries, institutional speakers and forms of address despite speech verbs', () => {
    const report = discoverPeopleForResearch(input([article(1,
      'South Africa said it supported the talks. The ANC said it would respond. Your Worship said the hearing would continue. '
      + 'Northern Cape has a new project. United States announced a visit.')]));
    expect(report.selected).toEqual([]);
  });
  it('reconciles possessives and hyphenated ranks using exact narrowed source spans', () => {
    const row = article(1, "🔥 Cyril Ramaphosa's office replied. Lieutenant-General Puleng Dimpane said the record is available. Activist Ferrial Adam’s comments followed.");
    const report = discoverPeopleForResearch(input([row], [{ id: id(900), name: 'Cyril Ramaphosa', type: 'person' }]));
    expect(report.existing.map(candidate => candidate.name)).toEqual(['Cyril Ramaphosa']);
    expect(report.selected.map(candidate => candidate.name)).toEqual(expect.arrayContaining(['Puleng Dimpane', 'Ferrial Adam']));
    for (const candidate of [...report.existing, ...report.selected]) {
      const observation = candidate.observations[0];
      expect(parseStoredObservation(observation)).toEqual(observation);
      expect(observationMatchesCurrentSource(observation, corpusSourceFor('articles', row))).toBe(true);
      expect(Array.from(observation.text).slice(observation.start, observation.end).join('')).toBe(candidate.name);
    }
  });
  it('requires a person cue instead of a generic auxiliary verb', () => {
    const report = discoverPeopleForResearch(input([article(1, 'Morning Report is ready. Weekly Review has arrived. Cape Town was quiet.')]));
    expect(report.selected).toEqual([]);
  });
  it('preserves full source-backed personal names containing particles and apostrophes', () => {
    const report = discoverPeopleForResearch(input([article(1, "Dr Pieter van der Merwe said yes. Journalist Mary O'Neil said yes.")]));
    expect(report.selected.map(candidate => candidate.name)).toEqual(expect.arrayContaining(['Pieter van der Merwe', "Mary O'Neil"]));
  });
  it('produces reproducible candidates across input article ordering', () => {
    const rows = [article(1, 'Jane Dlamini said yes.'), article(2, 'John Smith spoke today.')];
    const a = discoverPeopleForResearch(input(rows)), b = discoverPeopleForResearch(input([...rows].reverse()));
    expect(a.selected.map(row => [row.candidateId, row.name])).toEqual(b.selected.map(row => [row.candidateId, row.name]));
  });
  it('reports a shortfall instead of inventing 50 candidates', () => {
    const report = discoverPeopleForResearch(input([article(1, 'Jane Dlamini said yes.')]));
    expect(report.candidateCount).toBe(1); expect(report.cohort.expected_count).toBe(1);
  });
  it('rejects duplicate input article IDs', () => {
    const row = article(1, 'John Smith said yes.');
    expect(() => discoverPeopleForResearch(input([row, row]))).toThrow('DUPLICATE_DISCOVERY_INPUT');
  });
  it('bounds retained contexts while preserving mention counts', () => {
    const rows = Array.from({ length: 15 }, (_x, i) => article(i + 1, 'John Smith said the meeting would continue.'));
    const report = discoverPeopleForResearch(input(rows));
    expect(report.selected[0]).toMatchObject({ distinctArticles: 15 });
    expect(report.selected[0].observations).toHaveLength(10);
  });
});
