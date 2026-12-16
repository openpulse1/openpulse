import { createHash } from 'node:crypto';
import { questionAnchorProblem } from './matters';
import { EXTRACTION_VERSION } from './discovery-v2/extract';
import { GENERIC_CONTEXT, RESOLVER_VERSION, resolveOfficePhrases, resolveRecord, type Registry } from './discovery-v2/resolve';

export const version = ['m5-v3', EXTRACTION_VERSION, RESOLVER_VERSION].join('/');
export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export const reasons = ['blank', 'oversized', 'digits', 'changed', 'deleted'] as const;
export type Hold = typeof reasons[number];
type Clear = { key: string; day: string; text: string; hold?: null };
export type Source = Clear | { key: string; day: string; text: null; hold: Hold };
export const heldBytes = 768;
export function charge(count: number) { return count ? 1152 + 4096 * count : 0; }
export type Anchor = { id: string; authority: string; jurisdiction: string; kind: string; reference: string; anchor: string };
type Span = { start: number; end: number; reason: string; candidates: readonly string[];
  kind: 'person' | 'matter'; target?: string; anchor?: string };

function bounded(text: string, token: string) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![\\p{L}\\p{N}])' + escaped + '(?![\\p{L}\\p{N}])', 'iu').test(text);
}

function confirmation(text: string, start: number, end: number, person: Registry['people'][number],
  offices: ReturnType<typeof resolveOfficePhrases>) {
  const title = offices.find(o => o.end < start && /^\s+$/u.test(text.slice(o.end, start)));
  if (title) return title.resolution.level === 'resolved' && title.resolution.personId === person.id
    ? 'DATED_TITLE' : null;
  // Never use an undated body or portfolio keyword to bypass an office window.
  if (person.offices?.length) return null;
  const nearby = text.slice(Math.max(0, start - 100), start).split(/[.!?\n]/u).at(-1)!
    + ' ' + text.slice(end, end + 100).split(/[.!?\n]/u)[0];
  return person.context.some(c => c && !GENERIC_CONTEXT.has(c) && bounded(nearby, c)) ? 'LOCAL_CONTEXT' : null;
}

function people(source: Clear, registry: Registry) {
  const spans: Span[] = [];
  const record = { text: source.text, date: source.day };
  const offices = resolveOfficePhrases(registry, record);
  for (const { mention, resolution: r } of resolveRecord(record, registry)) {
    if (r.level === 'never_resolved' || r.level === 'not_a_person') continue;
    const { start, end } = mention;
    const span: Span = { start, end, kind: 'person', reason: r.reasons.join('/'),
      candidates: r.level === 'ambiguous' ? r.candidates : [] };
    if (r.level === 'resolved') {
      const person = registry.people.find(p => p.id === r.personId);
      if (!person) throw Error('MISSING_BINDING');
      const fact = confirmation(source.text, start, end, person, offices);
      span.candidates = [person.id];
      if (fact) span.target = person.id;
      span.reason += '/' + (fact ?? 'NEEDS_CONFIRMATION');
    }
    spans.push(span);
  }
  return spans;
}

function referenceTokens(a: Anchor) {
  if (questionAnchorProblem(a.kind, a.reference)) return [];
  const tokens = a.reference.split(/[\s/.-]+/u).filter(Boolean);
  return tokens.every(t => /^[\p{L}\p{N}]+$/u.test(t)) ? tokens : [];
}

function matters(text: string, anchors: Anchor[]) {
  const hits = new Map<string, Span>();
  for (const a of anchors) {
    const tokens = referenceTokens(a);
    if (!tokens.length) continue;
    const pattern = new RegExp('(?<![\\p{L}\\p{N}/-])' + tokens.join('[\\s/.-]+') + '(?![\\p{L}\\p{N}/-])', 'giu');
    for (const hit of text.matchAll(pattern)) {
      const start = hit.index, end = start + hit[0].length;
      const clause = text.slice(Math.max(0, start - 180), start).split(/[.!?;\n]/u).at(-1)!;
      const matches = [a.authority, a.jurisdiction, a.kind].every(t => bounded(clause, t));
      const key = start + ':' + end;
      const old = hits.get(key);
      if (old && !matches) continue;
      const span: Span = { start, end, candidates: [], kind: 'matter', reason: 'INCOMPLETE_ANCHOR' };
      if (matches && (old?.target || old?.reason === 'CONFLICTING_ANCHORS')) span.reason = 'CONFLICTING_ANCHORS';
      else if (matches) Object.assign(span, { target: a.id, anchor: a.anchor, reason: 'HARD_ANCHOR' });
      hits.set(key, span);
    }
  }
  return [...hits.values()];
}

// A hit only permits extraction. Never infer a link from a token.
const words = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .match(/[\p{L}\p{N}]+/gu) ?? [];
export function possibleMatch(registry: Registry, anchors: Anchor[]) {
  const tokens = new Set<string>();
  function add(label: string) {
    const last = words(label).at(-1);
    if (last) tokens.add(last);
  }
  for (const p of registry.people) {
    for (const label of [p.name, ...p.aliases ?? []]) {
      add(label);
      add(label.replace(/['‘’][^'‘’\s]+(?: [^'‘’\s]+)?['‘’]/gu, ' '));
    }
  }
  for (const office of registry.offices) office.phrases.forEach(add);
  for (const anchor of anchors) add(anchor.reference);
  return (text: string) => words(text).some(token => tokens.has(token));
}

export function batch(rows: Source[], registry: Registry, anchors: Anchor[], after = '', budget = 1048576, measureOnly = false) {
  if (!Number.isSafeInteger(budget) || budget < 0 || (!measureOnly && budget > 1048576)) throw Error('INVALID_BUDGET');
  const records = [];
  const possible = possibleMatch(registry, anchors);
  let skipped = 0;
  let bytes = 0;
  for (const row of rows.slice(0, 256)) {
    if (row.key <= after) throw Error('SOURCE_ORDER');
    if (row.hold != null) {
      if (!reasons.includes(row.hold) || row.text != null) throw Error('UNKNOWN_HOLD');
      if (bytes + heldBytes > budget) break;
      bytes += heldBytes;
      records.push({ key: row.key, day: row.day, hold: row.hold, spans: [] as Span[] });
      after = row.key;
      continue;
    }
    if (!row.text?.trim() || Buffer.byteLength(row.text) > 65536 ||
        /(?:\d[ .-]*){12}\d/u.test(row.text)) throw Error('UNCLASSIFIED_SOURCE');
    const extract = possible(row.text);
    const spans = extract ? [...people(row, registry), ...matters(row.text, anchors)] : [];
    const cost = charge(spans.length);
    if (bytes + cost > budget) break;
    if (!extract) skipped++;
    bytes += cost;
    records.push({ key: row.key, day: row.day, digest: hash(row.text), spans });
    after = row.key;
  }
  return { records, after, bytes, skipped, stopped: records.length < rows.length };
}

export type Link = { id: string; stratum: string; accuracy?: string | null };
export function sample(frame: Link[], seed: string) {
  if (!seed.trim() || new Set(frame.map(l => l.id)).size !== frame.length) throw Error('INVALID_FRAME');
  const groups = new Map<string, Link[]>();
  for (const link of frame) {
    const group = groups.get(link.stratum) ?? [];
    group.push(link);
    groups.set(link.stratum, group);
  }
  return [...groups.keys()].sort().map(stratum => {
    const group = groups.get(stratum)!;
    const n = Math.ceil(385 * group.length / frame.length);
    const selected = group.map(link => ({ link, rank: hash(seed + ':' + link.id) }))
      .sort((a, b) => a.rank < b.rank ? -1 : 1).slice(0, n).map(r => r.link);
    return { stratum, size: group.length, selected };
  });
}

export function precision(groups: ReturnType<typeof sample>) {
  const population = groups.reduce((n, g) => n + g.size, 0);
  const strata = groups.map(({ stratum, size, selected }) => ({ stratum, size, sampled: selected.length,
    correct: selected.filter(l => l.accuracy === 'correct').length,
    wrong: selected.filter(l => l.accuracy === 'wrong').length }));
  const sampled = strata.reduce((n, s) => n + s.sampled, 0);
  const base = { population, sampled, strata };
  if (!sampled || strata.some(s => s.correct + s.wrong !== s.sampled))
    return { ...base, precision: null, interval95: null, status: 'INCOMPLETE' };
  const estimate = strata.reduce((v, s) => v + s.size / population * s.correct / s.sampled, 0);
  const observed = strata.every(s => !s.wrong) ? 1 : Math.min(1, estimate);
  // Weighted without-replacement Chernoff bound. See the plan for the proof.
  const effective = Math.min(...strata.map(s => s.sampled * population / s.size));
  const lower = population === sampled ? observed : lower95(observed, effective);
  const interval95 = [lower, population === sampled ? observed : 1];
  if (sampled < 385) return { ...base, precision: observed, interval95, status: 'INCOMPLETE' };
  return { ...base, precision: observed, interval95, status: lower >= .97 ? 'PRECISION_MET' : 'FAIL' };
}

function lower95(observed: number, effective: number) {
  let lower = 0, upper = observed;
  for (let i = 0; i < 64 && observed > 0; i++) {
    const p = (lower + upper) / 2;
    const kl = observed * Math.log(observed / p)
      + (observed === 1 ? 0 : (1 - observed) * Math.log((1 - observed) / (1 - p)));
    if (effective * kl >= Math.log(20)) lower = p;
    else upper = p;
  }
  return lower;
}
