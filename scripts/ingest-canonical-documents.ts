/**
 * Canonical document ingestion.
 *
 * Inclusion is driven entirely by docs/phase-3/canonical-source-register.csv.
 * A document is ingested because the register says so, never because of the
 * folder it happens to sit in. Anything unknown, duplicated, contradictory or
 * poorly extracted fails closed.
 *
 * Writes go through the staging tables and promote_staged_document(), so a
 * failure at any point leaves the previous version of the document intact.
 *
 * Usage:
 *   npx tsx scripts/ingest-canonical-documents.ts --phase=repair --dry-run [--source-id=ID ...]
 *   npx tsx scripts/ingest-canonical-documents.ts --phase=repair --execute --source-id=ID
 *   npx tsx scripts/ingest-canonical-documents.ts --phase=new    --dry-run
 *
 * --phase and exactly one of --dry-run / --execute are required; nothing is
 * implied. --dry-run loads no credentials and performs no embedding calls and no
 * database access of any kind. --execute publishes exactly ONE document: it is
 * prepared locally first, credentials load only after that succeeds, a
 * read-only preflight refuses a replay of an already-promoted artifact or a
 * collision with a live run, and the result is verified against production
 * afterwards, including that every other document is unchanged.
 */

import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import { hasValidatedReviewedRows } from './lib/reviewed-row-chunks';
import { chunkText } from '../lib/knowledge/chunk';
import { parsePDF } from '../lib/knowledge/parse-pdf';
import { MAX_DOCUMENT_CHUNKS, MAX_DOCUMENT_PAGES } from '../lib/knowledge/limits';
import { KNOWLEDGE_DOCUMENT_TYPES } from '../lib/knowledge/document-types';
import { chunkProvenanceSchema, type ChunkProvenance, type PublicationMetadata } from '../lib/knowledge/provenance';
import { knowledgeEnrichmentSchema, validateEnrichmentBinding, ENRICHMENT_TAG_FIELDS, type KnowledgeEnrichment } from '../lib/knowledge/enrichment';

const KB_ROOT = process.env.KB_ROOT ?? path.join(homedir(), 'openpulse-kb');
const KB_REPAIRED = process.env.KB_REPAIRED ?? path.join(homedir(), 'openpulse-kb-repaired');
const REGISTER_PATH = path.join(process.cwd(), 'docs/phase-3/canonical-source-register.csv');

/** The only roots an approved source may live under. A register row naming
 *  anything else is refused; there is no default. */
export const SOURCE_ROOTS: Record<string, string> = {
  library: KB_ROOT,
  repaired: KB_REPAIRED,
};
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export const PARSER_VERSION = 'pdf_parse_v1';
export const CHUNKER_VERSION = 'chunk_text_v1';
export const EMBEDDING_MODEL_VERSION = 'text-embedding-3-small';
export const STAGING_INSERT_BATCH = 40;

/** Only these dispositions may ever produce canonical chunks. Every other
 *  disposition is a deliberate boundary and is refused. */
export const CANONICAL_DISPOSITIONS = new Set(['repair_replace', 'new_ingest']);
/** Storage modes under which a canonical disposition may publish chunks.
 *  structured_companion documents keep their exact values in structured storage
 *  while their narrative text remains citable canonical material. */
export const CANONICAL_STORAGE_MODES = new Set(['canonical_chunks', 'structured_companion']);
export const KNOWN_STORAGE_MODES = new Set([
  'canonical_chunks', 'structured_companion', 'structured_defer',
  'discovery_only', 'retain_until_migration', 'pending', 'internal_only', 'excluded',
]);

/** knowledge_chunks.document_type is constrained in production. Register
 *  classes are richer than that vocabulary, so every class that may reach
 *  canonical ingestion needs an explicit, reviewed target. The constraint is
 *  never widened here; an unmapped class fails closed instead. */
export const PRODUCTION_DOCUMENT_TYPES = new Set<string>(KNOWLEDGE_DOCUMENT_TYPES);

export const DOCUMENT_TYPE_MAP: Record<string, string> = {
  manifesto: 'manifesto',
  legislation: 'legislation',
  white_paper: 'white_paper',
  budget: 'budget',
  speech: 'speech',
  press_release: 'press_release',
  hearing_transcript: 'hearing_transcript',
  ruling: 'ruling',
  policy_document: 'policy_document',
  // Reviewed mappings for classes with no direct production equivalent.
  commission_report: 'report',
  implementation_report: 'report',
  annual_report: 'report',
  election_result: 'report',
  party_funding_disclosure: 'report',
  statistical_release: 'research_document',
  analysis: 'research_document',
  gazette_notice: 'policy_document',
};

export function resolveDocumentType(documentClass: string): string {
  const mapped = DOCUMENT_TYPE_MAP[documentClass];
  if (!mapped) throw new Error(`UNMAPPED_DOCUMENT_CLASS: ${documentClass}`);
  if (!PRODUCTION_DOCUMENT_TYPES.has(mapped)) {
    throw new Error(`INVALID_DOCUMENT_TYPE_MAPPING: ${documentClass} -> ${mapped}`);
  }
  return mapped;
}

export const EXPECTED_HEADER = [
  'source_id', 'source_title', 'domain', 'publisher', 'official_index_url', 'source_url',
  'local_path', 'ingestion_source_root', 'ingestion_source_path', 'ingestion_source_sha256', 'document_class', 'evidence_state', 'source_authority', 'factual_reliability',
  'leading_indicator_value', 'election_scope', 'publication_date', 'version', 'supersedes',
  'cadence', 'acquisition_method', 'storage_mode', 'priority', 'current_production_state',
  'ingestion_disposition', 'extraction_status', 'review_approval', 'ocr_status',
  'retrieval_eligibility', 'chars_per_page', 'pages', 'extracted_chars', 'observed_chunks_pmg',
  'chunking_version_current', 'chunking_version_proposed', 'last_checked', 'notes',
];
/** The register's own verdict on whether a document may be retrieved. Only
 *  'eligible' rows may be ingested: a document the register has not cleared for
 *  retrieval must never reach production, whatever its disposition claims. */
export const RETRIEVAL_ELIGIBLE = 'eligible';

export const KNOWN_DISPOSITIONS = new Set([
  'leave_unchanged', 'repair_replace', 'new_ingest', 'retype_only', 'retain_until_migration',
  'structured_defer', 'split_required', 'quarantine_ocr', 'discovery_only', 'exclude',
]);

// ---------------------------------------------------------------------------
// Extraction quality
// ---------------------------------------------------------------------------

/** Prose documents carry continuous text; a page of one that yields almost no
 *  characters is a failed extraction, not a short page. Notices and forms are
 *  legitimately sparse, so they get a lower floor rather than an exemption. */
const DENSITY_THRESHOLDS: Record<string, { quarantine: number; review: number }> = {
  gazette_notice: { quarantine: 150, review: 400 },
  party_funding_disclosure: { quarantine: 150, review: 400 },
  __default: { quarantine: 300, review: 700 },
};

export const MIN_EXTRACTED_CHARS = 500;
export const MIN_ALPHA_RATIO = 0.5;
export const MAX_REPEATED_LINE_RATIO = 0.9;

export interface QualityAssessment {
  status: 'passed' | 'low_density_review' | 'quarantined';
  reason: string | null;
  charsPerPage: number;
  alphaRatio: number;
  repeatedLineRatio: number;
  totalChars: number;
  pageCount: number;
}

export function assessExtractionQuality(
  text: string,
  pageCount: number,
  documentClass: string
): QualityAssessment {
  const totalChars = text.length;
  const charsPerPage = pageCount > 0 ? totalChars / pageCount : 0;
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  const alphaRatio = totalChars > 0 ? letters / totalChars : 0;

  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  const repeatedLineRatio = lines.length > 0 ? 1 - new Set(lines).size / lines.length : 0;

  const thresholds = DENSITY_THRESHOLDS[documentClass] ?? DENSITY_THRESHOLDS.__default;
  const base = {
    charsPerPage: Math.round(charsPerPage * 10) / 10,
    alphaRatio: Math.round(alphaRatio * 1000) / 1000,
    repeatedLineRatio: Math.round(repeatedLineRatio * 1000) / 1000,
    totalChars,
    pageCount,
  };

  // A complete one-page ruling can be shorter than ordinary prose. It still
  // has to meet the density/character checks below and remains review-only.
  const shortRulingForReview = documentClass === 'ruling' && pageCount === 1
    && totalChars >= thresholds.quarantine;
  if (totalChars < MIN_EXTRACTED_CHARS && !shortRulingForReview) {
    return { ...base, status: 'quarantined', reason: `only ${totalChars} characters extracted` };
  }
  if (pageCount > 0 && charsPerPage < thresholds.quarantine) {
    return {
      ...base,
      status: 'quarantined',
      reason: `${base.charsPerPage} chars/page is below the ${thresholds.quarantine} floor for ${documentClass}`,
    };
  }
  if (alphaRatio < MIN_ALPHA_RATIO) {
    return { ...base, status: 'quarantined', reason: `alphabetic ratio ${base.alphaRatio} below ${MIN_ALPHA_RATIO}` };
  }
  if (repeatedLineRatio > MAX_REPEATED_LINE_RATIO) {
    return { ...base, status: 'quarantined', reason: `repeated-line ratio ${base.repeatedLineRatio} above ${MAX_REPEATED_LINE_RATIO}` };
  }
  if (pageCount > 0 && charsPerPage < thresholds.review) {
    return { ...base, status: 'low_density_review', reason: `${base.charsPerPage} chars/page warrants manual review` };
  }
  return { ...base, status: 'passed', reason: null };
}

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

export interface RegisterRow {
  source_id: string;
  source_title: string;
  local_path: string;
  document_class: string;
  storage_mode: string;
  ingestion_disposition: string;
  publisher: string;
  pages: string;
  observed_chunks_pmg: string;
  [key: string]: string;
}

/** Quoted fields may contain commas; scanning characters avoids the
 *  catastrophic backtracking a regex alternation would introduce. */
export function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { cells.push(cell); cell = ''; }
    else cell += ch;
  }
  // An unterminated quote means the row is malformed, not that the last field
  // is long. Guessing here is how a corrupt register becomes a silent ingest.
  if (quoted) throw new Error('REGISTER_UNTERMINATED_QUOTE');
  cells.push(cell);
  return cells;
}

export function parseRegisterCsv(text: string, expectedHeader: string[] = EXPECTED_HEADER): RegisterRow[] {
  // Tolerate CRLF: the register is machine-written and may carry \r\n.
  const lines = text.replace(/\r\n/g, '\n').trim().split('\n');
  if (lines.length < 2) throw new Error('REGISTER_EMPTY');

  const header = splitCsvLine(lines[0]);
  if (new Set(header).size !== header.length) throw new Error('REGISTER_DUPLICATE_HEADER_COLUMN');

  const missing = expectedHeader.filter((h) => !header.includes(h));
  const extra = header.filter((h) => !expectedHeader.includes(h));
  if (missing.length > 0) throw new Error(`REGISTER_HEADER_MISSING: ${missing.join(', ')}`);
  if (extra.length > 0) throw new Error(`REGISTER_HEADER_UNEXPECTED: ${extra.join(', ')}`);

  return lines.slice(1).map((line, index) => {
    const cells = splitCsvLine(line);
    // Exact arity: a short or long row means the file is corrupt somewhere, and
    // padding it with empty strings would hide that.
    if (cells.length !== header.length) {
      throw new Error(
        `REGISTER_ROW_ARITY: line ${index + 2} has ${cells.length} cells, expected ${header.length}`
      );
    }
    return Object.fromEntries(header.map((h, i) => [h, cells[i]])) as RegisterRow;
  });
}

/** Register paths are relative to a configured library root. An absolute path
 *  or a traversal escape would read outside it. */
export function isSafeRelativePath(candidate: string): boolean {
  if (!candidate) return false;
  if (path.isAbsolute(candidate)) return false;
  if (candidate.includes('\0')) return false;
  const normalised = path.normalize(candidate);
  return !normalised.startsWith('..') && !normalised.split(path.sep).includes('..');
}

/** Structural checks that apply to every row regardless of disposition. */
function validateRowShape(row: RegisterRow, id: string): string[] {
  const errors: string[] = [];
  if (!row.source_title) errors.push(`${id}: empty source_title`);
  if (!KNOWN_DISPOSITIONS.has(row.ingestion_disposition)) {
    errors.push(`${id}: unknown ingestion_disposition "${row.ingestion_disposition}"`);
  }
  if (!row.document_class) errors.push(`${id}: empty document_class`);
  if (!row.storage_mode) errors.push(`${id}: empty storage_mode`);
  else if (!KNOWN_STORAGE_MODES.has(row.storage_mode)) {
    errors.push(`${id}: unknown storage_mode "${row.storage_mode}"`);
  }
  if (row.local_path && !isSafeRelativePath(row.local_path)) {
    errors.push(`${id}: local_path "${row.local_path}" is absolute or escapes the library root`);
  }
  return errors;
}

/** The approved-source binding. Without all three fields the executable path
 *  would be guessing which file to read, which is exactly what this replaces. */
function validateSourceBinding(row: RegisterRow, id: string): string[] {
  const errors: string[] = [];
  if (!row.ingestion_source_root) {
    errors.push(`${id}: canonical row has no ingestion_source_root`);
  } else if (!(row.ingestion_source_root in SOURCE_ROOTS)) {
    errors.push(`${id}: unknown ingestion_source_root "${row.ingestion_source_root}"`);
  }
  if (!row.ingestion_source_path) {
    errors.push(`${id}: canonical row has no ingestion_source_path`);
  } else if (!isSafeRelativePath(row.ingestion_source_path)) {
    errors.push(`${id}: ingestion_source_path "${row.ingestion_source_path}" is absolute or escapes its root`);
  }
  if (!row.ingestion_source_sha256) {
    errors.push(`${id}: canonical row has no ingestion_source_sha256`);
  } else if (!SHA256_PATTERN.test(row.ingestion_source_sha256)) {
    errors.push(
      `${id}: ingestion_source_sha256 "${row.ingestion_source_sha256}" is not a lowercase 64-character SHA-256`
    );
  }
  return errors;
}

/** Extra requirements that apply only to rows permitted to publish chunks. */
function validateCanonicalRow(row: RegisterRow, id: string, claimedTitles: Map<string, string>): string[] {
  const errors: string[] = [];

  // Two rows publishing to the same production title would race each other.
  const prior = claimedTitles.get(row.source_title);
  if (prior) errors.push(`${id}: source_title "${row.source_title}" already claimed by ${prior}`);
  claimedTitles.set(row.source_title, id);

  if (!CANONICAL_STORAGE_MODES.has(row.storage_mode)) {
    errors.push(`${id}: disposition ${row.ingestion_disposition} contradicts storage_mode ${row.storage_mode}`);
  }
  if (!row.local_path) errors.push(`${id}: canonical row has no local_path`);

  try {
    resolveDocumentType(row.document_class);
  } catch (err) {
    errors.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
  }

  errors.push(...validateSourceBinding(row, id));
  return errors;
}

/** Anything ambiguous is an error, not a warning. A register that cannot be
 *  trusted must stop the run rather than silently ingest a subset. */
export function validateRegister(rows: RegisterRow[]): string[] {
  const errors: string[] = [];
  const seenIds = new Set<string>();
  const claimedTitles = new Map<string, string>();

  if (rows.length === 0) errors.push('register contains no rows');

  for (const row of rows) {
    const id = row.source_id;
    if (!id) { errors.push('row with empty source_id'); continue; }
    if (seenIds.has(id)) errors.push(`duplicate source_id ${id}`);
    seenIds.add(id);

    errors.push(...validateRowShape(row, id));
    if (CANONICAL_DISPOSITIONS.has(row.ingestion_disposition)) {
      errors.push(...validateCanonicalRow(row, id, claimedTitles));
    }
  }
  return errors;
}

/** Rows queued for canonical ingestion but held behind an unresolved review.
 *  Not an error — the work is simply not eligible yet — but it must be visible
 *  rather than silently absent from a run. */
export function heldForReview(rows: RegisterRow[]): RegisterRow[] {
  return rows.filter(
    (r) =>
      CANONICAL_DISPOSITIONS.has(r.ingestion_disposition) &&
      r.extraction_status === 'low_density_review' &&
      r.review_approval !== 'approved'
  );
}

export type CanonicalPhase = 'repair' | 'new';

export function selectCanonicalWork(rows: RegisterRow[], phase: CanonicalPhase): RegisterRow[] {
  const wanted = phase === 'repair' ? 'repair_replace' : 'new_ingest';
  return rows.filter(
    (r) =>
      r.ingestion_disposition === wanted &&
      CANONICAL_STORAGE_MODES.has(r.storage_mode) &&
      // The register's retrieval verdict is the executable gate. A disposition
      // records intent; retrieval_eligibility records whether the document has
      // actually been cleared to be served. Intent alone must never ingest.
      r.retrieval_eligibility === RETRIEVAL_ELIGIBLE &&
      // Review-band documents are never automatically selectable.
      (r.extraction_status !== 'low_density_review' || r.review_approval === 'approved')
  );
}

/** Resolves the single approved artifact for a row and proves it is byte-identical
 *  to what was reviewed. There is no candidate list and no filename convention:
 *  guessing between OCR, REPAIRED and primary variants is how an unreviewed file
 *  gets ingested. Every failure raises before the file is parsed. */
export function resolveApprovedSourcePath(row: RegisterRow, roots = SOURCE_ROOTS): string {
  const rootKey = row.ingestion_source_root;
  const root = roots[rootKey];
  if (!root) throw new Error(`UNKNOWN_SOURCE_ROOT: ${rootKey || '(unset)'}`);

  const rel = row.ingestion_source_path;
  if (!isSafeRelativePath(rel)) throw new Error(`UNSAFE_SOURCE_PATH: ${rel || '(unset)'}`);

  const candidate = path.join(root, rel);
  // realpath defeats symlink escape, which a lexical check cannot see.
  const realRoot = realpathSync(root);
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    throw new Error(`SOURCE_FILE_MISSING: ${rootKey}/${rel}`);
  }
  if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + path.sep)) {
    throw new Error(`SOURCE_PATH_ESCAPES_ROOT: ${rootKey}/${rel}`);
  }
  return realCandidate;
}

export interface ApprovedSource { buffer: Buffer; resolvedPath: string; sha256: string; }

/** Reads the approved artifact once and verifies its hash against the register
 *  before anything else touches it. */
export function readApprovedSource(row: RegisterRow, roots = SOURCE_ROOTS): ApprovedSource {
  const expected = row.ingestion_source_sha256;
  if (!SHA256_PATTERN.test(expected)) {
    throw new Error(`INVALID_SOURCE_SHA256: ${expected || '(unset)'}`);
  }

  const resolvedPath = resolveApprovedSourcePath(row, roots);
  // One read; the hash is computed from the same bytes that will be parsed, so
  // nothing can change between verification and use.
  const buffer = readFileSync(resolvedPath);
  const actual = createHash('sha256').update(buffer).digest('hex');

  if (actual !== expected) {
    throw new Error(
      `SOURCE_FILE_HASH_MISMATCH: ${row.ingestion_source_root}/${row.ingestion_source_path} ` +
      `expected ${expected}, found ${actual}`
    );
  }
  return { buffer, resolvedPath, sha256: actual };
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

export function normalizeExtractedText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export interface Extraction { text: string; pageCount: number; usedPath: string; sourceSha256: string; }

/** Extracts the one approved artifact. The hash is verified before parsing, so a
 *  failure here is a quality decision, never a source-selection one. */
async function extractApprovedSource(
  row: RegisterRow,
  reviewApproved: boolean,
  roots = SOURCE_ROOTS
): Promise<Extraction | null> {
  const approved = readApprovedSource(row, roots);
  const parsed = await parsePDF(approved.buffer);
  const text = normalizeExtractedText(parsed.text);
  const quality = assessExtractionQuality(text, parsed.pageCount, row.document_class);

  if (quality.status === 'quarantined') {
    console.warn(`[ingest]   quarantined ${path.basename(approved.resolvedPath)}: ${quality.reason}`);
    return null;
  }
  if (quality.status === 'low_density_review' && !reviewApproved) {
    console.warn(`[ingest]   held for review ${path.basename(approved.resolvedPath)}: ${quality.reason}`);
    return null;
  }
  return { text, pageCount: parsed.pageCount, usedPath: approved.resolvedPath, sourceSha256: approved.sha256 };
}

// ---------------------------------------------------------------------------
// Preparation — local only
//
// Everything that can reject a document without touching production happens
// here: source hash, parse, quality gate, page and chunk limits. An execute run
// loads credentials only after this has succeeded for its one target.
// ---------------------------------------------------------------------------

export interface PreparedDocument {
  row: RegisterRow;
  parserVersion?: 'pdf_parse_v1' | 'pymupdf_text_v1' | 'prepared_chunks_v1';
  chunkerVersion?: 'chunk_text_v1' | 'source_line_rows_v1' | 'source_record_rows_v1' | 'document_record_chunks_v1';
  extraction: Extraction;
  chunks: string[];
  /** SHA-256 per chunk, in index order: what production must hold afterwards. */
  chunkHashes: string[];
  /** SHA-256 of the normalised extracted text (the run's source_content_hash). */
  sourceContentHash: string;
  provenance?: ChunkProvenance[];
  publication?: PublicationMetadata;
  enrichment?: KnowledgeEnrichment[];
}

export type PreparationOutcome =
  | { status: 'ready'; prepared: PreparedDocument }
  | { status: 'quarantined' | 'skipped'; reason: string };

export async function prepareDocument(row: RegisterRow, roots = SOURCE_ROOTS): Promise<PreparationOutcome> {
  const extraction = await extractApprovedSource(row, row.review_approval === 'approved', roots);
  if (!extraction) {
    return { status: 'quarantined', reason: `QUARANTINE ${row.source_id}: no candidate produced acceptable text` };
  }
  if (extraction.pageCount > MAX_DOCUMENT_PAGES) {
    return {
      status: 'skipped',
      reason: `SKIP ${row.source_id}: ${extraction.pageCount} pages exceeds the ${MAX_DOCUMENT_PAGES} limit — split required`,
    };
  }
  const chunks = chunkText(extraction.text).map((c) => c.text);
  if (chunks.length === 0) {
    return { status: 'skipped', reason: `SKIP ${row.source_id}: chunker produced no chunks` };
  }
  if (chunks.length > MAX_DOCUMENT_CHUNKS) {
    return {
      status: 'skipped',
      reason: `SKIP ${row.source_id}: ${chunks.length} chunks exceeds the ${MAX_DOCUMENT_CHUNKS} limit — split required`,
    };
  }
  return {
    status: 'ready',
    prepared: {
      row,
      extraction,
      chunks,
      chunkHashes: chunks.map(contentHash),
      sourceContentHash: contentHash(extraction.text),
    },
  };
}

// ---------------------------------------------------------------------------
// Production fingerprints — read only
//
// Every digest here is computed from what the database actually stores. The
// content_hash column is an ordinary writable label, so it is checked AGAINST
// the stored text, never trusted as a stand-in for it.
// ---------------------------------------------------------------------------

/** A knowledge_chunks row exactly as the database returns it (all columns). */
export type StoredChunk = Record<string, unknown>;

export interface DocumentFingerprint {
  rows: number;
  minIndex: number | null;
  maxIndex: number | null;
  batchIds: string[];
  /** SHA-256 over "index<TAB>sha256(stored content)" lines in index order. */
  digest: string;
}

export interface CorpusFingerprint {
  target: DocumentFingerprint;
  /** The target's stored rows, for field-by-field verification. */
  targetRows: StoredChunk[];
  /** Every OTHER row: count, documents, and a digest over every column of
   *  every row, including its id, text, embedding and search vector. */
  others: { rows: number; documents: number; digest: string };
}

/** Rows carry 1536-dimension embeddings; small pages keep responses bounded. */
const FINGERPRINT_PAGE = 200;

async function readAllChunks(supabase: SupabaseClient): Promise<StoredChunk[]> {
  const rows: StoredChunk[] = [];
  // PostgREST caps a response; page until a short page proves the end.
  for (let offset = 0; ; offset += FINGERPRINT_PAGE) {
    const { data, error } = await supabase
      .from('knowledge_chunks')
      .select('*')
      .order('id', { ascending: true })
      .range(offset, offset + FINGERPRINT_PAGE - 1);
    if (error) throw new Error(`FINGERPRINT_READ_FAILED: ${error.message}`);
    const page = (data ?? []) as StoredChunk[];
    rows.push(...page);
    if (page.length < FINGERPRINT_PAGE) return rows;
  }
}

const storedText = (row: StoredChunk): string => (typeof row.content === 'string' ? row.content : '');
const storedIndex = (row: StoredChunk): number => Number(row.chunk_index);

/** Code-point order, not locale order, so a digest is reproducible anywhere and
 *  matches SQL ordered COLLATE "C". */
function compareCodePoints(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function indexedTextDigest(entries: Array<{ index: number; textHash: string }>): string {
  const ordered = [...entries].sort((a, b) => a.index - b.index);
  return contentHash(ordered.map((e) => `${e.index}\t${e.textHash}`).join('\n'));
}

export function fingerprintDocument(rows: StoredChunk[]): DocumentFingerprint {
  const indexes = rows.map(storedIndex).sort((a, b) => a - b);
  return {
    rows: rows.length,
    minIndex: indexes.length > 0 ? indexes[0] : null,
    maxIndex: indexes.length > 0 ? indexes[indexes.length - 1] : null,
    batchIds: [...new Set(rows.map((r) => (r.ingestion_batch_id as string | null) ?? '(none)'))].sort(compareCodePoints),
    digest: indexedTextDigest(rows.map((r) => ({ index: storedIndex(r), textHash: contentHash(storedText(r)) }))),
  };
}

/** The content digest a correct promotion leaves, computed from the prepared chunks. */
export function expectedContentDigest(prepared: PreparedDocument): string {
  return indexedTextDigest(prepared.chunkHashes.map((textHash, index) => ({ index, textHash })));
}

/** Deterministic serialisation: object keys sorted at every level. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>).sort(compareCodePoints)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Full-row digest: every column of every row, rows in id order. */
export function canonicalRowsDigest(rows: StoredChunk[]): string {
  const ordered = [...rows].sort((a, b) => compareCodePoints(String(a.id), String(b.id)));
  return contentHash(ordered.map(canonicalJson).join('\n'));
}

export async function fingerprintCorpus(supabase: SupabaseClient, sourceTitle: string): Promise<CorpusFingerprint> {
  const all = await readAllChunks(supabase);
  const target = all.filter((r) => r.source_title === sourceTitle);
  const others = all.filter((r) => r.source_title !== sourceTitle);
  return {
    target: fingerprintDocument(target),
    targetRows: target,
    others: {
      rows: others.length,
      documents: new Set(others.map((r) => r.source_title)).size,
      digest: canonicalRowsDigest(others),
    },
  };
}

const RELEASE_FINGERPRINT_PAGE = 40;

interface ReleaseFingerprintPage {
  target_rows: StoredChunk[];
  target_total: number;
  target_version_digest: string;
  other_rows: number;
  other_documents: number;
  other_digest: string;
}

async function readReleaseFingerprintPage(supabase: SupabaseClient, sourceTitle: string, offset: number, limit: number): Promise<ReleaseFingerprintPage> {
  const { data, error } = await supabase.rpc('document_release_fingerprint_page', {
    p_source_title: sourceTitle, p_offset: offset, p_limit: limit,
  });
  if (error) throw new Error(`RELEASE_FINGERPRINT_FAILED: ${error.message}`);
  if (!data || !Array.isArray(data.target_rows) || data.target_rows.length > limit
    || !SHA256_PATTERN.test(data.other_digest) || !SHA256_PATTERN.test(data.target_version_digest)
    || [data.target_total, data.other_rows, data.other_documents].some((n: unknown) => typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)) {
    throw new Error('INVALID_RELEASE_FINGERPRINT');
  }
  return data;
}

function sameReleaseSnapshot(a: ReleaseFingerprintPage, b: ReleaseFingerprintPage): boolean {
  return a.target_total === b.target_total && a.target_version_digest === b.target_version_digest
    && a.other_rows === b.other_rows && a.other_documents === b.other_documents && a.other_digest === b.other_digest;
}

/** Small target pages bound server memory. MVCC digests must stay identical
 * across every page and a final read, so concurrent corpus changes fail closed.
 * Non-target digests retain the same format as earlier release approvals. */
export async function fingerprintReleaseCorpus(supabase: SupabaseClient, sourceTitle: string): Promise<CorpusFingerprint> {
  const first = await readReleaseFingerprintPage(supabase, sourceTitle, 0, RELEASE_FINGERPRINT_PAGE);
  const rows = [...first.target_rows];
  while (rows.length < first.target_total) {
    const page = await readReleaseFingerprintPage(supabase, sourceTitle, rows.length, RELEASE_FINGERPRINT_PAGE);
    if (!sameReleaseSnapshot(first, page)) throw new Error('RELEASE_CORPUS_CHANGED_DURING_READ');
    if (page.target_rows.length === 0) throw new Error('INCOMPLETE_RELEASE_FINGERPRINT');
    rows.push(...page.target_rows);
  }
  if (rows.length !== first.target_total || new Set(rows.map(r => r.id)).size !== rows.length
    || rows.some(r => typeof r.id !== 'string' || r.source_title !== sourceTitle)) {
    throw new Error('INVALID_RELEASE_TARGET_ROWS');
  }
  const last = await readReleaseFingerprintPage(supabase, sourceTitle, 0, 0);
  if (!sameReleaseSnapshot(first, last)) throw new Error('RELEASE_CORPUS_CHANGED_DURING_READ');
  return { target: fingerprintDocument(rows), targetRows: rows,
    others: { rows: first.other_rows, documents: first.other_documents, digest: first.other_digest } };
}

function matchesPreparedPublication(rows: StoredChunk[], prepared: PreparedDocument): boolean {
  if (!prepared.provenance) return true;
  return rows.every(row => Object.entries(preparedChunkMetadata(prepared, storedIndex(row))).every(([key, value]) => {
    if (key === 'published_at' && typeof row[key] === 'string' && typeof value === 'string') {
      return Date.parse(row[key]) === Date.parse(value);
    }
    return canonicalJson(row[key]) === canonicalJson(value);
  }));
}

// ---------------------------------------------------------------------------
// Preflight — read only, before the first write
// ---------------------------------------------------------------------------

interface RunRecord {
  id: string;
  state: string;
  source_file_hash: string | null;
  source_content_hash: string | null;
  parser_version: string | null;
  chunker_version: string | null;
  expected_chunk_count: number | null;
  provenance_manifest_sha256?: string | null;
}

/**
 * Refuses an execution that would repeat a completed repair or collide with a
 * live one, and records the state it is about to change.
 *
 * Replaying promote_staged_document() for a run that is already promoted is a
 * harmless no-op. Launching a FRESH run for the same artifact is not: it pays to
 * re-embed identical text and swaps the live rows for copies under new
 * provenance. Nothing in the promotion function can tell those apart, so the
 * distinction is made here, before any write.
 */
export async function preflightExecution(
  supabase: SupabaseClient,
  prepared: PreparedDocument,
  readFingerprint = fingerprintCorpus
): Promise<CorpusFingerprint> {
  validatePreparedProvenance(prepared);
  if (prepared.provenance) {
    const schema = await supabase.from('knowledge_chunk_staging')
      .select('page_start,page_end,source_provenance,source_url,source_author,published_at').limit(0);
    if (schema.error) throw new Error(`PROVENANCE_SCHEMA_UNAVAILABLE: ${schema.error.message}`);
  }
  if (prepared.enrichment) {
    const schema = await supabase.from('knowledge_chunk_staging').select('enrichment_provenance').limit(0);
    if (schema.error) throw new Error(`ENRICHMENT_SCHEMA_UNAVAILABLE: ${schema.error.message}`);
  }
  const title = prepared.row.source_title;
  const { data, error } = await supabase
    .from('knowledge_ingestion_runs')
    .select('id, state, source_file_hash, source_content_hash, parser_version, chunker_version, expected_chunk_count, provenance_manifest_sha256')
    .eq('source_title', title);
  if (error) throw new Error(`PREFLIGHT_READ_FAILED: ${error.message}`);
  const runs = (data ?? []) as RunRecord[];

  const live = runs.filter((r) => r.state === 'staging' || r.state === 'ready');
  if (live.length > 0) {
    throw new Error(
      `LIVE_RUN_EXISTS: run ${live.map((r) => r.id).join(', ')} is still ${live[0].state} for "${title}". ` +
      'Resolve it (abandon_stale_ingestion_runs) before starting another; nothing was written.'
    );
  }

  const identical = runs.find(
    (r) =>
      r.state === 'promoted' &&
      r.source_file_hash === prepared.extraction.sourceSha256 &&
      r.source_content_hash === prepared.sourceContentHash &&
      r.parser_version === (prepared.parserVersion ?? PARSER_VERSION) &&
      r.chunker_version === (prepared.chunkerVersion ?? CHUNKER_VERSION) &&
      (!prepared.provenance || r.provenance_manifest_sha256 === prepared.provenance[0].manifest_sha256) &&
      r.expected_chunk_count === prepared.chunks.length
  );
  if (identical) {
    throw new Error(
      `ALREADY_PROMOTED: run ${identical.id} already published this exact artifact for "${title}". ` +
      'Replaying that promotion would be a no-op; a fresh run would re-embed and republish identical ' +
      'content under new provenance. Nothing was written.'
    );
  }

  const before = await readFingerprint(supabase, title);
  // Identical text already live, whatever the run history says. The stored text
  // is hashed here, not its content_hash label.
  if (before.target.rows === prepared.chunks.length && before.target.digest === expectedContentDigest(prepared)
    && matchesPreparedPublication(before.targetRows, prepared)) {
    throw new Error(`ALREADY_PUBLISHED: production already holds these ${prepared.chunks.length} chunks for "${title}". Nothing was written.`);
  }
  return before;
}

// ---------------------------------------------------------------------------
// Staging, promotion and post-promotion verification
// ---------------------------------------------------------------------------

export interface ExecutionDeps {
  supabase: SupabaseClient;
  embedBatch: (texts: string[], onProgress?: (done: number, total: number) => void) => Promise<number[][]>;
  fingerprint?: typeof fingerprintCorpus;
}

interface PromotionResult {
  run_id?: string;
  promoted?: boolean;
  already_promoted?: boolean;
  chunks?: number;
  replaced_chunks?: number;
}

export interface PublicationReport {
  runId: string;
  promotion: PromotionResult;
  before: CorpusFingerprint;
  after: CorpusFingerprint;
}

/**
 * Stages, embeds and promotes one prepared document, then proves production
 * holds exactly what was prepared and nothing else moved.
 *
 * Before promotion, any failure clears the partial staging set and marks the
 * run failed; production is untouched and the previous document stays live.
 * After promotion the swap is committed, so a verification failure is reported
 * loudly instead — it can no longer be cleaned up by this process.
 */
export async function publishDocument(
  prepared: PreparedDocument,
  deps: ExecutionDeps,
  before: CorpusFingerprint
): Promise<PublicationReport> {
  const { row, extraction, chunks } = prepared;
  validatePreparedProvenance(prepared);

  const { data: run, error: runError } = await deps.supabase
    .from('knowledge_ingestion_runs')
    .insert({
      source_title: row.source_title,
      source_path: row.local_path,
      source_content_hash: prepared.sourceContentHash,
      source_root: row.ingestion_source_root,
      source_file_path: row.ingestion_source_path,
      source_file_hash: extraction.sourceSha256,
      expected_chunk_count: chunks.length,
      parser_version: prepared.parserVersion ?? PARSER_VERSION,
      chunker_version: prepared.chunkerVersion ?? CHUNKER_VERSION,
      embedding_model_version: EMBEDDING_MODEL_VERSION,
      state: 'staging',
      ...(prepared.provenance ? { provenance_manifest_sha256: prepared.provenance[0].manifest_sha256 } : {}),
    })
    .select('id')
    .single();
  if (runError || !run) throw new Error(`staging run creation failed: ${runError?.message ?? 'no row'}`);

  let promotion: PromotionResult;
  let embeddings: number[][] = [];
  try {
    embeddings = await deps.embedBatch(chunks, (done, total) => {
      if (done === total || done % 100 === 0) console.log(`[ingest]   embeddings ${done}/${total}`);
    });
    if (embeddings.length !== chunks.length) {
      throw new Error(`embedding count ${embeddings.length} does not match ${chunks.length} chunks`);
    }

    const staged = chunks.map((content, index) => ({
      ingestion_run_id: run.id,
      chunk_index: index,
      content,
      content_hash: prepared.chunkHashes[index],
      embedding: embeddings[index],
      token_count: Math.ceil(content.length / 4),
      ...stagedDocumentFields(row),
      ...preparedChunkMetadata(prepared, index),
      ...(prepared.enrichment ? { enrichment_provenance: prepared.enrichment[index] } : {}),
    }));

    for (let offset = 0; offset < staged.length; offset += STAGING_INSERT_BATCH) {
      const { error } = await deps.supabase
        .from('knowledge_chunk_staging')
        .insert(staged.slice(offset, offset + STAGING_INSERT_BATCH));
      // A partial staging set is harmless: promotion validates completeness and
      // production is untouched until then.
      if (error) throw new Error(`staging insert failed at offset ${offset}: ${error.message}`);
    }

    const { data: result, error: promoteError } = await deps.supabase
      .rpc('promote_staged_document', { p_run_id: run.id });
    if (promoteError) throw new Error(`promotion failed: ${promoteError.message}`);
    promotion = (result ?? {}) as PromotionResult;
    // A run created moments ago cannot legitimately be "already promoted".
    if (promotion.promoted !== true || promotion.already_promoted === true) {
      throw new Error(`promotion did not publish run ${run.id}: ${JSON.stringify(result)}`);
    }
  } catch (err) {
    await recordFailedRun(deps.supabase, run.id, err instanceof Error ? err.message : String(err));
    throw err;
  }

  console.log(`[ingest]   promoted "${row.source_title}": ${JSON.stringify(promotion)}`);

  const after = await (deps.fingerprint ?? fingerprintCorpus)(deps.supabase, row.source_title);
  const problems = verifyPromotion(prepared, run.id, promotion, before, after, embeddings);
  if (problems.length > 0) {
    throw new Error(`POST_PROMOTION_VERIFICATION_FAILED for run ${run.id}: ${problems.join('; ')}`);
  }

  return { runId: run.id, promotion, before, after };
}

/** Clears a failed run's partial staging set but keeps the header for audit.
 *  A run that did reach 'promoted' is never relabelled: if the promotion
 *  committed and only its response was lost, the record must stay truthful.
 *  Cleanup problems are reported separately so they never mask the cause. */
async function recordFailedRun(supabase: SupabaseClient, runId: string, reason: string): Promise<void> {
  const { error: cleanupError } = await supabase
    .from('knowledge_chunk_staging')
    .delete()
    .eq('ingestion_run_id', runId);
  if (cleanupError) {
    console.error(`[ingest]   SECONDARY FAILURE: could not clear staging for run ${runId}: ${cleanupError.message}`);
  }

  const { error: stateError } = await supabase
    .from('knowledge_ingestion_runs')
    .update({ state: 'failed', failure_reason: reason })
    .eq('id', runId)
    .neq('state', 'promoted');
  if (stateError) {
    console.error(`[ingest]   SECONDARY FAILURE: could not mark run ${runId} failed: ${stateError.message}`);
  }
}

/** Per-document fields the runner stages; promotion copies them to every row. */
function stagedDocumentFields(row: RegisterRow): { document_type: string; institution: string | null } {
  return {
    document_type: resolveDocumentType(row.document_class),
    institution: row.publisher === 'political_party' ? null : row.publisher,
  };
}

export function validatePreparedEnrichment(prepared: PreparedDocument): void {
  if (!prepared.enrichment) return;
  if (prepared.enrichment.length !== prepared.chunks.length || !prepared.provenance) throw new Error('INCOMPLETE_PREPARED_ENRICHMENT');
  for (const [index, e] of prepared.enrichment.entries()) {
    validateEnrichmentBinding(knowledgeEnrichmentSchema.parse(e), prepared.chunks[index], index, prepared.provenance[index]);
  }
}

function validatePreparedProvenance(prepared: PreparedDocument): void {
  validatePreparedEnrichment(prepared);
  const pair = `${prepared.parserVersion ?? PARSER_VERSION}+${prepared.chunkerVersion ?? CHUNKER_VERSION}`;
  if (!['pdf_parse_v1+chunk_text_v1', 'pdf_parse_v1+source_record_rows_v1', 'pymupdf_text_v1+source_line_rows_v1', 'prepared_chunks_v1+document_record_chunks_v1'].includes(pair)
    || (pair !== `${PARSER_VERSION}+${CHUNKER_VERSION}` && (!prepared.provenance || !hasValidatedReviewedRows(prepared)))) throw new Error('UNVALIDATED_DOCUMENT_VERSIONS');
  if (prepared.parserVersion === 'prepared_chunks_v1' && (prepared.row.review_approval !== 'approved'
    || prepared.row.retrieval_eligibility !== 'eligible' || prepared.chunks.length < 1 || prepared.chunks.length > MAX_DOCUMENT_CHUNKS)) {
    throw new Error('RELEASE_PUBLICATION_APPROVAL_REQUIRED');
  }
  if (!prepared.provenance && !prepared.publication) return;
  if (!prepared.publication || prepared.provenance?.length !== prepared.chunks.length) {
    throw new Error('INCOMPLETE_PREPARED_PROVENANCE');
  }
  for (const [index, value] of prepared.provenance.entries()) {
    const p = chunkProvenanceSchema.parse(value);
    if (p.chunk_sha256 !== contentHash(prepared.chunks[index]) || p.source_id !== prepared.row.source_id
      || p.derivative_sha256 !== prepared.extraction.sourceSha256 || p.source_content_hash !== prepared.sourceContentHash
      || p.manifest_sha256 !== prepared.provenance[0].manifest_sha256
      || prepared.publication.source_url !== p.source_url || prepared.publication.source_author !== p.source_author
      || prepared.publication.published_at !== (p.publication_date ? `${p.publication_date}T00:00:00.000Z` : null)) {
      throw new Error('PREPARED_PROVENANCE_MISMATCH');
    }
  }
}

export function preparedChunkMetadata(prepared: PreparedDocument, index: number): Record<string, unknown> {
  const p = prepared.provenance?.[index];
  return p ? { ...prepared.publication, page_start: p.page_start, page_end: p.page_end, source_provenance: p } : {};
}

/** Values promote_staged_document() writes on every promoted row. */
const PROMOTED_CONSTANTS = {
  language: 'en',
  classification_status: 'review',
  ingestion_source: 'openpulse_kb_library',
  ingestion_method: 'manual',
} as const;

/** Embeddings come back as pgvector text ("[0.1,...]") or as arrays. */
function storedVector(value: unknown): number[] | null {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value === 'string' && value.startsWith('[')) {
    try { return (JSON.parse(value) as unknown[]).map(Number); } catch { return null; }
  }
  return null;
}

/** float4 storage rounds each component; anything beyond that is a different vector. */
const EMBEDDING_TOLERANCE = 1e-6;

function sameVector(stored: number[] | null, staged: number[] | undefined): boolean {
  if (!stored || !staged || stored.length !== staged.length || stored.length === 0) return false;
  return stored.every((v, i) => Math.abs(v - staged[i]) <= EMBEDDING_TOLERANCE);
}

/** Field-by-field check of one stored target row against what was prepared. */
function targetRowMismatches(
  row: StoredChunk,
  prepared: PreparedDocument,
  runId: string,
  embeddings: number[][]
): string[] {
  const index = storedIndex(row);
  const text = storedText(row);
  const expected: Record<string, unknown> = {
    source_title: prepared.row.source_title,
    title: prepared.row.source_title,
    ...stagedDocumentFields(prepared.row),
    ...preparedChunkMetadata(prepared, index),
    ...PROMOTED_CONSTANTS,
    total_chunks: prepared.chunks.length,
    token_count: Math.ceil((prepared.chunks[index] ?? '').length / 4),
    embedding_model_version: EMBEDDING_MODEL_VERSION,
    ingestion_batch_id: runId,
    ingestion_version: `${prepared.parserVersion ?? PARSER_VERSION}+${prepared.chunkerVersion ?? CHUNKER_VERSION}`,
    source_document_version: prepared.sourceContentHash,
    ...(prepared.enrichment ? { enrichment_provenance: prepared.enrichment[index],
      ...Object.fromEntries(ENRICHMENT_TAG_FIELDS.map(field => [field, prepared.enrichment![index][field]])) } : {}),
  };
  const mismatched = Object.keys(expected).filter((field) => {
    if (field === 'published_at' && typeof row[field] === 'string' && typeof expected[field] === 'string') {
      return Date.parse(row[field]) !== Date.parse(expected[field]);
    }
    return field === 'source_provenance' || field === 'enrichment_provenance' || (ENRICHMENT_TAG_FIELDS as readonly string[]).includes(field)
      ? canonicalJson(row[field]) !== canonicalJson(expected[field])
      : row[field] !== expected[field];
  });
  // The text itself, then the label that is supposed to describe it.
  if (contentHash(text) !== prepared.chunkHashes[index]) mismatched.push('content');
  if (row.content_hash !== contentHash(text)) mismatched.push('content_hash');
  if (!sameVector(storedVector(row.embedding), embeddings[index])) mismatched.push('embedding');
  if (typeof row.fts !== 'string' || row.fts.length === 0) mismatched.push('fts');
  return mismatched;
}

/** Every way production can differ from what a correct promotion leaves. */
export function verifyPromotion(
  prepared: PreparedDocument,
  runId: string,
  promotion: PromotionResult,
  before: CorpusFingerprint,
  after: CorpusFingerprint,
  embeddings: number[][]
): string[] {
  const lastIndex = prepared.chunks.length - 1;
  const problems: string[] = [];
  if (after.target.rows !== prepared.chunks.length) {
    problems.push(`target holds ${after.target.rows} rows, expected ${prepared.chunks.length}`);
  }
  if (after.target.minIndex !== 0 || after.target.maxIndex !== lastIndex) {
    problems.push(`target indexes span ${after.target.minIndex}..${after.target.maxIndex}, expected 0..${lastIndex}`);
  }
  if (after.target.batchIds.length !== 1 || after.target.batchIds[0] !== runId) {
    problems.push(`target rows belong to ${after.target.batchIds.join(', ')}, expected only run ${runId}`);
  }
  if (after.target.digest !== expectedContentDigest(prepared)) {
    problems.push('stored target text differs from the prepared chunks');
  }

  const byField = new Map<string, number[]>();
  for (const row of after.targetRows) {
    for (const field of targetRowMismatches(row, prepared, runId, embeddings)) {
      byField.set(field, [...(byField.get(field) ?? []), storedIndex(row)]);
    }
  }
  for (const [field, indexes] of byField) {
    const shown = indexes.slice(0, 5).join(', ') + (indexes.length > 5 ? ', …' : '');
    problems.push(`target field ${field} wrong on ${indexes.length} row(s) (index ${shown})`);
  }

  if (promotion.replaced_chunks !== before.target.rows) {
    problems.push(`promotion replaced ${promotion.replaced_chunks} rows, preflight saw ${before.target.rows}`);
  }
  if (after.others.rows !== before.others.rows || after.others.digest !== before.others.digest) {
    problems.push(
      `NON-TARGET DOCUMENTS CHANGED: ${before.others.rows} rows (${before.others.digest.slice(0, 12)}) ` +
      `became ${after.others.rows} rows (${after.others.digest.slice(0, 12)})`
    );
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Command line
//
// Every decision here is made BEFORE any environment load, Supabase client or
// embedding import. A live run that targets the wrong document cannot be undone
// by validating later.
// ---------------------------------------------------------------------------

export type ExecutionMode = 'dry-run' | 'execute';

export interface CliInvocation {
  phase: CanonicalPhase;
  mode: ExecutionMode;
  /** Empty means "the whole eligible phase", which only a dry run may request. */
  sourceIds: string[];
}

export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

/** Register ids are opaque tokens, not paths or patterns. */
const SOURCE_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function parseCliArgs(argv: string[]): CliInvocation {
  let phase: string | undefined;
  let dryRun = false;
  let execute = false;
  const sourceIds: string[] = [];

  for (const arg of argv) {
    if (arg.startsWith('--phase=')) {
      if (phase !== undefined) throw new CliError('--phase given more than once');
      phase = arg.slice('--phase='.length);
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--execute') {
      execute = true;
    } else if (arg.startsWith('--source-id=')) {
      const id = arg.slice('--source-id='.length).trim();
      if (!SOURCE_ID_SHAPE.test(id)) throw new CliError(`malformed --source-id=${arg.slice('--source-id='.length)}`);
      if (sourceIds.includes(id)) throw new CliError(`--source-id=${id} given more than once`);
      sourceIds.push(id);
    } else {
      throw new CliError(`unknown argument: ${arg}`);
    }
  }

  // No implicit phase. The previous default silently meant "repair", so a typo
  // in the flag name ran the repair phase instead of failing.
  if (phase === undefined) throw new CliError('--phase is required (repair or new)');
  if (phase !== 'repair' && phase !== 'new') throw new CliError(`unknown --phase=${phase}; use repair or new`);

  // Exactly one mode. Neither is an ambiguous request; both is a contradiction.
  if (dryRun && execute) throw new CliError('--dry-run and --execute are mutually exclusive');
  if (!dryRun && !execute) throw new CliError('one of --dry-run or --execute is required');

  // A live run targets exactly one document in this release. Batch promotion is
  // a separate decision with a separate blast radius.
  if (execute && sourceIds.length !== 1) {
    throw new CliError(
      sourceIds.length === 0
        ? '--execute requires exactly one --source-id'
        : `--execute accepts exactly one --source-id in this release, got ${sourceIds.length}`
    );
  }

  return { phase, mode: execute ? 'execute' : 'dry-run', sourceIds };
}

/** Narrows an already-gated selection to the requested ids, refusing anything
 *  the register does not clear. Runs on the FULL register so an id that exists
 *  but is blocked reports why, instead of looking like a typo. */
export function resolveTargets(
  rows: RegisterRow[],
  phase: CanonicalPhase,
  sourceIds: string[]
): RegisterRow[] {
  const eligible = selectCanonicalWork(rows, phase);
  if (sourceIds.length === 0) return eligible;

  const wanted = phase === 'repair' ? 'repair_replace' : 'new_ingest';
  const picked: RegisterRow[] = [];

  for (const id of sourceIds) {
    const inRegister = rows.filter((r) => r.source_id === id);
    if (inRegister.length === 0) throw new CliError(`--source-id=${id} is not in the register`);
    if (inRegister.length > 1) {
      throw new CliError(`--source-id=${id} appears ${inRegister.length} times in the register`);
    }
    const match = eligible.find((r) => r.source_id === id);
    if (!match) {
      const row = inRegister[0]!;
      const why =
        row.ingestion_disposition !== wanted
          ? `disposition=${row.ingestion_disposition || '(unset)'} is not ${wanted} for --phase=${phase}`
          : `blocked by register gates (storage_mode=${row.storage_mode || '(unset)'}, ` +
            `retrieval_eligibility=${row.retrieval_eligibility || '(unset)'}, ` +
            `extraction_status=${row.extraction_status || '(unset)'}, ` +
            `review_approval=${row.review_approval || '(unset)'})`;
      throw new CliError(`--source-id=${id} is not eligible: ${why}`);
    }
    picked.push(match);
  }
  // Register order, not argument order, so output is stable.
  return eligible.filter((r) => picked.includes(r));
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface RunnerEnvironment {
  readRegister: () => string;
  prepareSource?: (row: RegisterRow) => Promise<PreparationOutcome>;
  /** Loads credentials, the database client and the embedding provider. Called
   *  only for --execute, and only after the target has been prepared locally. */
  loadExecutionDeps: () => Promise<ExecutionDeps>;
}

const USAGE = [
  '[ingest] usage: --phase=repair|new (--dry-run | --execute) [--source-id=ID ...]',
  '[ingest]        --execute requires exactly one --source-id',
];

function describeFingerprint(label: string, f: CorpusFingerprint): string {
  return (
    `[ingest]   ${label}: target rows=${f.target.rows} indexes=${f.target.minIndex ?? '-'}..${f.target.maxIndex ?? '-'} ` +
    `batches=${f.target.batchIds.join(',') || '-'} digest=${f.target.digest.slice(0, 16)} | ` +
    `others rows=${f.others.rows} documents=${f.others.documents} digest=${f.others.digest.slice(0, 16)}`
  );
}

/** Returns the process exit code. Never throws for an expected refusal. */
export async function runCanonicalIngestion(argv: string[], env: RunnerEnvironment): Promise<number> {
  let invocation: CliInvocation;
  try {
    invocation = parseCliArgs(argv);
  } catch (err) {
    if (err instanceof CliError) {
      console.error(`[ingest] ${err.message}`);
      for (const line of USAGE) console.error(line);
      return 1;
    }
    throw err;
  }

  const rows = loadValidatedRegister(env);
  if (!rows) return 1;
  const work = selectWork(rows, invocation);
  if (!work) return 1;

  const targeting = invocation.sourceIds.length > 0 ? invocation.sourceIds.join(',') : 'all-eligible';
  console.log(
    `[ingest] phase=${invocation.phase} mode=${invocation.mode} target=${targeting} ` +
    `register_rows=${rows.length} selected=${work.length}`
  );
  // Say out loud what is about to be touched, before anything is touched.
  for (const r of work) console.log(`[ingest] selected: ${r.source_id} "${r.source_title}"`);

  if (work.length === 0) {
    console.log('[ingest] nothing eligible under the register; exiting without changes');
    return 0;
  }

  return invocation.mode === 'dry-run' ? runDry(work, env.prepareSource) : runExecute(work, env);
}

/** Parsed, validated register, or null after reporting why it cannot be used. */
function loadValidatedRegister(env: RunnerEnvironment): RegisterRow[] | null {
  let rows: RegisterRow[];
  try {
    rows = parseRegisterCsv(env.readRegister());
  } catch (err) {
    console.error(`[ingest] canonical source register unreadable: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const registerErrors = validateRegister(rows);
  if (registerErrors.length > 0) {
    console.error(`[ingest] register validation failed with ${registerErrors.length} problem(s):`);
    for (const e of registerErrors) console.error(`[ingest]   - ${e}`);
    return null;
  }
  const held = heldForReview(rows);
  if (held.length > 0) {
    console.warn(`[ingest] ${held.length} row(s) held for manual review and excluded from this run:`);
    for (const r of held) console.warn(`[ingest]   - ${r.source_id} "${r.source_title}" (review_approval=${r.review_approval || 'unset'})`);
  }
  return rows;
}

/** The register-cleared targets, or null after reporting a refusal. */
function selectWork(rows: RegisterRow[], invocation: CliInvocation): RegisterRow[] | null {
  try {
    return resolveTargets(rows, invocation.phase, invocation.sourceIds);
  } catch (err) {
    if (err instanceof CliError) {
      console.error(`[ingest] ${err.message}`);
      return null;
    }
    throw err;
  }
}

/** No client, no provider, no credentials: a dry run cannot write or embed. */
async function runDry(work: RegisterRow[], prepareSource = prepareDocument): Promise<number> {
  const stats = { processed: 0, quarantined: 0, skipped: 0, errors: [] as string[] };
  for (const row of work) {
    console.log(`[ingest] ${row.source_id} "${row.source_title}" (${row.document_class}, ${row.ingestion_disposition})`);
    try {
      const outcome = await prepareSource(row);
      if (outcome.status !== 'ready') {
        console.error(`[ingest] ${outcome.reason}`);
        stats[outcome.status] += 1;
        stats.errors.push(outcome.reason);
        continue;
      }
      const { extraction, chunks } = outcome.prepared;
      console.log(
        `[ingest]   source=${path.basename(extraction.usedPath)} pages=${extraction.pageCount} ` +
        `chars=${extraction.text.length} chunks=${chunks.length}`
      );
      console.log(`[ingest]   dry-run: would stage and promote ${chunks.length} chunks`);
      stats.processed += 1;
    } catch (err) {
      const reason = `ERROR ${row.source_id}: ${err instanceof Error ? err.message : String(err)}`;
      console.error(`[ingest] ${reason}`);
      stats.errors.push(reason);
    }
  }
  console.log('[ingest] ---------------------------------------------');
  console.log(`[ingest] complete: processed=${stats.processed} quarantined=${stats.quarantined} skipped=${stats.skipped}`);
  if (stats.errors.length > 0) {
    console.log(`[ingest] ${stats.errors.length} problem(s):`);
    for (const p of stats.errors) console.log(`[ingest]   - ${p}`);
    return 1;
  }
  return 0;
}

/**
 * One document, in an order that makes every refusal free:
 *   1. prepare locally (hash, parse, quality, limits) — no credentials yet;
 *   2. load credentials and clients;
 *   3. read-only preflight — refuse a replay or a live run, fingerprint state;
 *   4. the first write: run header, then embed, stage, promote, verify.
 */
async function runExecute(work: RegisterRow[], env: RunnerEnvironment): Promise<number> {
  // parseCliArgs already requires exactly one id; this keeps the invariant
  // local, so no later change to targeting can turn execute into a batch.
  if (work.length !== 1) {
    console.error(`[ingest] --execute resolved ${work.length} documents; exactly one is required`);
    return 1;
  }
  const row = work[0];
  console.log(`[ingest] ${row.source_id} "${row.source_title}" (${row.document_class}, ${row.ingestion_disposition})`);

  let outcome: PreparationOutcome;
  try {
    outcome = await (env.prepareSource ?? prepareDocument)(row);
  } catch (err) {
    console.error(`[ingest] ERROR ${row.source_id}: ${err instanceof Error ? err.message : String(err)}`);
    console.error('[ingest] refused before loading credentials; nothing was written');
    return 1;
  }
  if (outcome.status !== 'ready') {
    console.error(`[ingest] ${outcome.reason}`);
    console.error('[ingest] refused before loading credentials; nothing was written');
    return 1;
  }
  const prepared = outcome.prepared;
  try { validatePreparedProvenance(prepared); } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  console.log(
    `[ingest]   source=${path.basename(prepared.extraction.usedPath)} file_sha256=${prepared.extraction.sourceSha256} ` +
    `text_sha256=${prepared.sourceContentHash} pages=${prepared.extraction.pageCount} chunks=${prepared.chunks.length}`
  );

  let deps: ExecutionDeps;
  try {
    deps = await env.loadExecutionDeps();
  } catch (err) {
    console.error(`[ingest] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  let before: CorpusFingerprint;
  try {
    before = await preflightExecution(deps.supabase, prepared);
  } catch (err) {
    console.error(`[ingest] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  console.log(describeFingerprint('before', before));

  try {
    const report = await publishDocument(prepared, deps, before);
    console.log(describeFingerprint('after ', report.after));
    console.log(`[ingest] complete: promoted run ${report.runId}; ${prepared.chunks.length} chunks verified; other documents unchanged`);
    return 0;
  } catch (err) {
    console.error(`[ingest] ERROR ${row.source_id}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function loadEnvLocal(): void {
  const envPath = path.join(process.cwd(), '.env.local');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (!match) continue;
    if (process.env[match[1]] !== undefined) continue;
    process.env[match[1]] = match[2].replace(/^"|"$/g, '');
  }
}

export async function loadProductionDeps(): Promise<ExecutionDeps> {
  loadEnvLocal();
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey || !process.env.OPENAI_API_KEY) {
    throw new Error('missing env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, OPENAI_API_KEY');
  }
  const { createClient } = await import('@supabase/supabase-js');
  const { embedBatch } = await import('../lib/knowledge/embed');
  return { supabase: createClient(supabaseUrl, serviceRoleKey), embedBatch };
}

export async function main(): Promise<void> {
  process.exitCode = await runCanonicalIngestion(process.argv.slice(2), {
    readRegister: () => {
      if (!existsSync(REGISTER_PATH)) throw new Error(`not found at ${REGISTER_PATH}`);
      return readFileSync(REGISTER_PATH, 'utf8');
    },
    loadExecutionDeps: loadProductionDeps,
  });
}

// Only run when invoked directly, so the exported helpers stay importable.
const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  main().catch((err) => {
    console.error('[ingest] fatal:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
