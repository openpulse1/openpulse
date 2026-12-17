import { drawKeys, inventoryExit, rankGroups } from '../scripts/m5-inventory';
import { expect, it } from 'vitest';
import golden from '../docs/phase-3/entity-intelligence/golden-set/discovery-checks-v1.json';
import { batch, possibleMatch, precision, sample, type Anchor } from '../lib/entities/m5-backfill';

const moya = { id: 'moya', name: 'Nasiphi Moya', aliases: ['Nasiphi Moya'], context: ['tshwane'] };
const registry = { people: [moya], offices: [] };
const row = (text: string, key = 'articles/a') => ({ text, key, day: '2025-04-12' });
const source = row('Nasiphi Moya spoke in Tshwane.');
it('resumes on whole records, stops within budget and reproduces candidates', () => {
  const rows = Array.from({ length: 260 }, (_, i) => row(source.text, 'articles/' + String(i).padStart(3, '0')));
  const first = batch(rows, registry, [], '', 5248);
  expect(first.records).toHaveLength(1);
  expect(first.stopped).toBe(true);
  expect(batch(rows, registry, [], '', 5248)).toEqual(first);
  expect(batch(rows.slice(1), registry, [], first.after).records).toHaveLength(221);
  expect(batch(rows, registry, [], '', 512).after).toBe('');
  expect(() => batch(rows, registry, [], first.after)).toThrow();
});

it('keeps Nasiphi Moya one identity and keeps exact decisions without extra facts', () => {
  const [one, two, three] = batch([source, row('Nasiphi Moya spoke.', 'b'), row('Unknown Person spoke.', 'c')], registry, []).records;
  expect(one.spans.map(s => s.target)).toEqual(['moya']);
  expect(two.spans[0].target).toBe(one.spans[0].target);
  expect(three.spans).toEqual([]);
  expect(registry.people).toEqual([moya]);
});
it('never auto-accepts ambiguous names or labels protected witnesses', () => {
  const tied = { ...registry, people: [moya, { ...moya, id: 'other' }] };
  const [record] = batch([source], tied, []).records;
  expect(record.spans[0]).toMatchObject({ candidates: ['moya', 'other'] });
  expect(record.spans[0].target).toBeUndefined();
  expect(batch([row('Witness X testified.')], registry, []).records[0].spans.every(s => !s.target)).toBe(true);
});

it('separates different references and issuing authorities, abstaining on incomplete anchors', () => {
  const a: Anchor = { id: 'a', authority: 'court', jurisdiction: 'gauteng', kind: 'case', reference: 'REF-7', anchor: 'one' };
  const anchors = [a, { ...a, authority: 'tribunal', id: 'b' }, { ...a, reference: 'REF-8', id: 'c' }];
  const resolve = (text: string) => batch([row(text)], registry, anchors).records[0].spans.filter(s => s.kind === 'matter').map(s => s.target);
  expect(resolve('court gauteng case REF/7 and REF/8')).toEqual(['a', 'c']);
  expect(resolve('tribunal gauteng case REF/7')).toEqual(['b']);
  expect(resolve('case REF/7')).toEqual([undefined]);
  expect(resolve('court tribunal gauteng case REF/7')).toEqual([undefined]);
});

it('reproduces proportionate samples and blocks incomplete scores', () => {
  const links = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), stratum: i ? 'rss/2025' : 'pages/2024', accuracy: 'correct' }));
  const groups = sample(links, 'frozen');
  expect(groups).toEqual(sample([...links].reverse(), 'frozen'));
  expect(groups.map(g => g.selected.length)).toEqual([1, 385]);
  expect(precision(groups).interval95?.[0]).toBeCloseTo(.05 ** (1 / (385000 / 999)), 6);
  expect(precision(sample([], 's')).status).toBe('INCOMPLETE');
  groups[1].selected[0].accuracy = null;
  expect(precision(groups).status).toBe('INCOMPLETE');
  groups[1].selected[0].accuracy = 'wrong';
  expect(precision(groups).status).toBe('PRECISION_MET');
  expect(() => sample([links[0], links[0]], 's')).toThrow();
});

it('requires dated titles and never extends a term through a keyword', () => {
  const person = { ...moya, context: ['minister of police'], offices: [
    { office: 'police', status: 'substantive' as const, from: '2026-01-01', to: null },
  ] };
  const dated = { people: [person], offices: [{ key: 'police', phrases: ['minister of police'] }] };
  const old = row('Minister of Police Nasiphi Moya spoke.');
  const recent = { ...old, key: 'b', day: '2026-02-01' };
  const [before, during] = batch([old, recent], dated, []).records;
  expect(before.spans[0].target).toBeUndefined();
  expect(during.spans[0].target).toBe('moya');
});

it('retains every golden person positive even with only that identity registered', () => {
  const positives = golden.checks.filter(c => 'person' in c.expect);
  expect(positives.length).toBeGreaterThan(0);
  for (const { surface, expect: expected } of positives) {
    const person = { id: 'fixture', name: String(expected.person), context: [] };
    expect(possibleMatch({ people: [person], offices: [] }, [])(surface), surface).toBe(true);
  }
});

it('skips unrelated records but retains aliases, possessives, accents and references', () => {
  const people = [{ ...moya, aliases: ['Renée Dlamini', 'Khumalo'] }];
  const anchor = { id: 'a', authority: 'court', jurisdiction: 'gauteng', kind: 'case', reference: 'REF-7', anchor: 'one' };
  const check = possibleMatch({ people, offices: [] }, [anchor]);
  for (const text of ['Móya’s speech', 'Renee Dlamini', 'Khumalo', 'court gauteng case REF/7']) expect(check(text)).toBe(true);
  const result = batch([row('Unknown Person spoke.')], registry, []);
  expect(result).toMatchObject({ skipped: 1, bytes: 0, after: 'articles/a' });
  expect(result.records[0].spans).toEqual([]);
});

it('requires 385 scored links and a one-sided 95% lower bound of at least 97%', () => {
  const links = Array.from({ length: 770 }, (_, i) => ({ id: String(i), stratum: 'rss/2025', accuracy: 'correct' }));
  expect(precision(sample(links.slice(0, 384), 'seed')).status).toBe('INCOMPLETE');
  const groups = sample(links, 'seed');
  for (const item of groups[0].selected.slice(0, 4)) item.accuracy = 'wrong';
  expect(precision(groups).status).toBe('PRECISION_MET');
  groups[0].selected[4].accuracy = 'wrong';
  expect(precision(groups).status).toBe('FAIL');
});

it('charges only known, text-free database holds and advances over a full page', () => {
  const held = Array.from({ length: 256 }, (_, i) => ({ ...row('', String(i).padStart(3, '0')),
    text: null, hold: 'blank' as const }));
  const page = batch(held, registry, []);
  expect(page).toMatchObject({ after: '255', bytes: 256 * 768, stopped: false });
  expect(page.records.every(r => !r.spans.length && !('digest' in r))).toBe(true);
  expect(() => batch([{ ...held[0], hold: 'unknown' as never }], registry, [])).toThrow('UNKNOWN_HOLD');
  expect(() => batch([row('')], registry, [])).toThrow('UNCLASSIFIED_SOURCE');
});

it('preserves M3 links and refusals by reason with and without registered choices', () => {
  const fixture = { id: 'a', name: 'Alphatest Betatest', context: ['districtword'] };
  const decide = (text: string, people = [fixture]) => batch([row(text)], { people, offices: [] }, []).records[0];
  expect(decide('Otherword spoke.').ignored).toEqual({ SINGLE_TOKEN_NOT_A_KNOWN_SURNAME: 1 });
  expect(decide('Otherword Betatest spoke.').ignored).toEqual({ FULL_NAME_NOT_KNOWN: 1 });
  expect(decide('Alphatest Betatest spoke. Betatest spoke.').spans.map(s => [s.reason, s.target]))
    .toEqual([['NAME_OR_ALIAS_EXACT', 'a'], ['SURNAME_ONLY/SAME_RECORD_FULL_NAME', 'a']]);
  expect(decide('Betatest spoke in districtword.').spans[0]).toMatchObject({
    reason: 'SURNAME_ONLY/CONTEXT_DISTINGUISHES', target: 'a' });
  for (const [text, code] of [
    ['Otherword Betatest spoke. Betatest spoke.', 'SAME_RECORD_UNKNOWN_FULL_NAME'],
    ['Alphatest Betatest spoke. Otherword Betatest spoke. Betatest spoke.', 'SAME_RECORD_SEVERAL_FULL_NAMES'],
    ['Betatest spoke.', 'NO_DISTINGUISHING_CONTEXT'],
  ]) {
    const refused = decide(text).spans.at(-1)!;
    expect(refused.reason).toBe('SURNAME_ONLY/' + code);
    expect(refused.target).toBeUndefined();
    expect(refused.candidates).toEqual(['a']);
    expect(refused.group).toHaveLength(64);
    expect(decide(text, []).spans).toEqual([]);
  }
  const both = [fixture, { ...fixture, id: 'b' }];
  const tied = decide('Alphatest Betatest spoke.', both).spans[0];
  expect(tied.target).toBeUndefined();
  expect(tied.group).toBe(decide('Alphatest Betatest spoke.', both.reverse()).spans[0].group);
  expect(tied.candidates).toEqual(['a', 'b']);
});

it('blocks adjacent titles held by a different owner', () => {
  const people = [{ id: 'a', name: 'Alphatest Betatest', context: [] },
    { id: 'b', name: 'Otherword Lastword', context: [], offices: [
      { office: 'police', status: 'substantive' as const, from: '2024-01-01', to: null }] }];
  const titled = { people, offices: [{ key: 'police', phrases: ['minister of police'] }] };
  const span = batch([row('Minister of Police Alphatest Betatest spoke.')], titled, []).records[0].spans[0];
  expect(span.target).toBeUndefined();
  expect(span.reason).toBe('NAMED_PERSON_OFFICE_CONFLICT');
  expect(span.group).toHaveLength(64);
});

it('ranks late frequent groups first and breaks ties by digest regardless of input order', () => {
  const counts = { b: 1, a: 1, c: 10 };
  const expected = [['c', 10], ['a', 1]];
  expect(rankGroups(counts, [], 148)).toEqual(expected);
  expect(rankGroups({ c: 10, a: 1, b: 1 }, [], 148)).toEqual(expected);
  expect(rankGroups(counts, ['c'], 149)).toEqual([['a', 1]]);
  expect(rankGroups(counts, [], 150)).toEqual([]);
});

it('flags a weak reason and gates only size and duration', () => {
  const links = Array.from({ length: 400 }, (_, i) => ({ id: String(i), stratum: 'rss/2025/' + (i < 200 ? 'A' : 'B'),
    accuracy: i < 30 ? 'wrong' : 'correct' }));
  expect(precision(sample(links, 'seed')).flaggedReasons).toEqual(['A']);
  const good = { projectedDays: 21, links: { A: 385 }, projectedGroups: 150 };
  expect(inventoryExit(good)).toBe(0);
  expect(inventoryExit({ projectedDays: 8, links: { A: 10386 }, projectedGroups: 334 })).toBe(0);
  for (const change of [{ projectedDays: 22 }, { links: { A: 384 } }])
    expect(inventoryExit({ ...good, ...change })).toBe(2);
  const ids = links.map(l => l.id);
  const draw = { n: 30, seed: 'a'.repeat(64) };
  expect(drawKeys(ids, draw)).toEqual(drawKeys([...ids].reverse(), draw));
  expect(drawKeys(ids, draw)).not.toEqual(drawKeys(ids, { ...draw, seed: 'b'.repeat(64) }));
});
