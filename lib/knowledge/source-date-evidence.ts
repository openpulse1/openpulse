import { createHash } from 'node:crypto';
import { z } from 'zod';
import { chunkProvenanceSchema } from './provenance';
import { lookupReviewedSourceDate } from './source-date-register';

export const sourceDateEvidenceEnabled = () => process.env.SOURCE_DATE_EVIDENCE_ENABLED === 'true';
export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const url = z.url().refine(value => /^https?:\/\//.test(value));
const page = z.number().int().positive().nullable();

export function validSourceDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function datePrecision(value: string): 'day' | 'month' | 'year' | null {
  if (validSourceDay(value)) return 'day';
  if (/^\d{4}-(?:0[1-9]|1[0-2])$/.test(value)) return 'month';
  if (/^\d{4}$/.test(value)) return 'year';
  return null;
}
export const dateEvidenceSchema = z.object({
  source_url: url, source_sha256: digest,
  hash_basis: z.enum(['release_capture', 'chunk_text', 'url', 'stored_metadata']),
  source_text: z.string().min(1).max(4000), date_value: z.string(),
  date_kind: z.enum(['publication_date', 'stored_publication_date', 'text_date', 'upload_path_date']),
  date_precision: z.enum(['day', 'month', 'year']), physical_page: page, physical_page_end: page,
  metadata_field: z.string().min(1),
}).strict().refine(row => datePrecision(row.date_value) === row.date_precision, 'Invalid date precision')
  .refine(row => (row.physical_page === null) === (row.physical_page_end === null)
    && (row.physical_page === null || row.physical_page_end! >= row.physical_page), 'Invalid physical page range')
  .refine(row => row.date_kind !== 'publication_date' || (row.date_precision === 'day' && row.hash_basis === 'release_capture'), 'Publication proof required');
export type DateEvidence = z.infer<typeof dateEvidenceSchema>;
export interface ResolvedSourceDate {
  version: 'source-date-evidence-v2'; chunk_id: string | null; source_url: string;
  publication_date: string | null; publication_date_state: 'known' | 'unknown' | 'conflict';
  resolved_from: DateEvidence | null; all_evidence: DateEvidence[];
  conflicts: Array<{ a: DateEvidence; b: DateEvidence; detail: string }>;
  warnings: string[]; notes: string[];
}
const inputSchema = z.object({
  chunkId: z.string().min(1).max(200).nullable().optional(), sourceUrl: url,
  // This is the original PDF hash, not a hash manufactured from URL + chunk text.
  sourceSha256: digest.nullable().optional(), chunkText: z.string().max(1_000_000).nullable().optional(),
  existingPublishedAt: z.string().max(100).nullable().optional(), sourceProvenance: z.unknown().optional(),
  pageStart: page.optional(), pageEnd: page.optional(),
}).strict();
export type SourceDateInput = z.infer<typeof inputSchema>;

function metadataEvidence(value: string | null | undefined, field: string, input: SourceDateInput): DateEvidence | null {
  if (!value) return null;
  // Truncate only a fully validated ISO timestamp; arbitrary suffixes cannot become dates.
  const timestamp = z.iso.datetime({ offset: true }).safeParse(value);
  const day = timestamp.success ? value.slice(0, 10) : value;
  const precision = datePrecision(day);
  if (!precision) return null;
  return { source_url: input.sourceUrl, source_sha256: sha256(value), hash_basis: 'stored_metadata',
    source_text: value, date_value: day, date_kind: 'stored_publication_date', date_precision: precision,
    physical_page: null, physical_page_end: null, metadata_field: field };
}
function incidentalDates(input: SourceDateInput): DateEvidence[] {
  const result: DateEvidence[] = [];
  const match = /\/(\d{4}-(?:0[1-9]|1[0-2]))\//.exec(new URL(input.sourceUrl).pathname);
  if (match) result.push({ source_url: input.sourceUrl, source_sha256: sha256(input.sourceUrl), hash_basis: 'url',
    source_text: '/' + match[1] + '/', date_value: match[1], date_kind: 'upload_path_date', date_precision: 'month',
    physical_page: null, physical_page_end: null, metadata_field: 'url_path' });
  if (!input.chunkText) return result;
  const textHash = sha256(input.chunkText);
  const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const regex = /\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/gi;
  const seen = new Set<string>();
  for (const found of input.chunkText.matchAll(regex)) {
    if (seen.size >= 100) break;
    const day = found[3] + '-' + String(months.indexOf(found[2].toLowerCase()) + 1).padStart(2, '0') + '-' + found[1].padStart(2, '0');
    if (!validSourceDay(day) || seen.has(day)) continue;
    seen.add(day);
    result.push({ source_url: input.sourceUrl, source_sha256: textHash, hash_basis: 'chunk_text',
      source_text: input.chunkText.slice(Math.max(0, found.index - 60), found.index + found[0].length + 60),
      date_value: day, date_kind: 'text_date', date_precision: 'day',
      // A multi-page chunk cannot locate this specific date on its first page.
      physical_page: input.pageStart === input.pageEnd ? input.pageStart ?? null : null,
      physical_page_end: input.pageStart === input.pageEnd ? input.pageEnd ?? null : null, metadata_field: 'chunk_text' });
  }
  return result;
}

function boundPublication(input: SourceDateInput, warnings: string[]) {
  const parsed = chunkProvenanceSchema.safeParse(input.sourceProvenance);
  if (!parsed.success || !input.chunkText) { warnings.push('Complete source provenance and chunk text are required to verify a date.'); return null; }
  const p = parsed.data;
  if (p.source_url !== input.sourceUrl || p.chunk_sha256 !== sha256(input.chunkText)
    || p.page_start !== input.pageStart || p.page_end !== input.pageEnd
    || (input.sourceSha256 != null && input.sourceSha256 !== p.original_sha256)) {
    warnings.push('Source, text hash, original document hash or physical pages differ from their provenance.'); return null;
  }
  const record = lookupReviewedSourceDate(p.source_url, p.original_sha256);
  if (record && record.originalPages !== p.original_pages) { warnings.push('Original document page count differs from its retained record.'); return null; }
  return record;
}

function dateConflicts(candidates: DateEvidence[]): ResolvedSourceDate['conflicts'] {
  const conflicts: ResolvedSourceDate['conflicts'] = [];
  for (let i = 0; i < candidates.length; i++) for (let j = i + 1; j < candidates.length; j++) {
    const left = candidates[i].date_value; const right = candidates[j].date_value;
    // Compare the precision actually supplied; a differing year still contradicts an exact day.
    if (!left.startsWith(right) && !right.startsWith(left)) conflicts.push({ a: candidates[i], b: candidates[j], detail: 'Conflicting publication date evidence.' });
  }
  return conflicts;
}

/** An offline audit. Only an exact version with retained official release proof resolves an unknown date. */
export function resolveSourceDate(params: SourceDateInput): ResolvedSourceDate {
  const input = inputSchema.parse(params);
  const warnings: string[] = []; const notes: string[] = [];
  const allEvidence = incidentalDates(input);
  const provenance = z.object({ publication_date: z.string().nullable().optional() }).passthrough().safeParse(input.sourceProvenance);
  const recorded = [metadataEvidence(input.existingPublishedAt, 'published_at', input),
    metadataEvidence(provenance.success ? provenance.data.publication_date : null, 'source_provenance.publication_date', input)]
    .filter((item): item is DateEvidence => item !== null);
  allEvidence.push(...recorded);
  if (recorded.some(item => item.date_precision !== 'day')) warnings.push('Year and month evidence retain their original precision; no day is invented.');
  if (input.existingPublishedAt && !recorded.some(item => item.metadata_field === 'published_at')) warnings.push('Invalid stored publication value.');
  const record = boundPublication(input, warnings);
  if (record) allEvidence.push(record.evidence);
  if (allEvidence.some(item => item.date_kind === 'upload_path_date')) notes.push('Upload path months describe file management, not publication.');
  if (allEvidence.some(item => item.date_kind === 'text_date')) notes.push('Dates mentioned in the text do not establish publication or identity tenure.');
  const candidates = [...recorded, ...(record ? [record.evidence] : [])];
  const conflicts = dateConflicts(candidates);
  let state: ResolvedSourceDate['publication_date_state'] = record ? 'known' : 'unknown';
  if (conflicts.length) state = 'conflict';
  if (state === 'unknown') warnings.push('No retained publication proof for this exact document version.');
  if (state === 'conflict') warnings.push('Conflicting dates are withheld.');
  const resolved = state === 'known' ? record!.evidence : null;
  allEvidence.forEach(item => dateEvidenceSchema.parse(item));
  return { version: 'source-date-evidence-v2', chunk_id: input.chunkId ?? null, source_url: input.sourceUrl,
    publication_date: resolved?.date_value ?? null, publication_date_state: state, resolved_from: resolved,
    all_evidence: allEvidence, conflicts, warnings, notes };
}

export const auditChunkSchema = z.object({
  id: z.string().min(1).max(200).nullable().optional(), source_url: url,
  source_sha256: digest.nullable().optional(), content: z.string().max(1_000_000).nullable().optional(),
  published_at: z.string().max(100).nullable().optional(), source_provenance: z.unknown().optional(),
  page_start: page.optional(), page_end: page.optional(),
}).passthrough();
export type AuditChunk = z.infer<typeof auditChunkSchema>;
export function auditSourceDates(input: AuditChunk[]) {
  const chunks = z.array(auditChunkSchema).max(5000).parse(input);
  const results = chunks.map(chunk => resolveSourceDate({ chunkId: chunk.id, sourceUrl: chunk.source_url,
    sourceSha256: chunk.source_sha256, chunkText: chunk.content, existingPublishedAt: chunk.published_at,
    sourceProvenance: chunk.source_provenance, pageStart: chunk.page_start, pageEnd: chunk.page_end }));
  return { total: results.length, resolved: results.filter(r => r.publication_date_state === 'known').length,
    unresolved: results.filter(r => r.publication_date_state === 'unknown').length,
    conflicts: results.filter(r => r.publication_date_state === 'conflict').length, results };
}
export type AuditResult = ReturnType<typeof auditSourceDates>;
