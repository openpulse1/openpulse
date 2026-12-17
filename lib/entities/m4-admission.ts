import type { Registry } from './discovery-v2/resolve';
import type { EncodedEntry } from './discovery-v2/compact';
import { candidates, fingerprint, groupKey, groupLimit, normalize } from './review-admission';

export type Job = { id: string; day: string; pointer: string; publisher: string | null;
  entries: EncodedEntry[]; parked: boolean; unsafe: boolean };
type Choice = { key: string; ids: string[] };
type Rejection = { records: number; publishers: number };
export type Rejections = Record<string, Rejection>;
const privateNumber = /(?:\p{Nd}[\s.\-]*){12}\p{Nd}/u;

function reviewable(entry: EncodedEntry) {
  return entry[1] === 0 && [1, 2, 3].includes(entry[2]);
}

// SQL skips ASCII private numbers. Other Unicode digits or separators may
// pass its locale-specific check. Never send a digest for either form.
const asciiPrivate = /(?:\d[ \t\n\r\f\v.-]*){12}\d/u;

export function lookupKeys(value: string) {
  const name = normalize(value);
  return [...new Set([name, name.split(' ').at(-1)!])].filter(Boolean).map(fingerprint);
}

export function changedKeys(previous: Registry, current: Registry) {
  const old = new Map(previous.people.map(person => [person.id, JSON.stringify(person)]));
  return [...new Set(current.people.filter(person => old.get(person.id) !== JSON.stringify(person))
    .flatMap(person => [person.name, ...person.aliases ?? []].flatMap(lookupKeys)))].sort();
}

export function admission(job: Pick<Job, 'id' | 'entries'>, registry: Registry) {
  const unmatched: Record<string, string[]> = {};
  const choices: Record<string, Choice> = {};
  job.entries.forEach((entry, i) => {
    if (!reviewable(entry)) return;
    const [surface, , level, ref] = entry;
    if (asciiPrivate.test(surface)) return;
    const key = normalize(surface);
    if (!key || privateNumber.test(surface)) {
      unmatched[i + 1] = [];
      return;
    }
    const ids = candidates(registry, surface, level === 1 && ref ? ref.split('|') : []);
    if (ids.length) choices[i + 1] = { key: groupKey(key, ids), ids };
    else unmatched[i + 1] = lookupKeys(surface);
  });
  return { id: job.id, choices, unmatched };
}

type Evidence = { name: string; records: Set<string>; publishers: Set<string>; examples: string[] };

export function shortlist(jobs: Job[], registry: Registry, rejected: Rejections = {}) {
  const evidence = new Map<string, Evidence>();
  for (const job of jobs) {
    if (job.unsafe || !job.publisher?.trim() || privateNumber.test(job.pointer + ' ' + job.publisher)) continue;
    for (const entry of job.entries) {
      const [name, , level, , , spans] = entry;
      if (level !== 3 || !reviewable(entry) || !normalize(name) || privateNumber.test(name)
        || candidates(registry, name).length) continue;
      const key = fingerprint(normalize(name));
      const item: Evidence = evidence.get(key) ?? { name, records: new Set(), publishers: new Set(), examples: [] };
      if (item.records.has(job.pointer)) continue;
      item.records.add(job.pointer);
      item.publishers.add(job.publisher.trim().replace(/\s+/gu, ' ').toLowerCase());
      const example = job.pointer + '#' + spans[0] + '-' + spans[1];
      if (item.examples.length < 3 && !privateNumber.test(example)) item.examples.push(example);
      evidence.set(key, item);
    }
  }
  return [...evidence].map(([key, e]) => ({ key, name: e.name, examples: e.examples,
    records: e.records.size, publishers: e.publishers.size }))
    .filter(e => e.records >= 3 && e.publishers >= 2 && (!rejected[e.key] ||
      (e.records >= rejected[e.key].records + 2 && e.publishers > rejected[e.key].publishers)))
    .sort((a, b) => b.publishers - a.publishers || b.records - a.records || a.key.localeCompare(b.key))
    .slice(0, 25);
}

// The weekly ranking is recalculated through each day's close. Ticket and
// group counts are daily additions, with no assumed founder closures.
export function workload(jobs: Job[], registry: Registry, firstDay: string) {
  const known = new Set<string>();
  const week: Job[] = [];
  return Array.from({ length: 7 }, (_, i) => {
    const day = new Date(Date.parse(firstDay) + i * 86400000).toISOString().slice(0, 10);
    let groups = 0, parked = 0, overflow = 0;
    for (const job of jobs.filter(j => j.day === day)) {
      week.push(job);
      if (job.parked) parked++;
      for (const choice of Object.values(admission(job, registry).choices)) {
        if (known.has(choice.key)) continue;
        known.add(choice.key);
        if (known.size <= groupLimit) groups++;
        else overflow++;
      }
    }
    return { day, tickets: parked + groups, groups, parked, overflow, shortlist: shortlist(week, registry).length };
  });
}
