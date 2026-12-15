// tsx scripts/m3-acceptance.ts mentions.json sources.json NEW_DIRECTORY seed [review.json]
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { loadPublishedRegistry } from '../azure/scheduler/src/discovery/worker';
import { decodeCompactRecord, type EncodedRecord } from '../lib/entities/discovery-v2/compact';
import { personIs, type GoldenCheck, type GoldenCase } from '../lib/entities/discovery-v2/golden-score';
import cases from '../docs/phase-3/entity-intelligence/golden-set/cases-v1.json';
import checks from '../docs/phase-3/entity-intelligence/golden-set/discovery-checks-v1.json';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const limit = 8 * 1024 * 1024;
const job = z.string().regex(/^[1-9]\d*$/u);
const mentions = z.object({
  registries: z.array(z.unknown()).nonempty(),
  rows: z.array(z.object({ job, day: z.iso.date(), revision: z.string(), bytes: z.int().positive(),
    payload: z.custom<EncodedRecord>(p => !!p && typeof p === 'object') })).nonempty(),
});
const sources = z.array(z.object({ job, source: z.enum(['articles', 'official_document_versions']),
  recordId: z.string().min(1), text: z.string() }));
const label = z.strictObject({ start: z.int().nonnegative(), end: z.int().positive(),
  expected: z.union([z.uuid(), z.enum(['ambiguous', 'none', 'new'])]), allegation: z.boolean() });
const review = z.strictObject({ freeze: z.string(), records: z.array(z.strictObject({
  job, complete: z.literal(true), labels: z.array(label),
})) });

function safe(value: unknown) {
  if (/(?:^|[^\p{L}\d])(?:\d[\s-]*){12}\d(?![\p{L}\d])/u.test(JSON.stringify(value))) throw Error('PRIVATE_NUMBER');
}

function joinRecords(input: unknown, texts: unknown) {
  const { registries, rows } = mentions.parse(input);
  const registry = new Map(registries.map(value => {
    const r = loadPublishedRegistry(value);
    return [r.revision, r.registry] as const;
  }));
  const documents = sources.parse(texts);
  const byJob = new Map(documents.map(s => [s.job, s]));
  const seen = new Set<string>();
  if (registry.size !== registries.length || byJob.size !== rows.length || byJob.size !== documents.length) {
    throw Error('EXPORT_CARDINALITY');
  }
  return rows.map(row => {
    const r = decodeCompactRecord(row.payload);
    const source = byJob.get(row.job);
    const people = registry.get(row.revision);
    const key = r.source + '/' + r.recordId;
    if (!source || !people || seen.has(key) || source.source !== r.source || source.recordId !== r.recordId
      || hash(source.text) !== r.sourceSha256) throw Error('SOURCE_MISMATCH');
    byJob.delete(row.job);
    seen.add(key);
    const directory = new Map(people.people.map(p => [p.id, p.name]));
    const spans = r.entries.flatMap(entry => {
      const ids = entry.ref?.split('|') ?? [];
      const names = ids.map(id => directory.get(id));
      if (!entry.spans.length || names.some(n => !n) || (entry.level === 'resolved' ? ids.length !== 1
        : entry.level !== 'ambiguous' && ids.length > 0)) throw Error('BAD_REFERENCE');
      return entry.spans.map(([start, end]) => {
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > source.text.length) {
          throw Error('BAD_SPAN');
        }
        return { ...entry, start, end, names, raw: source.text.slice(start, end) };
      });
    });
    const risk = /\b(alleg\w*|accus\w*|corrupt\w*|implicat\w*|fraud|brib\w*|charg\w*)\b/iu.test(source.text);
    const disposition = ['ambiguous', 'resolved', 'new_candidate', 'unresolved'].find(l => spans.some(s => s.level === l))
      ?? (spans.length ? 'other' : 'empty');
    return { ...source, ...row, key, people, spans, risk, stratum: r.source + '/' + (risk ? 'risk/' : '') + disposition };
  });
}
type RecordRow = ReturnType<typeof joinRecords>[number];
type Span = RecordRow['spans'][number];
type Score = { linked: boolean; wrong: boolean; required: boolean; missed: boolean; ambiguous: boolean;
  abstained: boolean; critical: boolean };

function score(span: Span | undefined, expected: string, allegation: boolean): Score {
  const linked = span?.level === 'resolved';
  const wrong = linked && span.ref !== expected;
  const required = !['none', 'ambiguous'].includes(expected);
  const missed = required && (expected === 'new' ? span?.level !== 'new_candidate' : !linked);
  return { linked, wrong, required, missed, ambiguous: expected === 'ambiguous',
    abstained: span?.level === 'ambiguous' || span?.level === 'unresolved', critical: wrong && allegation };
}

function metrics(items: Score[]) {
  const count = (key: keyof Score) => items.filter(item => item[key]).length;
  const rate = (numerator: number, denominator: number) => ({ numerator, denominator,
    rate: denominator ? numerator / denominator : null });
  return { precision: rate(count('linked') - count('wrong'), count('linked')),
    falseMerge: rate(count('wrong'), items.length), missed: rate(count('missed'), count('required')),
    ambiguity: rate(items.filter(i => i.ambiguous && i.abstained).length, count('ambiguous')),
    critical: count('critical') };
}

function evidenceSpans(row: RecordRow, surface: string) {
  const wanted = surface.toLowerCase();
  const matches: { start: number; span?: Span }[] = row.spans
    .filter(s => s.surface.toLowerCase() === wanted || s.raw.toLowerCase() === wanted)
    .map(span => ({ start: span.start, span }));
  // Count omitted repetitions too. A surname inside a longer retained name is
  // not a standalone mention. Offsets always index the original UTF-16 text.
  const literal = surface.replace(/[.*+?^$()|[\]{}\\]/gu, '\\$&');
  for (const hit of row.text.matchAll(new RegExp('(?<![\\p{L}\\p{N}])' + literal + '(?![\\p{L}\\p{N}])', 'giu'))) {
    if (!row.spans.some(s => s.start <= hit.index && s.end >= hit.index + hit[0].length)) matches.push({ start: hit.index });
  }
  return matches;
}

function goldenArticle(row: RecordRow, check: GoldenCheck, scores: Score[]) {
  const matches = evidenceSpans(row, check.surface);
  if (!matches.length) return [{ outcome: 'NOT_IN_EVIDENCE' }];
  const exp = check.expect;
  let expected = 'none';
  if ('person' in exp || 'self' in exp) {
    const name = 'person' in exp ? exp.person : check.surface;
    const candidates = row.people.people.filter(p => personIs({ ...row.people, people: [p] }, p.id, name));
    if (candidates.length > 1) return [{ outcome: 'REVIEW_NONUNIQUE' }];
    expected = candidates[0]?.id ?? 'not_registered';
  } else if ('newCandidate' in exp) expected = 'new';
  return matches.map(({ span, start }) => {
    const result = (outcome: string) => ({ outcome, start });
    if ('kind' in exp && !span && exp.kind === 'photo_credit') return result('NOT_RETAINED');
    // All known golden wrong links block sign-off, regardless of risk keywords.
    const item = score(span, expected, true);
    if ('self' in exp) item.required = item.missed = false;
    if (!('kind' in exp) || item.linked) scores.push(item);
    if (item.wrong) return result('WRONG_PERSON');
    if (!span) return result('MISSED');
    if ('kind' in exp) return result(span.kind === exp.kind ? 'OK' : 'WRONG_KIND');
    if (span.kind !== 'person') return result('WRONG_KIND');
    return result(item.missed ? 'MISSED' : 'OK');
  });
}

function golden(rows: RecordRow[]) {
  const articles = new Map(rows.filter(r => r.source === 'articles').map(r => [r.recordId, r]));
  const selected = new Set<RecordRow>();
  const scores: Score[] = [];
  const results = [];
  for (const check of checks.checks as GoldenCheck[]) {
    const c = (cases.cases as GoldenCase[]).find(c => c.id === check.case)!;
    const ids = [...new Set(c.evidence?.flatMap(e => e.article_id ? [e.article_id] : []))];
    for (const article of ids.length ? ids : ['']) {
      const row = articles.get(article);
      const base = { case: check.case, surface: check.surface, article, expect: check.expect };
      if (!row) results.push({ ...base, outcome: 'NO_ARTICLE' });
      else {
        selected.add(row);
        for (const item of goldenArticle(row, check, scores)) results.push({ ...base, ...item });
      }
    }
  }
  const manual = cases.cases.filter(c => c.kind === 'identity' && !checks.checks.some(k => k.case === c.id)).map(c => c.id);
  return { selected, results, manual, metrics: metrics(scores) };
}

function sampleScores(sample: RecordRow[], value: unknown, freeze: string) {
  if (value === undefined) return null;
  const reviewed = review.parse(value);
  const remaining = new Map(sample.map(r => [r.job, r]));
  if (freeze !== reviewed.freeze) throw Error('REVIEW_DRIFT');
  const scores = reviewed.records.flatMap(record => {
    const row = remaining.get(record.job);
    if (!row) throw Error('REVIEW_DRIFT');
    remaining.delete(record.job);
    const pending = new Set(row.spans.filter(s => s.kind === 'person' || s.level === 'resolved'));
    const seen = new Set<string>();
    const items = record.labels.map(l => {
      const key = l.start + '-' + l.end;
      if (seen.has(key) || l.end > row.text.length || l.start >= l.end) throw Error('BAD_LABEL');
      seen.add(key);
      const span = row.spans.find(s => s.start === l.start && s.end === l.end);
      if (span) pending.delete(span);
      else if (l.expected === 'none') throw Error('BAD_LABEL');
      return score(span, l.expected, l.allegation);
    });
    if (pending.size) throw Error('INCOMPLETE_LABELS');
    return items;
  });
  if (remaining.size) throw Error('INCOMPLETE_REVIEW');
  return metrics(scores);
}

function sheet(rows: Set<RecordRow>, sample: RecordRow[], freeze: string) {
  const lines = ['# Private M3 review', '', 'Freeze ' + freeze, '',
    'Read the full record for omissions. Offsets are UTF-16, end exclusive. Check allegations even without a risk flag.'];
  const quote = (s: string) => '    ' + s.replace(/\s+/gu, ' ');
  for (const r of rows) {
    lines.push('', '## Job ' + r.job + ' · ' + r.stratum + (sample.includes(r) ? ' · sample' : ' · golden'), '',
      quote(r.key + ' · ' + r.payload.sourceDate + ' · ' + r.revision + ' · ' + r.payload.extraction), '',
      quote(r.text), '');
    if (!r.spans.length) lines.push('No retained mentions.');
    for (const s of r.spans) {
      lines.push(quote([s.start + '-' + s.end, s.raw, s.surface, s.kind, s.level, s.names.join(' / ') || '—',
        s.ref ?? '—', s.reasons.join(', ')].join(' · ')),
      quote(r.text.slice(Math.max(0, s.start - 100), s.end + 100)), '');
    }
  }
  return lines.join('\n');
}

export function acceptance(input: unknown, texts: unknown, seed: string, reviewed?: unknown) {
  if (!seed.trim()) throw Error('SEED_REQUIRED');
  safe([input, texts, seed, reviewed]);
  const rows = joinRecords(input, texts);
  const days = new Map<string, number>();
  const groups = new Map<string, RecordRow[]>();
  for (const row of rows) {
    days.set(row.day, (days.get(row.day) ?? 0) + row.bytes);
    const group = groups.get(row.stratum) ?? [];
    group.push(row);
    groups.set(row.stratum, group);
  }
  const rank = (r: RecordRow) => hash(JSON.stringify([seed, r.key]));
  const sample = [...groups.keys()].sort().flatMap(k => groups.get(k)!
    .sort((a, b) => rank(a).localeCompare(rank(b))).slice(0, 25));
  const frozen = hash(JSON.stringify([input, texts, seed, checks, cases, sample.map(r => r.job)]));
  const { selected, ...benchmark } = golden(rows);
  const report = { freeze: frozen, seed, exit: 'FOUNDER_REVIEW_REQUIRED',
    daily: [...days].sort().map(([day, bytes]) => ({ day, bytes, limit, withinBudget: bytes <= limit })),
    strata: [...groups].map(([stratum, group]) => ({ stratum, total: group.length, sampled: Math.min(25, group.length) })),
    golden: benchmark, sample: sampleScores(sample, reviewed, frozen) };
  const template = { freeze: frozen, records: sample.map(r => ({ job: r.job, complete: false,
    labels: r.spans.filter(s => s.kind === 'person' || s.level === 'resolved')
      .map(({ start, end }) => ({ start, end, expected: null, allegation: null })) })) };
  const markdown = sheet(new Set([...sample, ...selected]), sample, frozen);
  safe([report, template, markdown]);
  return { report, template, markdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [a, b, out, seed, labels] = process.argv.slice(2);
    const read = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));
    const result = acceptance(read(a), read(b), seed, labels ? read(labels) : undefined);
    mkdirSync(out, { mode: 0o700 });
    for (const [file, data] of Object.entries({ 'review.md': result.markdown, 'scores.json': result.report,
      'template.json': result.template })) {
      writeFileSync(join(out, file), typeof data === 'string' ? data : JSON.stringify(data, null, 2),
        { mode: 0o600, flag: 'wx' });
    }
  } catch {
    console.error('M3 acceptance failed. Check exports, review binding, privacy and output directory.');
    process.exitCode = 1;
  }
}
