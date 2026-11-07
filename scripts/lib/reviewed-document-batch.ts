import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { chunkProvenanceSchema, sourceSpanSchema } from '../../lib/knowledge/provenance';
import { prepareDocument, readApprovedSource, assessExtractionQuality, type PreparationOutcome, type PreparedDocument, type RegisterRow } from '../ingest-canonical-documents';
import { extractReviewedPages, validateRowChunks, wordsOf, sealReviewedRows } from './reviewed-row-chunks';

const sha = z.string().regex(/^[0-9a-f]{64}$/);
const positive = z.number().int().positive();
const nonnegative = z.number().int().nonnegative();
const basis = z.literal('original_pdf_physical_page_1_based');
const artifact = z.object({ path: z.string().min(1), sha256: sha });
const documentSchema = z.object({
  source_id: z.string().min(1), title: z.string().min(1), publisher: z.string().min(1),
  source_url: z.url().refine(s => /^https?:\/\//.test(s)),
  publication_date: z.iso.date().nullable(),
  publication_date_state: z.enum(['known', 'unknown']),
  document_class: z.string().min(1),
  original_source: artifact.extend({ pages: positive }),
  source_units: artifact.optional(),
  derivation: z.object({ selected_original_pages: z.array(positive).min(1) }),
  derivative: artifact.extend({ root: z.enum(['library', 'repaired']), pages: positive, source_content_hash: sha }),
  chunk_set: z.object({ file: z.string(), file_sha256: sha, count: positive, set_sha256: sha,
    page_reference_basis: basis, prior_omitted_passages: z.array(z.json()), additional_omissions: z.array(z.json()) }),
});
const manifestSchema = z.object({
  register: z.string(), register_sha256: sha, kb_repaired_root: z.string(),
  parser_version: z.enum(['pdf_parse_v1', 'pymupdf_text_v1']), chunker_version: z.enum(['chunk_text_v1', 'source_line_rows_v1', 'source_record_rows_v1']),
  document_count: positive, total_proposed_chunks: positive,
  documents: z.array(documentSchema).min(1), corrections_file: artifact,
});
const chunkFileSchema = z.object({ source_id: z.string(), page_reference_basis: basis,
  chunks: z.array(z.object({ index: nonnegative, text: z.string().min(1), sha256: sha,
    page_start: positive, page_end: positive, derivative_page_start: positive, derivative_page_end: positive,
    word_start: nonnegative, word_end_exclusive: nonnegative,
    source_spans: z.array(sourceSpanSchema).min(1),
  })).min(1),
});
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function verifiedBytes(file: string, expected: string): Buffer {
  const bytes = readFileSync(file);
  if (hash(bytes) !== expected) throw new Error(`REVIEWED_ARTIFACT_HASH_MISMATCH: ${file}`);
  return bytes;
}

/** Sidecars must remain inside the reviewed batch, including through symlinks. */
function inside(root: string, relative: string): string {
  if (path.isAbsolute(relative)) throw new Error('REVIEWED_SIDECAR_ABSOLUTE_PATH');
  const candidate = realpathSync(path.resolve(root, relative));
  if (!candidate.startsWith(realpathSync(root) + path.sep)) throw new Error('REVIEWED_SIDECAR_ESCAPES_BATCH');
  return candidate;
}

export function loadReviewedBatch(manifestPath: string, expectedManifestSha256: string) {
  sha.parse(expectedManifestSha256);
  // The digest comes from the operator's reviewed receipt, never from the sidecar itself.
  const manifest = manifestSchema.parse(JSON.parse(verifiedBytes(manifestPath, expectedManifestSha256).toString('utf8')));
  const base = path.dirname(realpathSync(manifestPath));
  if (!['pdf_parse_v1+chunk_text_v1', 'pdf_parse_v1+source_record_rows_v1', 'pymupdf_text_v1+source_line_rows_v1'].includes(`${manifest.parser_version}+${manifest.chunker_version}`)) throw new Error('UNSUPPORTED_REVIEWED_VERSION_PAIR');
  const registerText = verifiedBytes(manifest.register, manifest.register_sha256).toString('utf8');
  const corrections = z.record(z.string(), z.json()).parse(JSON.parse(verifiedBytes(
    inside(base, manifest.corrections_file.path), manifest.corrections_file.sha256).toString('utf8')));
  const docs = new Map(manifest.documents.map(d => [d.source_id, d]));
  if (docs.size !== manifest.documents.length || docs.size !== manifest.document_count
    || manifest.documents.reduce((n, d) => n + d.chunk_set.count, 0) !== manifest.total_proposed_chunks) {
    throw new Error('REVIEWED_BATCH_COUNT_MISMATCH');
  }

  function bind(prepared: PreparedDocument): PreparedDocument {
    const row = prepared.row;
    const d = docs.get(row.source_id);
    if (!d) throw new Error(`SOURCE_NOT_IN_REVIEWED_BATCH: ${row.source_id}`);
    if (d.title !== row.source_title || d.document_class !== row.document_class || d.source_url !== row.source_url
      || d.derivative.root !== row.ingestion_source_root || d.derivative.path !== row.ingestion_source_path
      || d.derivative.sha256 !== prepared.extraction.sourceSha256 || d.derivative.source_content_hash !== prepared.sourceContentHash
      || d.derivative.pages !== prepared.extraction.pageCount) throw new Error('REVIEWED_SOURCE_BINDING_MISMATCH');
    if ((d.publication_date !== null) !== (d.publication_date_state === 'known')) throw new Error('REVIEWED_PUBLICATION_DATE_STATE_MISMATCH');
    verifiedBytes(d.original_source.path, d.original_source.sha256);
    const selection = d.derivation.selected_original_pages;
    if (selection.length !== d.derivative.pages || selection.some((p, i) => p > d.original_source.pages || (i > 0 && p <= selection[i - 1]))) {
      throw new Error('REVIEWED_PAGE_SELECTION_INVALID');
    }
    const file = chunkFileSchema.parse(JSON.parse(verifiedBytes(inside(base, d.chunk_set.file), d.chunk_set.file_sha256).toString('utf8')));
    if (file.source_id !== row.source_id || file.chunks.length !== prepared.chunks.length || file.chunks.length !== d.chunk_set.count
      || hash(file.chunks.map(c => c.sha256).join('\n')) !== d.chunk_set.set_sha256) throw new Error('REVIEWED_CHUNK_SET_MISMATCH');
    const words = prepared.extraction.text.split(/\s+/);
    const provenance = file.chunks.map((c, i) => {
      if (c.index !== i || c.text !== prepared.chunks[i] || c.sha256 !== prepared.chunkHashes[i]
        || hash(c.text) !== c.sha256 || words.slice(c.word_start, c.word_end_exclusive).join(' ') !== c.text
        || c.source_spans.some(s => selection[s.derivative_page - 1] !== s.original_page)) {
        throw new Error(`REVIEWED_CHUNK_MISMATCH: ${row.source_id}/${i}`);
      }
      return chunkProvenanceSchema.parse({
        ...c, version: 1, ...(manifest.chunker_version !== 'chunk_text_v1' ? { chunker_version: manifest.chunker_version } : {}), source_id: row.source_id, manifest_sha256: expectedManifestSha256,
        source_url: d.source_url, source_author: d.publisher,
        publication_date: d.publication_date, publication_date_state: d.publication_date_state,
        original_sha256: d.original_source.sha256, original_file: path.basename(d.original_source.path),
        original_pages: d.original_source.pages, derivative_sha256: d.derivative.sha256,
        derivative_file: d.derivative.path, derivative_pages: d.derivative.pages,
        source_content_hash: prepared.sourceContentHash, chunk_sha256: c.sha256,
        page_reference_basis: d.chunk_set.page_reference_basis,
        omissions: [...d.chunk_set.prior_omitted_passages, ...d.chunk_set.additional_omissions],
        corrections_sha256: manifest.corrections_file.sha256, corrections: corrections[row.source_id] ?? null,
      });
    });
    return { ...prepared, provenance, publication: {
      source_url: d.source_url, source_author: d.publisher,
      published_at: d.publication_date === null ? null : `${d.publication_date}T00:00:00.000Z`,
    } };
  }
  async function prepare(row: RegisterRow): Promise<PreparationOutcome> {
    if (row.review_approval !== 'approved' || row.retrieval_eligibility !== 'eligible') throw new Error('REVIEWED_APPROVAL_REQUIRED');
    const d = docs.get(row.source_id);
    if (!d) throw new Error('SOURCE_NOT_IN_REVIEWED_BATCH');
    const roots = { repaired: manifest.kb_repaired_root };
    if (manifest.chunker_version === 'chunk_text_v1') {
      const result = await prepareDocument(row, roots);
      return result.status === 'ready' ? { status: 'ready', prepared: bind(result.prepared) } : result;
    }
    if (!d.source_units) throw new Error('REVIEWED_SOURCE_UNITS_REQUIRED');
    const approved = readApprovedSource(row, roots);
    const pages = extractReviewedPages(approved.buffer);
    const text = wordsOf(pages.join('\n')).join(' ');
    const quality = assessExtractionQuality(pages.join('\n'), pages.length, row.document_class);
    if (quality.status === 'quarantined') throw new Error(`REVIEWED_EXTRACTION_QUALITY: ${quality.reason}`);
    let extraction = { text, pageCount: pages.length, usedPath: approved.resolvedPath, sourceSha256: approved.sha256 };
    if (manifest.parser_version === 'pdf_parse_v1') {
      const fixed = await prepareDocument(row, roots);
      if (fixed.status !== 'ready') return fixed;
      if (wordsOf(fixed.prepared.extraction.text).join(' ') !== text) throw new Error('REVIEWED_PARSER_TOKEN_DRIFT');
      extraction = fixed.prepared.extraction;
    }
    const file = chunkFileSchema.parse(JSON.parse(verifiedBytes(inside(base, d.chunk_set.file), d.chunk_set.file_sha256).toString('utf8')));
    const units = JSON.parse(verifiedBytes(inside(base, d.source_units.path), d.source_units.sha256).toString('utf8'));
    validateRowChunks(pages, d.derivation.selected_original_pages, units, file.chunks, manifest.chunker_version);
    const prepared = bind({ row, extraction, chunks: file.chunks.map(c => c.text), chunkHashes: file.chunks.map(c => c.sha256), sourceContentHash: hash(extraction.text) });
    return { status: 'ready', prepared: sealReviewedRows({ ...prepared, parserVersion: manifest.parser_version, chunkerVersion: manifest.chunker_version }) };
  }
  return {
    prepare,
    registerText, sourceIds: [...docs.keys()], roots: { repaired: manifest.kb_repaired_root },
    bind: (prepared: PreparedDocument) => {
      if (manifest.chunker_version !== 'chunk_text_v1') throw new Error('REVIEWED_ROWS_REQUIRE_SOURCE_PREPARATION');
      return bind(prepared);
    },
    contains: (row: RegisterRow) => docs.has(row.source_id),
  };
}
