import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { load } from 'cheerio';
import { z } from 'zod';
import { stableJson } from './discovery';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const label = z.string().trim().min(1).max(500);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, 'INVALID_CALENDAR_DATE');
const timestamp = z.iso.datetime({ offset: true });
const webUrl = z.url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash;
}, 'INVALID_SOURCE_URL');
const artifactSchema = z.object({ path: label, sha256: digest, bytes: z.number().int().nonnegative() }).strict();
const cohortSchema = z.object({
  version: z.literal(1), expected_count: z.number().int().min(1).max(500),
  targets: z.array(z.object({ canonical_id: z.uuid().nullable(), candidate_id: digest.optional(), canonical_name: label,
    entity_type: z.literal('person') }).passthrough().refine(row => row.canonical_id !== null || row.candidate_id !== undefined,
    'RESEARCH_TARGET_REFERENCE_REQUIRED')).min(1).max(500),
}).passthrough();
export const personResearchSourceSchema = z.object({
  source_id: label, requested_url: webUrl, final_url: webUrl, publisher: label, editorial_group: label,
  source_class: z.enum(['official', 'organization_primary', 'court_record', 'reputable_secondary', 'other']), title: label,
  collected_at: timestamp, published_at: day.nullable(), http_status: z.literal(200), content_type: label,
  raw_path: label, raw_sha256: digest, text_path: label, text_sha256: digest,
}).strict();
export const personResearchEntitySchema = z.object({
  canonical_id: z.uuid().nullable(), candidate_id: digest.optional(), canonical_name: label, disposition: z.enum(['supported', 'ambiguous', 'unresolved']),
  authority: z.object({ namespace: z.enum(['za-parliament-person', 'za-government-person', 'za-official-person', 'source-profile']),
    authority_id: label, profile_url: webUrl, source_id: label }).strict().nullable(),
  checks: z.array(z.object({ source_id: label, purpose: z.enum(['identity', 'office', 'historical_identity']),
    passages: z.array(z.object({ quote: z.string().trim().min(3).max(4000) }).strict()).min(1).max(10),
  }).strict()).max(10),
  claims: z.array(z.object({ kind: z.enum(['identity', 'alias', 'office', 'appointment_announced', 'effective_start', 'departure', 'party_affiliation', 'legal_status']),
    value: label, valid_from: day.nullable(), valid_to: day.nullable(), source_ids: z.array(label).min(1).max(10),
  }).strict()).max(50),
  notes: z.array(z.string().max(4000)).max(50), gaps: z.array(z.string().max(4000)).max(50),
}).strict();
const manifestSchema = z.object({
  version: z.literal('person-research-v1'), target_file_sha256: digest, collected_at: timestamp,
  target_count: z.number().int().min(1).max(500), source_count: z.number().int().nonnegative().max(5000),
  counts: z.object({ supported: z.number().int().nonnegative(), ambiguous: z.number().int().nonnegative(),
    unresolved: z.number().int().nonnegative() }).strict(), files: z.array(artifactSchema).min(4).max(15010),
}).passthrough();
export type PersonResearchEntity = z.infer<typeof personResearchEntitySchema>;
export type PersonResearchSource = z.infer<typeof personResearchSourceSchema>;
export interface PersonResearchAssessment {
  canonicalId: string | null; candidateId: string | null; canonicalName: string; candidateSha256: string;
  state: 'ready_for_identity_review' | 'ambiguous' | 'needs_evidence'; reasons: string[];
  authority: PersonResearchEntity['authority']; sourceChecks: number; distinctPublishers: number;
  reviewNotes: string[];
  sources: Array<{ sourceId: string; url: string; publisher: string; sha256: string }>;
}

function hash(value: Uint8Array | string) { return createHash('sha256').update(value).digest('hex'); }
function normalized(value: string) { return value.normalize('NFC').replace(/\s+/gu, ' ').trim(); }
function containsClaim(quote: string, value: string): boolean {
  const text = normalized(quote);
  if (text.includes(normalized(value))) return true;
  if (!day.safeParse(value).success) return false;
  const [year, month, date] = value.split('-').map(Number);
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const full = months[month - 1], short = full.slice(0, 3);
  return [full, short].some(name => new RegExp(`\\b0?${date}(?:st|nd|rd|th)? ${name} ${year}\\b|\\b${name} 0?${date},? ${year}\\b`, 'iu').test(text));
}
function official(url: string) {
  const host = new URL(url).hostname.toLowerCase();
  return host === 'gov.za' || host.endsWith('.gov.za') || ['pprotect.org', 'www.pprotect.org', 'agsa.co.za', 'www.agsa.co.za'].includes(host);
}
/** Editorial ownership remains a review question; these keys prevent obvious same-host inflation. */
function publisherKey(source: PersonResearchSource) {
  const host = new URL(source.final_url).hostname.toLowerCase().replace(/^www\./, '');
  return host;
}
function readable(raw: Buffer, source: PersonResearchSource): string | null {
  if (!/^text\/(?:html|plain)\b|^application\/xhtml\+xml\b/i.test(source.content_type)) return null;
  const decoded = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  if (/^text\/plain\b/i.test(source.content_type)) return normalized(decoded);
  const $ = load(decoded);
  $('script,style,noscript,template,svg').remove();
  // Keep separators between blocks and inline nodes, including text split by emphasis.
  $('*').each((_index, node) => { $(node).prepend(' ').append(' '); });
  return normalized($('body').text());
}
export function personResearchArtifactReader(directory: string) {
  const base = realpathSync(directory);
  return (path: string, maximum = 8_000_000): Buffer => {
    if (isAbsolute(path) || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('RESEARCH_ARTIFACT_PATH_REJECTED');
    }
    const target = resolve(base, path), rel = relative(base, target);
    if (rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('RESEARCH_ARTIFACT_PATH_REJECTED');
    let current = base;
    for (const part of rel.split(sep)) {
      current = resolve(current, part);
      if (lstatSync(current).isSymbolicLink()) throw new Error('RESEARCH_ARTIFACT_SYMLINK_REJECTED');
    }
    const info = lstatSync(target);
    if (!info.isFile() || info.size > maximum) throw new Error('RESEARCH_ARTIFACT_SIZE_REJECTED');
    return readFileSync(target);
  };
}
function jsonLines<T>(raw: Buffer, schema: z.ZodType<T>): T[] {
  return new TextDecoder('utf-8', { fatal: true }).decode(raw).split(/\r?\n/u).filter(line => line.trim())
    .map(line => schema.parse(JSON.parse(line)));
}
function unique(values: readonly string[], reason: string) {
  if (new Set(values).size !== values.length) throw new Error(reason);
}
function validateClaims(row: PersonResearchEntity, textBySource: ReadonlyMap<string, string>, reasons: Set<string>) {
  const checks = new Map(row.checks.map(check => [check.source_id, check]));
  for (const claim of row.claims) {
    if (claim.valid_from && claim.valid_to && claim.valid_to < claim.valid_from) reasons.add('claim_date_order_invalid');
    if (new Set(claim.source_ids).size !== claim.source_ids.length) reasons.add('duplicate_claim_source');
    for (const id of claim.source_ids) {
      const check = checks.get(id), text = textBySource.get(id);
      if (!check || !text) { reasons.add('claim_source_not_checked'); continue; }
      if (!check.passages.some(p => containsClaim(p.quote, claim.value))) reasons.add('claim_value_not_in_cited_passage');
      if ([claim.valid_from, claim.valid_to].some(date => date && !check.passages.some(p => containsClaim(p.quote, date)))) {
        reasons.add('claim_interval_date_not_in_cited_passage');
      }
    }
    if (['appointment_announced', 'effective_start', 'departure'].includes(claim.kind) && !day.safeParse(claim.value).success) {
      reasons.add('dated_claim_requires_explicit_day');
    }
    // These semantic distinctions are retained for review, never converted into role intervals here.
  }
}
function authorityProblem(authority: NonNullable<PersonResearchEntity['authority']>, source: PersonResearchSource | undefined) {
  if (!source) return 'authority_source_missing';
  if (authority.profile_url !== source.final_url) return 'authority_profile_not_retained';
  if (authority.namespace === 'source-profile') {
    return authority.authority_id === authority.profile_url ? null : 'source_profile_uri_required';
  }
  if (source.source_class !== 'official' || !official(source.final_url)) return 'official_authority_source_required';
  const url = new URL(authority.profile_url);
  if (authority.namespace === 'za-parliament-person') {
    const id = /^\/person-details\/([1-9]\d*)\/?$/u.exec(url.pathname)?.[1];
    if (!['parliament.gov.za', 'www.parliament.gov.za'].includes(url.hostname) || id !== authority.authority_id) return 'parliament_authority_id_mismatch';
  } else if (authority.authority_id !== authority.profile_url) return 'official_profile_uri_required';
  return null;
}
function assess(row: PersonResearchEntity, sources: ReadonlyMap<string, PersonResearchSource>, raw: ReadonlyMap<string, Buffer>,
  rendered: ReadonlyMap<string, string | null>, retainedText: ReadonlyMap<string, string>, now: number): PersonResearchAssessment {
  const reasons = new Set<string>(), checked = row.checks.flatMap(check => {
    const source = sources.get(check.source_id);
    if (!source) { reasons.add('check_source_missing'); return []; }
    const text = retainedText.get(check.source_id)!, derived = rendered.get(check.source_id);
    if (!derived) reasons.add('source_format_requires_reviewed_extractor');
    for (const passage of check.passages) {
      const quote = normalized(passage.quote);
      if (!normalized(text).includes(quote)) reasons.add('quote_not_in_retained_text');
      if (derived && !derived.includes(quote)) reasons.add('quote_not_in_retained_response');
    }
    const collected = Date.parse(source.collected_at);
    if (collected > now || now - collected >= 30 * 86_400_000) reasons.add('source_collection_stale_or_future');
    if (source.published_at && Date.parse(source.published_at) > collected) reasons.add('source_publication_after_collection');
    if (source.source_class === 'official' && !official(source.final_url)) reasons.add('official_publisher_requires_policy');
    return [source];
  });
  const ids = checked.map(source => source.source_id);
  if (new Set(ids).size !== ids.length) reasons.add('duplicate_check_source');
  if (new Set(checked.map(source => source.final_url)).size < 3 || new Set(checked.map(source => source.raw_sha256)).size < 3) reasons.add('three_distinct_sources_required');
  // A single publisher or identical copied quotations cannot be inflated into three independent checks.
  const publishers = new Set(checked.map(publisherKey));
  const editors = new Set(checked.map(source => normalized(source.editorial_group).toLowerCase()));
  if (publishers.size < 2 || editors.size < 2) reasons.add('independent_publisher_check_required');
  const primary = checked.filter(source => source.source_class === 'official' && official(source.final_url)
    || source.source_class === 'organization_primary' || source.source_class === 'court_record');
  if (!primary.length && (publishers.size < 3 || editors.size < 3)) reasons.add('primary_or_three_independent_publishers_required');
  if (checked.some(source => source.source_class === 'other' || /(?:^|\.)wikipedia\.org$/u.test(new URL(source.final_url).hostname))) reasons.add('supporting_source_requires_review');
  const quotes = row.checks.map(check => normalized(check.passages.map(p => p.quote).join(' ')));
  if (new Set(quotes).size < 3) reasons.add('repeated_passages_require_independence_review');
  const nameChecks = row.checks.filter(check => check.passages.some(p => normalized(p.quote).toLowerCase().includes(normalized(row.canonical_name).toLowerCase())));
  if (nameChecks.length < 2) reasons.add('canonical_name_needs_two_source_checks');
  if (row.authority) {
    const problem = authorityProblem(row.authority, sources.get(row.authority.source_id));
    if (problem) reasons.add(problem);
    if (!ids.includes(row.authority.source_id)) reasons.add('authority_source_not_checked');
  }
  validateClaims(row, retainedText, reasons);
  const evidence = checked.map(source => ({ source, rawSha256: hash(raw.get(source.source_id)!) }));
  let state: PersonResearchAssessment['state'] = 'needs_evidence';
  if (row.disposition === 'ambiguous') state = 'ambiguous';
  else if (row.disposition === 'supported' && reasons.size === 0) state = 'ready_for_identity_review';
  return { canonicalId: row.canonical_id, candidateId: row.candidate_id ?? null, canonicalName: row.canonical_name,
    candidateSha256: hash(stableJson({ row, evidence })),
    state,
    reasons: [...reasons].sort(), authority: row.authority, sourceChecks: checked.length, distinctPublishers: publishers.size,
    reviewNotes: [...row.notes, ...row.gaps, ...(!row.authority ? ['No external authority identifier supplied; review the source-backed identity directly.'] : [])],
    sources: checked.map(source => ({ sourceId: source.source_id, url: source.final_url, publisher: source.publisher, sha256: source.raw_sha256 })) };
}

/** Revalidate a complete retained batch. This checks artifacts, never grants identity publication. */
export function auditPersonResearch(directory: string, targetFile: string, now = Date.now()) {
  if (!Number.isFinite(now)) throw new Error('INVALID_RESEARCH_CLOCK');
  const read = personResearchArtifactReader(directory), manifestBytes = read('manifest.json', 4_000_000);
  const manifest = manifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')));
  const targetBytes = readFileSync(targetFile);
  if (hash(targetBytes) !== manifest.target_file_sha256) throw new Error('RESEARCH_TARGET_HASH_MISMATCH');
  const cohort = cohortSchema.parse(JSON.parse(targetBytes.toString('utf8')));
  if (cohort.targets.length !== cohort.expected_count || manifest.target_count !== cohort.expected_count) throw new Error('RESEARCH_TARGET_COUNT_MISMATCH');
  const reference = (row: { canonical_id: string | null; candidate_id?: string }) => row.canonical_id ?? row.candidate_id!;
  unique(cohort.targets.map(reference), 'DUPLICATE_RESEARCH_TARGET');
  unique(manifest.files.map(file => file.path), 'DUPLICATE_RESEARCH_ARTIFACT');
  const listed = new Map<string, Buffer>();
  let total = 0;
  for (const file of manifest.files) {
    if (file.path === 'manifest.json') throw new Error('RESEARCH_MANIFEST_SELF_REFERENCE');
    const bytes = read(file.path);
    total += bytes.length;
    if (total > 256_000_000) throw new Error('RESEARCH_PACKAGE_TOO_LARGE');
    if (bytes.length !== file.bytes || hash(bytes) !== file.sha256) throw new Error('RESEARCH_ARTIFACT_HASH_MISMATCH');
    listed.set(file.path, bytes);
  }
  for (const required of ['entities.jsonl', 'sources.jsonl', 'REVIEW.md', 'unresolved.jsonl']) {
    if (!listed.has(required)) throw new Error('RESEARCH_REQUIRED_ARTIFACT_MISSING');
  }
  const entities = jsonLines(listed.get('entities.jsonl')!, personResearchEntitySchema);
  const sources = jsonLines(listed.get('sources.jsonl')!, personResearchSourceSchema);
  if (entities.length !== cohort.expected_count || sources.length !== manifest.source_count) throw new Error('RESEARCH_ROW_COUNT_MISMATCH');
  unique(entities.map(reference), 'DUPLICATE_RESEARCH_ENTITY');
  unique(sources.map(row => row.source_id), 'DUPLICATE_RESEARCH_SOURCE');
  const targets = new Map(cohort.targets.map(target => [reference(target), target.canonical_name]));
  for (const row of entities) {
    if (targets.get(reference(row)) !== row.canonical_name) throw new Error('RESEARCH_CANONICAL_IDENTITY_CHANGED');
  }
  for (const disposition of ['supported', 'ambiguous', 'unresolved'] as const) {
    if (entities.filter(row => row.disposition === disposition).length !== manifest.counts[disposition]) throw new Error('RESEARCH_DISPOSITION_COUNT_MISMATCH');
  }
  const unresolved = jsonLines(listed.get('unresolved.jsonl')!, z.object({ canonical_id: z.uuid().nullable(), candidate_id: digest.optional() }).passthrough());
  const expectedUnresolved = entities.filter(row => row.disposition !== 'supported').map(reference).sort();
  if (stableJson(unresolved.map(reference).sort()) !== stableJson(expectedUnresolved)) throw new Error('RESEARCH_UNRESOLVED_COVERAGE_MISMATCH');
  const raw = new Map<string, Buffer>(), text = new Map<string, string>(), rendered = new Map<string, string | null>();
  for (const source of sources) {
    const sourceBytes = listed.get(source.raw_path), textBytes = listed.get(source.text_path);
    if (!sourceBytes || !textBytes) throw new Error('RESEARCH_SOURCE_NOT_IN_MANIFEST');
    if (hash(sourceBytes) !== source.raw_sha256 || hash(textBytes) !== source.text_sha256) throw new Error('RESEARCH_SOURCE_HASH_MISMATCH');
    raw.set(source.source_id, sourceBytes);
    text.set(source.source_id, new TextDecoder('utf-8', { fatal: true }).decode(textBytes));
    rendered.set(source.source_id, readable(sourceBytes, source));
  }
  const sourceMap = new Map(sources.map(source => [source.source_id, source]));
  const entries = entities.map(row => assess(row, sourceMap, raw, rendered, text, now));
  const counts = { targets: cohort.expected_count, readyForIdentityReview: entries.filter(entry => entry.state === 'ready_for_identity_review').length,
    ambiguous: entries.filter(entry => entry.state === 'ambiguous').length, needsEvidence: entries.filter(entry => entry.state === 'needs_evidence').length };
  return { version: 'person-research-audit-v1' as const, manifestSha256: hash(manifestBytes), targetSha256: hash(targetBytes),
    counts, sources: sources.length, entries, clientPublicationEligible: false as const, productionWrites: 0 as const, providerCalls: 0 as const };
}

/** The retained register replays the same evidence checks without filesystem access. */
export function assessRetainedPersonEvidence(entity: PersonResearchEntity,
  inputs: Array<{ source: PersonResearchSource; raw: string; text: string }>, now: number): PersonResearchAssessment {
  const row = personResearchEntitySchema.parse(entity);
  const sources = new Map<string, PersonResearchSource>(), raw = new Map<string, Buffer>();
  const rendered = new Map<string, string | null>(), text = new Map<string, string>();
  for (const input of inputs) {
    const source = personResearchSourceSchema.parse(input.source), bytes = Buffer.from(input.raw, 'utf8');
    if (sources.has(source.source_id)) throw new Error('DUPLICATE_RESEARCH_SOURCE');
    if (bytes.length > 2_000_000 || Buffer.byteLength(input.text) > 2_000_000
      || hash(bytes) !== source.raw_sha256 || hash(input.text) !== source.text_sha256) throw new Error('RESEARCH_SOURCE_HASH_MISMATCH');
    sources.set(source.source_id, source); raw.set(source.source_id, bytes);
    rendered.set(source.source_id, readable(bytes, source)); text.set(source.source_id, input.text);
  }
  return assess(row, sources, raw, rendered, text, now);
}
