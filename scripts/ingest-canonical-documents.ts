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
 *   npx tsx scripts/ingest-canonical-documents.ts --phase=repair [--dry-run]
 *   npx tsx scripts/ingest-canonical-documents.ts --phase=new    [--dry-run]
 *
 * --dry-run performs no embedding calls and no database writes of any kind.
 */

import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkText } from '../lib/knowledge/chunk';
import { parsePDF } from '../lib/knowledge/parse-pdf';
import { MAX_DOCUMENT_CHUNKS, MAX_DOCUMENT_PAGES } from '../lib/knowledge/limits';

const KB_ROOT = process.env.KB_ROOT ?? path.join(homedir(), 'openpulse-kb');
const KB_REPAIRED = process.env.KB_REPAIRED ?? path.join(homedir(), 'openpulse-kb-repaired');
const REGISTER_PATH = path.join(process.cwd(), 'docs/phase-3/canonical-source-register.csv');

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
export const PRODUCTION_DOCUMENT_TYPES = new Set([
  'article', 'white_paper', 'report', 'speech', 'press_release', 'manifesto',
  'ruling', 'parliamentary_record', 'budget', 'policy_document',
  'research_document', 'legislation', 'municipal_notice',
]);

export const DOCUMENT_TYPE_MAP: Record<string, string> = {
  manifesto: 'manifesto',
  legislation: 'legislation',
  white_paper: 'white_paper',
  budget: 'budget',
  speech: 'speech',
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
  'local_path', 'document_class', 'evidence_state', 'source_authority', 'factual_reliability',
  'leading_indicator_value', 'election_scope', 'publication_date', 'version', 'supersedes',
  'cadence', 'acquisition_method', 'storage_mode', 'priority', 'current_production_state',
  'ingestion_disposition', 'extraction_status', 'review_approval', 'ocr_status',
  'retrieval_eligibility', 'chars_per_page', 'pages', 'extracted_chars', 'observed_chunks_pmg',
  'chunking_version_current', 'chunking_version_proposed', 'last_checked', 'notes',
];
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

  if (totalChars < MIN_EXTRACTED_CHARS) {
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

/** Anything ambiguous is an error, not a warning. A register that cannot be
 *  trusted must stop the run rather than silently ingest a subset. */
export function validateRegister(rows: RegisterRow[]): string[] {
  const errors: string[] = [];
  const seenIds = new Set<string>();
  const seenTitles = new Map<string, string>();

  if (rows.length === 0) errors.push('register contains no rows');

  for (const row of rows) {
    const id = row.source_id;
    if (!id) { errors.push('row with empty source_id'); continue; }
    if (seenIds.has(id)) errors.push(`duplicate source_id ${id}`);
    seenIds.add(id);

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

    // Two rows publishing to the same production title would race each other.
    if (CANONICAL_DISPOSITIONS.has(row.ingestion_disposition)) {
      const prior = seenTitles.get(row.source_title);
      if (prior) errors.push(`${id}: source_title "${row.source_title}" already claimed by ${prior}`);
      seenTitles.set(row.source_title, id);

      if (!CANONICAL_STORAGE_MODES.has(row.storage_mode)) {
        errors.push(
          `${id}: disposition ${row.ingestion_disposition} contradicts storage_mode ${row.storage_mode}`
        );
      }
      if (!row.local_path) errors.push(`${id}: canonical row has no local_path`);
      try {
        resolveDocumentType(row.document_class);
      } catch (err) {
        errors.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
      }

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

export function selectCanonicalWork(rows: RegisterRow[], phase: 'repair' | 'new'): RegisterRow[] {
  const wanted = phase === 'repair' ? 'repair_replace' : 'new_ingest';
  return rows.filter(
    (r) =>
      r.ingestion_disposition === wanted &&
      CANONICAL_STORAGE_MODES.has(r.storage_mode) &&
      // Review-band documents are never automatically selectable.
      (r.extraction_status !== 'low_density_review' || r.review_approval === 'approved')
  );
}

/** Repaired/OCR variants are alternative sources for the same document, tried
 *  in order. They are never separate canonical documents. */
export function resolveSourceCandidates(row: RegisterRow): string[] {
  const primary = path.join(KB_ROOT, row.local_path);
  if (row.ingestion_disposition !== 'repair_replace') return [primary];

  const base = path.basename(row.local_path).replace(/\.pdf$/i, '');
  return [
    path.join(KB_REPAIRED, `${base}_OCR.pdf`),
    path.join(KB_REPAIRED, `${base}_REPAIRED.pdf`),
    path.join(KB_REPAIRED, `${base}_GS_REPAIRED.pdf`),
    primary,
  ].filter((p, i, all) => all.indexOf(p) === i);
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

interface Extraction { text: string; pageCount: number; usedPath: string; }

async function extractWithFallbacks(
  candidates: string[],
  documentClass: string,
  reviewApproved: boolean
): Promise<Extraction | null> {
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = await parsePDF(readFileSync(candidate));
      const text = normalizeExtractedText(parsed.text);
      const quality = assessExtractionQuality(text, parsed.pageCount, documentClass);
      if (quality.status === 'quarantined') {
        console.warn(`[ingest]   quarantined ${path.basename(candidate)}: ${quality.reason}`);
        continue;
      }
      // Only a clean pass proceeds automatically. A review-band extraction stops
      // here — before any embedding or write — unless a reviewer approved it.
      if (quality.status === 'low_density_review' && !reviewApproved) {
        console.warn(`[ingest]   held for review ${path.basename(candidate)}: ${quality.reason}`);
        continue;
      }
      return { text, pageCount: parsed.pageCount, usedPath: candidate };
    } catch (err) {
      console.warn(`[ingest]   extraction error on ${path.basename(candidate)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Staging and promotion
// ---------------------------------------------------------------------------

interface Deps {
  supabase: SupabaseClient;
  embedBatch: (texts: string[], onProgress?: (done: number, total: number) => void) => Promise<number[][]>;
  dryRun: boolean;
}

async function stageAndPromote(
  row: RegisterRow,
  extraction: Extraction,
  chunks: string[],
  deps: Deps
): Promise<void> {
  const sourceHash = contentHash(extraction.text);

  const { data: run, error: runError } = await deps.supabase
    .from('knowledge_ingestion_runs')
    .insert({
      source_title: row.source_title,
      source_path: row.local_path,
      source_content_hash: sourceHash,
      expected_chunk_count: chunks.length,
      parser_version: PARSER_VERSION,
      chunker_version: CHUNKER_VERSION,
      embedding_model_version: EMBEDDING_MODEL_VERSION,
      state: 'staging',
    })
    .select('id')
    .single();
  if (runError || !run) throw new Error(`staging run creation failed: ${runError?.message ?? 'no row'}`);

  try {
    const embeddings = await deps.embedBatch(chunks, (done, total) => {
      if (done === total || done % 100 === 0) console.log(`[ingest]   embeddings ${done}/${total}`);
    });

    const staged = chunks.map((content, index) => ({
      ingestion_run_id: run.id,
      chunk_index: index,
      content,
      content_hash: contentHash(content),
      embedding: embeddings[index],
      token_count: Math.ceil(content.length / 4),
      document_type: resolveDocumentType(row.document_class),
      institution: row.publisher === 'political_party' ? null : row.publisher,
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

    console.log(`[ingest]   promoted "${row.source_title}": ${JSON.stringify(result)}`);
  } catch (err) {
    await deps.supabase
      .from('knowledge_ingestion_runs')
      .update({ state: 'failed', failure_reason: err instanceof Error ? err.message : String(err) })
      .eq('id', run.id);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

interface RunStats { processed: number; quarantined: number; skipped: number; errors: string[]; }

async function processRow(row: RegisterRow, deps: Deps, stats: RunStats): Promise<void> {
  console.log(`[ingest] ${row.source_id} "${row.source_title}" (${row.document_class}, ${row.ingestion_disposition})`);

  const candidates = resolveSourceCandidates(row);
  const extraction = await extractWithFallbacks(
    candidates,
    row.document_class,
    row.review_approval === 'approved'
  );
  if (!extraction) {
    const reason = `QUARANTINE ${row.source_id}: no candidate produced acceptable text`;
    console.error(`[ingest] ${reason}`);
    stats.quarantined += 1;
    stats.errors.push(reason);
    return;
  }

  if (extraction.pageCount > MAX_DOCUMENT_PAGES) {
    const reason = `SKIP ${row.source_id}: ${extraction.pageCount} pages exceeds the ${MAX_DOCUMENT_PAGES} limit — split required`;
    console.error(`[ingest] ${reason}`);
    stats.skipped += 1;
    stats.errors.push(reason);
    return;
  }

  const chunks = chunkText(extraction.text).map((c) => c.text);
  if (chunks.length === 0) {
    const reason = `SKIP ${row.source_id}: chunker produced no chunks`;
    stats.skipped += 1;
    stats.errors.push(reason);
    return;
  }
  if (chunks.length > MAX_DOCUMENT_CHUNKS) {
    const reason = `SKIP ${row.source_id}: ${chunks.length} chunks exceeds the ${MAX_DOCUMENT_CHUNKS} limit — split required`;
    console.error(`[ingest] ${reason}`);
    stats.skipped += 1;
    stats.errors.push(reason);
    return;
  }

  console.log(
    `[ingest]   source=${path.basename(extraction.usedPath)} pages=${extraction.pageCount} ` +
    `chars=${extraction.text.length} chunks=${chunks.length}`
  );

  if (deps.dryRun) {
    console.log(`[ingest]   dry-run: would stage and promote ${chunks.length} chunks`);
    stats.processed += 1;
    return;
  }

  await stageAndPromote(row, extraction, chunks, deps);
  stats.processed += 1;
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

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const phaseArg = args.find((a) => a.startsWith('--phase='))?.slice('--phase='.length) ?? 'repair';
  const dryRun = args.includes('--dry-run');

  if (phaseArg !== 'repair' && phaseArg !== 'new') {
    console.error(`[ingest] unknown --phase=${phaseArg}; use repair or new`);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(REGISTER_PATH)) {
    console.error(`[ingest] canonical source register not found at ${REGISTER_PATH}`);
    process.exitCode = 1;
    return;
  }

  const rows = parseRegisterCsv(readFileSync(REGISTER_PATH, 'utf8'));
  const registerErrors = validateRegister(rows);
  if (registerErrors.length > 0) {
    console.error(`[ingest] register validation failed with ${registerErrors.length} problem(s):`);
    for (const e of registerErrors) console.error(`[ingest]   - ${e}`);
    process.exitCode = 1;
    return;
  }

  const held = heldForReview(rows);
  if (held.length > 0) {
    console.warn(`[ingest] ${held.length} row(s) held for manual review and excluded from this run:`);
    for (const r of held) console.warn(`[ingest]   - ${r.source_id} "${r.source_title}" (review_approval=${r.review_approval || 'unset'})`);
  }

  const work = selectCanonicalWork(rows, phaseArg);
  console.log(`[ingest] phase=${phaseArg} dry_run=${dryRun} register_rows=${rows.length} eligible=${work.length}`);
  if (work.length === 0) {
    console.log('[ingest] nothing eligible under the register; exiting without changes');
    return;
  }

  let deps: Deps;
  if (dryRun) {
    // No client, no provider: a dry run cannot write or embed even by mistake.
    deps = {
      supabase: null as unknown as SupabaseClient,
      embedBatch: async () => { throw new Error('DRY_RUN_MUST_NOT_EMBED'); },
      dryRun: true,
    };
  } else {
    loadEnvLocal();
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceRoleKey || !process.env.OPENAI_API_KEY) {
      console.error('[ingest] missing env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, OPENAI_API_KEY');
      process.exitCode = 1;
      return;
    }
    const { createClient } = await import('@supabase/supabase-js');
    const { embedBatch } = await import('../lib/knowledge/embed');
    deps = { supabase: createClient(supabaseUrl, serviceRoleKey), embedBatch, dryRun: false };
  }

  const stats: RunStats = { processed: 0, quarantined: 0, skipped: 0, errors: [] };
  for (const row of work) {
    try {
      await processRow(row, deps, stats);
    } catch (err) {
      const reason = `ERROR ${row.source_id}: ${err instanceof Error ? err.message : String(err)}`;
      console.error(`[ingest] ${reason}`);
      stats.errors.push(reason);
    }
  }

  console.log('[ingest] ---------------------------------------------');
  console.log(
    `[ingest] complete: processed=${stats.processed} quarantined=${stats.quarantined} skipped=${stats.skipped}`
  );
  if (stats.errors.length > 0) {
    console.log(`[ingest] ${stats.errors.length} problem(s):`);
    for (const p of stats.errors) console.log(`[ingest]   - ${p}`);
    process.exitCode = 1;
  }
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
