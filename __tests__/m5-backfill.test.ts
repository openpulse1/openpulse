import { expect, it } from 'vitest';
import { batch, precision, sample, type Anchor } from '../lib/entities/m5-backfill';

const moya = { id: 'moya', name: 'Nasiphi Moya', aliases: ['Nasiphi Moya'], context: ['tshwane'] };
const registry = { people: [moya], offices: [] };
const row = (text: string, key = 'articles/a') => ({ text, key, day: '2025-04-12' });
const source = row('Nasiphi Moya spoke in Tshwane.');
it('resumes on whole records, stops within budget and reproduces candidates', () => {
  const rows = Array.from({ length: 20 }, (_, i) => row(source.text, 'articles/' + String(i).padStart(2, '0')));
  const first = batch(rows, registry, [], '', 5120);
  expect(first.records).toHaveLength(1);
  expect(first.stopped).toBe(true);
  expect(batch(rows, registry, [], '', 5120)).toEqual(first);
  expect(batch(rows.slice(1), registry, [], first.after).records).toHaveLength(16);
  expect(batch(rows, registry, [], '', 512).after).toBe('');
  expect(() => batch(rows, registry, [], first.after)).toThrow();
});

it('keeps Nasiphi Moya one identity and sends missing facts and new people for review', () => {
  const [one, two, three] = batch([source, row('Nasiphi Moya spoke.', 'b'), row('Unknown Person spoke.', 'c')], registry, []).records;
  expect(one.spans.map(s => s.target)).toEqual(['moya']);
  expect(two.spans[0].target).toBeUndefined();
  expect(three.spans[0].target).toBeUndefined();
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
  expect(precision(groups).interval95?.[0]).toBeCloseTo(.99042, 4);
  expect(precision(sample([], 's')).status).toBe('INCOMPLETE');
  groups[1].selected[0].accuracy = null;
  expect(precision(groups).status).toBe('INCOMPLETE');
  groups[1].selected[0].accuracy = 'wrong';
  expect(precision(groups).status).toBe('FAIL');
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
