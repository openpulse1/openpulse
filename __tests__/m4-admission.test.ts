import { expect, it } from 'vitest';
import { admission, changedKeys, lookupKeys, shortlist, workload, type Job } from '../lib/entities/m4-admission';
import { candidates, groupKey, normalize } from '../lib/entities/review-admission';
import { batch } from '../lib/entities/m5-backfill';

const registry = { people: [
  { id: 'a', name: 'Alphatest Betatest', aliases: ['Aliasword'], context: [] },
  { id: 'b', name: 'Othertest Betatest', aliases: [], context: [] },
], offices: [] };
function job(i: number, name = 'Unregistered Exampleword'): Job {
  return { id: String(i), day: '2026-12-14', publisher: 'outlet' + (i % 2), pointer: 'articles/fixture-' + i,
    parked: false, unsafe: false, entries: [[name, 0, 3, null, [2], [0, 5]]] };
}

it('shares normalized surname, exact and alias choices with history without resolving a refusal', () => {
  expect(candidates(registry, 'Bétatest')).toEqual(['a', 'b']);
  expect(candidates(registry, 'Alphatest Betatest')).toEqual(['a']);
  expect(candidates(registry, 'Aliasword')).toEqual(['a']);
  expect(candidates(registry, 'Unknown Betatest')).toEqual([]);
  const input = job(1, 'Betatest');
  const choice = admission(input, registry).choices[1];
  const span = batch([{ key: 'x', text: 'Betatest spoke.', day: input.day }], registry, []).records[0].spans[0];
  expect(span.group).toBe(choice.key);
  expect(span.target).toBeUndefined();
  expect(groupKey(normalize('BETATEST'), ['b', 'a'])).toBe(choice.key);
  expect(groupKey(normalize('BETATEST'), ['a'])).not.toBe(choice.key);
});

it('withholds private material, deduplicates records and needs independent publishers', () => {
  const jobs = [job(1), job(2), job(3)];
  expect(shortlist([...jobs.slice(0, 2), jobs[0]], registry)).toHaveLength(0);
  expect(shortlist(jobs.map(j => ({ ...j, publisher: 'same' })), registry)).toHaveLength(0);
  expect(shortlist(jobs.map(j => ({ ...j, unsafe: true })), registry)).toHaveLength(0);
  expect(shortlist(jobs.map((_, i) => job(i, '0'.repeat(13))), registry)).toHaveLength(0);
  const lead = shortlist(jobs, registry)[0];
  expect(lead.records).toBe(3);
  expect(lead.examples).toHaveLength(3);
  const rejected = { [lead.key]: { records: 3, publishers: 2 } };
  expect(shortlist([...jobs, job(4), job(5)], registry, rejected)).toHaveLength(0);
  expect(shortlist([...jobs, job(4), { ...job(5), publisher: 'third' }], registry, rejected)).toHaveLength(1);
});

it('ranks at most 25 and emits aggregate daily workload only', () => {
  const jobs = Array.from({ length: 30 }, (_, i) => [1, 2, 3].map(j => job(i * 10 + j, 'Fixture ' + i))).flat();
  jobs.push({ ...job(401, 'Fixture 7'), publisher: 'third' }, job(402, 'Betatest'), job(403, 'Betatest'));
  const list = shortlist(jobs, registry);
  expect(list).toHaveLength(25);
  expect(list[0].publishers).toBe(3);
  const report = workload(jobs, registry, '2026-12-14');
  expect(report[0]).toMatchObject({ groups: 1, tickets: 1, shortlist: 25 });
  expect(JSON.stringify(report)).not.toMatch(/fixture|articles|publisher/iu);
});

it('compares changed people including aliases and indexes only unmatched digest pairs', () => {
  const current = { ...registry, people: [{ ...registry.people[0], aliases: ['Other Newalias'] }, registry.people[1]] };
  expect(changedKeys(registry, registry)).toEqual([]);
  expect(changedKeys(registry, current)).toEqual([...lookupKeys(registry.people[0].name), ...lookupKeys('Other Newalias')].sort());
  const record = job(1);
  const plan = admission(record, registry);
  expect(plan.unmatched[1]).toEqual(lookupKeys(record.entries[0][0]));
  expect(JSON.stringify(plan)).not.toContain(record.entries[0][0]);
});
