import { z } from 'zod';
import type { ResolvedSourceDate } from './source-date-evidence';

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const page = z.number().int().positive();
const offset = z.number().int().nonnegative();

export const sourceSpanSchema = z.object({
  derivative_page: page,
  original_page: page,
  word_start: offset,
  word_end_exclusive: offset,
}).refine(s => s.word_end_exclusive > s.word_start, 'Empty source span');

/** How page_start/page_end and every span's original_page are counted. */
export const PDF_PAGE_BASIS = 'original_pdf_physical_page_1_based';
/** Physical 1-based row of one named sheet of an official spreadsheet or CSV; row 1 is the sheet's first row. */
export const TABLE_ROW_BASIS = 'source_table_row_1_based';

/** Original physical PDF pages or spreadsheet rows, never the derivative page or printed folio. */
export const chunkProvenanceSchema = z.object({
  version: z.literal(1),
  chunker_version: z.enum(['chunk_text_v1', 'source_line_rows_v1', 'source_record_rows_v1', 'document_record_chunks_v1']).optional(),
  source_id: z.string().min(1),
  source_url: z.url().refine(s => /^https?:\/\//.test(s)),
  source_author: z.string().min(1),
  publication_date: z.iso.date().nullable(),
  publication_date_state: z.enum(['known', 'unknown']),
  manifest_sha256: sha256,
  original_sha256: sha256,
  original_file: z.string().min(1),
  original_pages: page,
  derivative_sha256: sha256,
  derivative_file: z.string().min(1),
  derivative_pages: page,
  source_content_hash: sha256,
  chunk_sha256: sha256,
  page_reference_basis: z.enum([PDF_PAGE_BASIS, TABLE_ROW_BASIS]),
  source_table: z.string().trim().min(1).max(200).optional(),
  page_start: page,
  page_end: page,
  derivative_page_start: page,
  derivative_page_end: page,
  word_start: offset,
  word_end_exclusive: offset,
  source_spans: z.array(sourceSpanSchema).min(1),
  omissions: z.array(z.json()),
  corrections_sha256: sha256,
  corrections: z.json(),
}).superRefine((p, ctx) => {
  const spans = p.source_spans;
  if ((p.page_reference_basis === TABLE_ROW_BASIS) !== (p.source_table !== undefined)) {
    ctx.addIssue({ code: 'custom', message: 'A table row reference names its sheet; a PDF page reference does not' });
  }
  if ((p.publication_date !== null) !== (p.publication_date_state === 'known')
    || p.page_start > p.page_end || p.page_end > p.original_pages
    || p.derivative_page_start > p.derivative_page_end || p.derivative_page_end > p.derivative_pages
    || p.word_end_exclusive <= p.word_start
    || spans[0].original_page !== p.page_start || spans.at(-1)!.original_page !== p.page_end
    || spans[0].derivative_page !== p.derivative_page_start || spans.at(-1)!.derivative_page !== p.derivative_page_end
    || spans.reduce((n, s) => n + s.word_end_exclusive - s.word_start, 0) !== p.word_end_exclusive - p.word_start
    || spans.some((s, i) => s.original_page > p.original_pages || s.derivative_page > p.derivative_pages
      || (i > 0 && (s.original_page <= spans[i - 1].original_page || s.derivative_page <= spans[i - 1].derivative_page)))) {
    ctx.addIssue({ code: 'custom', message: 'Inconsistent source page or word spans' });
  }
});

export type ChunkProvenance = z.infer<typeof chunkProvenanceSchema>;

export interface PublicationMetadata {
  source_url: string;
  source_author: string;
  published_at: string | null;
}

export interface CitationMetadata {
  source_url?: string | null;
  source_author?: string | null;
  published_at?: string | null;
  page_start?: number | null;
  page_end?: number | null;
  source_provenance?: ChunkProvenance | null;
  source_date_evidence?: ResolvedSourceDate | null;
}

function pdfPageCitation(p: ChunkProvenance): string {
  const pages = [...new Set(p.source_spans.map(s => s.original_page))];
  return `Original PDF pages ${pages.join(', ')} (physical pages; stored chunk range)`;
}

function tableRowCitation(p: ChunkProvenance): string {
  const rows = p.page_start === p.page_end ? String(p.page_start) : `${p.page_start}-${p.page_end}`;
  return `Spreadsheet sheet "${p.source_table}", rows ${rows} (physical rows; stored chunk range)`;
}

/** section is already carried into both document and ordinary evidence rendering. */
export function citationSection(metadata: CitationMetadata, section?: string): string | undefined {
  const parts = section ? [section] : [];
  const p = metadata.source_provenance;
  if (p) {
    parts.push(p.page_reference_basis === TABLE_ROW_BASIS ? tableRowCitation(p) : pdfPageCitation(p));
  }
  if (metadata.source_author) parts.push(`Issuer: ${metadata.source_author}`);
  const date = metadata.source_date_evidence;
  if (metadata.published_at && date?.publication_date_state !== 'conflict') parts.push(`Published: ${metadata.published_at.slice(0, 10)}`);
  if (date?.publication_date_state === 'known' && date.resolved_from) {
    parts.push(`Reported publication day: ${date.publication_date} (day precision; publication time unknown)`);
    parts.push(`Publication evidence: ${date.resolved_from.source_text}`);
    parts.push(`Publication evidence source: ${date.resolved_from.source_url}`);
    parts.push('Publication day dates the source document; dates and roles of events described in it require their own evidence');
  }
  if (date?.publication_date_state === 'conflict') parts.push('Publication date evidence conflicts; no resolved date is supplied');
  if (metadata.source_url) parts.push(`Source: ${metadata.source_url}`);
  return parts.length ? parts.join('; ') : undefined;
}


/** Whole source rows must survive both retrieval excerpting and final delivery. */
export const MAX_WHOLE_SOURCE_ROWS_CHARS = 4000;
export const WHOLE_SOURCE_ROWS_OMITTED = '[Source records omitted: the complete chunk exceeds the evidence allowance. No partial row values are supplied.]';
export function hasWholeSourceRows(metadata: CitationMetadata): boolean {
  return metadata.source_provenance?.chunker_version === 'source_line_rows_v1'
    || metadata.source_provenance?.chunker_version === 'source_record_rows_v1';
}
export function wholeSourceRowsExcerpt(text: string): string {
  const body = text.trim();
  return body.length <= MAX_WHOLE_SOURCE_ROWS_CHARS ? body : WHOLE_SOURCE_ROWS_OMITTED;
}
