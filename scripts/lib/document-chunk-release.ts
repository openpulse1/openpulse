import { readFileSync, realpathSync, openSync, readSync, closeSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { chunkProvenanceSchema, PDF_PAGE_BASIS, TABLE_ROW_BASIS } from '../../lib/knowledge/provenance';
import { parseRegisterCsv, resolveDocumentType, type PreparedDocument } from '../ingest-canonical-documents';
import { sealReviewedRows } from './reviewed-row-chunks';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const positive = z.number().int().positive();
const offset = z.number().int().nonnegative();
const artifact = z.object({ path: z.string().min(1), sha256: sha });
const document = z.object({
  source_id: z.string().min(1), identity: z.string().min(1), title: z.string().min(1),
  publisher: z.string().min(1), source_url: z.string().nullable(), publication_date: z.iso.date().nullable(),
  document_class: z.string().min(1), source: artifact.extend({ pages: positive }),
  chunks: artifact, chunk_count: positive, format: z.enum(['legacy_json', 'document_record_chunks_v1']),
  metadata: z.record(z.string(), z.json()), omissions: z.array(z.json()),
});
const releaseSchema = z.object({
  schema_version: z.literal('document_chunk_release_v1'), inventory: artifact, register: artifact,
  artifacts: z.record(z.string(), artifact), documents: z.array(document).min(1),
  registered_source_ids: z.array(z.string()).min(1), source_count: positive, chunk_count: positive,
});
const unitSchema = z.object({ start_char: offset, end_char: positive, text_sha256: sha, row: positive.optional() }).passthrough();
const recordSchema = z.object({
  schema_version: z.literal('document_record_chunks_v1'), chunk_id: z.string().min(1),
  source_id: z.string(), source_sha256: sha, text: z.string().min(1), text_sha256: sha,
  page_start: positive, page_end: positive, word_count: positive, char_count: positive,
  review_approval: z.literal('pending'), retrieval_eligibility: z.literal('blocked'),
  units: z.array(unitSchema).min(1),
  // Absent means PDF pages. Table chunks name their sheet and give every record its physical row.
  page_reference_basis: z.enum([PDF_PAGE_BASIS, TABLE_ROW_BASIS]).optional(),
  source_table: z.string().trim().min(1).max(200).optional(),
}).passthrough();
const legacySchema = z.object({ index: offset, text: z.string().min(1), sha256: sha,
  page_start: positive, page_end: positive,
  source_spans: z.array(z.object({ original_page: positive, derivative_page: positive,
    word_start: offset, word_end_exclusive: positive })).min(1),
}).passthrough();
export const releaseHash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const words = (s: string) => s.trim().split(/\s+/u).length;
// Python extraction offsets count Unicode code points, not UTF-16 code units.
const codepoints = (s: string) => Array.from(s);

export interface ReleaseChunk {
  text: string; hash: string; firstPage: number; lastPage: number;
  basis: typeof PDF_PAGE_BASIS | typeof TABLE_ROW_BASIS; table?: string;
  evidence: z.infer<ReturnType<typeof z.json>>; spans: Array<{ original_page: number; derivative_page: number; word_start: number; word_end_exclusive: number }>;
}
/** A table chunk names its sheet and a row for every record; a PDF chunk has neither. */
function isTableChunk(r: z.infer<typeof recordSchema>): boolean {
  const table = (r.page_reference_basis ?? PDF_PAGE_BASIS) === TABLE_ROW_BASIS;
  const rows = r.units.filter(u => u.row !== undefined).length;
  if (table !== (r.source_table !== undefined) || rows !== (table ? r.units.length : 0)) throw new Error('RECORD_CHUNK_BASIS');
  return table;
}

/** One record per physical row, rows strictly ascending and bounding the chunk's stated range. */
function tableRowChunk(r: z.infer<typeof recordSchema>, chars: string[], raw: unknown): ReleaseChunk {
  const rows = r.units.map(u => u.row!);
  if (rows.some((row, i) => i > 0 && row <= rows[i - 1]) || rows[0] !== r.page_start || rows.at(-1) !== r.page_end) {
    throw new Error('RECORD_CHUNK_ROWS');
  }
  return {text: r.text, hash: r.text_sha256, firstPage: r.page_start, lastPage: r.page_end, basis: TABLE_ROW_BASIS,
    table: r.source_table, evidence: z.json().parse(raw),
    spans: r.units.map(u => ({original_page: u.row!, derivative_page: u.row!, word_start: 0,
      word_end_exclusive: words(chars.slice(u.start_char, u.end_char).join(''))}))};
}

export interface ReleaseUnit {
  id: string; sourceId: string; identity: string; title: string; start: number; end: number;
  chunks: ReleaseChunk[]; document: z.infer<typeof document>;
}

function wordReferenceBasis(format: string, basis: ReleaseChunk['basis']): string {
  if (format === 'legacy_json') return 'original_prepared_extraction';
  return basis === TABLE_ROW_BASIS ? 'prepared_record_text_per_row' : 'prepared_chunk_text_not_pdf_word_offsets';
}

/** Reads only files explicitly bound by the operator-pinned release manifest. */
export function loadDocumentChunkRelease(file: string, expected: string) {
  sha.parse(expected);
  const raw = readFileSync(file); if (releaseHash(raw) !== expected) throw new Error('RELEASE_HASH_MISMATCH');
  const manifest = releaseSchema.parse(JSON.parse(raw.toString('utf8')));
  const root = path.dirname(realpathSync(file));
  const verified = new Set<string>();
  function resolve(ref: z.infer<typeof artifact>): string {
    const bound = manifest.artifacts[ref.path];
    if (!bound || bound.sha256 !== ref.sha256) throw new Error('UNBOUND_RELEASE_ARTIFACT');
    if (path.isAbsolute(bound.path)) throw new Error('ABSOLUTE_RELEASE_PATH');
    const resolved = realpathSync(path.resolve(root, bound.path));
    if (!resolved.startsWith(root + path.sep)) throw new Error('RELEASE_PATH_ESCAPE');
    return resolved;
  }
  function read(ref: z.infer<typeof artifact>): Buffer {
    const bytes = readFileSync(resolve(ref));
    if (releaseHash(bytes) !== ref.sha256) throw new Error(`RELEASE_ARTIFACT_HASH_MISMATCH: ${ref.path}`);
    verified.add(ref.path); return bytes;
  }
  // Evidence files can be large. Verify them without retaining the entire corpus in RAM.
  for (const [key, ref] of Object.entries(manifest.artifacts)) {
    const fd = openSync(resolve({path: key, sha256: ref.sha256}), 'r'); const h = createHash('sha256');
    try {
      const buffer = Buffer.alloc(1024 * 1024); let n: number;
      while ((n = readSync(fd, buffer)) > 0) h.update(buffer.subarray(0, n));
    } finally { closeSync(fd); }
    if (h.digest('hex') !== ref.sha256) throw new Error(`RELEASE_ARTIFACT_HASH_MISMATCH: ${key}`);
    verified.add(key);
  }
  const inventory = JSON.parse(read(manifest.inventory).toString('utf8'));
  const registered = parseRegisterCsv(read(manifest.register).toString('utf8')).map(r => r.source_id).sort();
  if (JSON.stringify(registered) !== JSON.stringify([...manifest.registered_source_ids].sort())) throw new Error('RELEASE_REGISTER_MISMATCH');
  const selected = [...inventory.existing_batches.flatMap((b: { documents: unknown[] }) => b.documents),
    ...inventory.new_batches.flatMap((b: { sources: unknown[] }) => b.sources)] as Array<{
      source_id: string; chunks: {path: string; sha256: string}; source: {path: string; sha256: string; pages: number}; chunk_count: number;
    }>;
  if (selected.length !== manifest.documents.length) throw new Error('RELEASE_SELECTION_COUNT');
  const ids = new Set<string>(); const identities = new Set<string>(); const units: ReleaseUnit[] = [];
  let count = 0;
  for (const [position, d] of manifest.documents.entries()) {
    const identity = /^STAT-QLFS-2026Q2-\d{2}$/.test(d.source_id) ? 'STAT-QLFS-2026Q2'
      : /^(KB-\d{3}|SRC-\d{3})(?:-|$)/.exec(d.source_id)?.[1] ?? d.source_id;
    if (d.identity !== identity) throw new Error('RELEASE_IDENTITY_MISMATCH');
    const selectedDoc = selected[position];
    if (selectedDoc.source_id !== d.source_id || selectedDoc.chunks.path !== d.chunks.path
      || selectedDoc.chunks.sha256 !== d.chunks.sha256 || selectedDoc.source.path !== d.source.path
      || selectedDoc.source.sha256 !== d.source.sha256 || selectedDoc.source.pages !== d.source.pages
      || selectedDoc.chunk_count !== d.chunk_count || ids.has(d.source_id)) throw new Error('RELEASE_SELECTION_MISMATCH');
    ids.add(d.source_id); identities.add(d.identity); resolveDocumentType(d.document_class); read(d.source);
    const bytes = read(d.chunks).toString('utf8');
    const rawChunks: unknown[] = d.format === 'legacy_json' ? JSON.parse(bytes).chunks : bytes.trimEnd().split('\n').map(line => JSON.parse(line));
    if (rawChunks.length !== d.chunk_count) throw new Error('RELEASE_CHUNK_COUNT');
    const chunkIds = new Set<string>();
    const chunks: ReleaseChunk[] = rawChunks.map((rawChunk, index) => {
      let c: ReleaseChunk;
      if (d.format === 'legacy_json') {
        const r = legacySchema.parse(rawChunk);
        if (r.index !== index || r.source_spans.some(s => s.word_end_exclusive <= s.word_start)
          || r.source_spans[0].original_page !== r.page_start || r.source_spans.at(-1)!.original_page !== r.page_end) throw new Error('LEGACY_CHUNK_SPANS');
        c = {text: r.text, hash: r.sha256, firstPage: r.page_start, lastPage: r.page_end, basis: PDF_PAGE_BASIS,
          spans: r.source_spans, evidence: z.json().parse(rawChunk)};
      } else {
        const r = recordSchema.parse(rawChunk); const chars = codepoints(r.text);
        const table = isTableChunk(r);
        if (r.source_id !== d.source_id || r.source_sha256 !== d.source.sha256 || (!table && r.page_start !== r.page_end)
          || r.word_count !== words(r.text) || r.word_count > 400 || r.char_count !== chars.length || chars.length > 4000
          || chunkIds.has(r.chunk_id)) throw new Error('RECORD_CHUNK_INTEGRITY');
        chunkIds.add(r.chunk_id); let last = 0;
        for (const u of r.units) {
          if (u.start_char < last || u.end_char <= u.start_char || u.end_char > chars.length
            || releaseHash(chars.slice(u.start_char, u.end_char).join('')) !== u.text_sha256) throw new Error('RECORD_UNIT_INTEGRITY');
          last = u.end_char;
        }
        c = table ? tableRowChunk(r, chars, rawChunk) : {text: r.text, hash: r.text_sha256, firstPage: r.page_start,
          lastPage: r.page_end, basis: PDF_PAGE_BASIS, evidence: z.json().parse(rawChunk),
          spans: [{original_page: r.page_start, derivative_page: r.page_start, word_start: 0, word_end_exclusive: words(r.text)}]};
      }
      if (releaseHash(c.text) !== c.hash || c.firstPage > c.lastPage || c.lastPage > d.source.pages) throw new Error('CHUNK_HASH_OR_PAGE');
      return c;
    });
    // A document is cited one way throughout, and a table document from one sheet.
    if (new Set(chunks.map(c => `${c.basis}\u0000${c.table ?? ''}`)).size !== 1) throw new Error('RELEASE_MIXED_REFERENCE_BASIS');
    // Preserve every chunk, including repeated printed records. Never split a chunk to meet a unit ceiling.
    for (let start = 0; start < chunks.length; start += 500) {
      const part = Math.floor(start / 500) + 1;
      units.push({id: `${d.source_id}-part-${part}`, sourceId: d.source_id, identity: d.identity,
        title: chunks.length <= 500 ? d.title : `${d.title} — chunk part ${part} of ${Math.ceil(chunks.length / 500)}`,
        start, end: Math.min(start + 500, chunks.length), chunks: chunks.slice(start, start + 500), document: d});
    }
    count += chunks.length;
  }
  if (count !== manifest.chunk_count || identities.size !== manifest.source_count
    || manifest.registered_source_ids.some(id => !identities.has(id))) throw new Error('RELEASE_COVERAGE');
  if (new Set(units.map(u => u.title)).size !== units.length) throw new Error('RELEASE_TITLE_COLLISION');
  for (const u of units) {
    if (u.chunks.length > 1 && new Set(u.chunks.map(c => c.hash)).size === 1) throw new Error('IDENTICAL_CHUNK_UNIT');
  }
  function prepare(unit: ReleaseUnit): PreparedDocument {
    if (!units.includes(unit)) throw new Error('UNIT_NOT_IN_RELEASE');
    const d = unit.document;
    if (!d.source_url || !/^https?:\/\//.test(d.source_url)) throw new Error(`PUBLICATION_SOURCE_URL_REQUIRED: ${d.source_id}`);
    const chunks = unit.chunks.map(c => c.text), text = chunks.join('\n\n'), contentHash = releaseHash(text);
    // The staging row uses the institution code. Preserve the full issuer in citations.
    const publisher = d.document_class === 'commission_report' &&
      d.publisher === 'Judicial Commission of Inquiry into State Capture' ? 'judicial_commission' : d.publisher;
    const row = {source_id: unit.id, source_title: unit.title, publisher, document_class: d.document_class,
      local_path: manifest.artifacts[d.chunks.path].path, ingestion_source_path: manifest.artifacts[d.chunks.path].path,
      ingestion_source_root: 'repaired', ingestion_source_sha256: d.chunks.sha256,
      storage_mode: 'canonical_chunks', ingestion_disposition: 'new_ingest', review_approval: 'pending',
      retrieval_eligibility: 'blocked', pages: String(d.source.pages), observed_chunks_pmg: String(chunks.length)};
    const prepared: PreparedDocument = {row, parserVersion: 'prepared_chunks_v1', chunkerVersion: 'document_record_chunks_v1',
      extraction: {text, pageCount: d.source.pages, usedPath: path.join(root, row.local_path), sourceSha256: d.chunks.sha256},
      chunks, chunkHashes: unit.chunks.map(c => c.hash), sourceContentHash: contentHash,
      publication: {source_url: d.source_url, source_author: d.publisher, published_at: d.publication_date ? `${d.publication_date}T00:00:00.000Z` : null},
      provenance: unit.chunks.map(c => chunkProvenanceSchema.parse({
        version: 1, chunker_version: 'document_record_chunks_v1', source_id: unit.id, source_url: d.source_url,
        source_author: d.publisher, publication_date: d.publication_date, publication_date_state: d.publication_date ? 'known' : 'unknown',
        manifest_sha256: expected, original_sha256: d.source.sha256, original_file: path.basename(d.source.path), original_pages: d.source.pages,
        derivative_sha256: d.chunks.sha256, derivative_file: row.ingestion_source_path,
        derivative_pages: Math.max(d.source.pages, ...c.spans.map(s => s.derivative_page)), source_content_hash: contentHash,
        chunk_sha256: c.hash, page_reference_basis: c.basis, ...(c.table === undefined ? {} : {source_table: c.table}),
        page_start: c.firstPage, page_end: c.lastPage,
        derivative_page_start: c.spans[0].derivative_page, derivative_page_end: c.spans.at(-1)!.derivative_page,
        word_start: 0, word_end_exclusive: c.spans.reduce((n,s) => n+s.word_end_exclusive-s.word_start,0), source_spans: c.spans,
        omissions: d.omissions, corrections_sha256: d.chunks.sha256,
        corrections: {source_identity: d.identity, source_document_id: d.source_id, original_chunk: c.evidence, source_metadata: d.metadata,
          word_reference_basis: wordReferenceBasis(d.format, c.basis)},
      }))};
    return sealReviewedRows(prepared);
  }
  return {manifest, units, prepare, verifiedArtifacts: () => verified.size};
}
