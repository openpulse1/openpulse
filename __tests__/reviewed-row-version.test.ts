import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { contentHash, preflightExecution, publishDocument, verifyPromotion, fingerprintDocument, type PreparedDocument, type CorpusFingerprint } from '../scripts/ingest-canonical-documents';
import { sealReviewedRows } from '../scripts/lib/reviewed-row-chunks';

function fixture(parserVersion: 'pdf_parse_v1' | 'pymupdf_text_v1', chunkerVersion: 'source_record_rows_v1' | 'source_line_rows_v1') {
  const text = 'Province KZN total 1657 preliminary only'; const sha = contentHash(text); const words = text.split(' ').length;
  const p: PreparedDocument = {
    row: {source_id: 'TEST', source_title: 'Report', document_class: 'annual_report', publisher: 'IEC', local_path: 'report.pdf', storage_mode: 'canonical_chunks', ingestion_disposition: 'new_ingest', pages: '1', observed_chunks_pmg: '', ingestion_source_root: 'repaired', ingestion_source_path: 'report.pdf'},
    parserVersion, chunkerVersion, extraction: {text, pageCount: 1, usedPath: 'report.pdf', sourceSha256: sha},
    chunks: [text], chunkHashes: [sha], sourceContentHash: sha,
    publication: {source_url: 'https://example.test/report.pdf', source_author: 'IEC', published_at: null},
    provenance: [{version: 1, chunker_version: chunkerVersion, source_id: 'TEST', source_url: 'https://example.test/report.pdf', source_author: 'IEC', publication_date: null, publication_date_state: 'unknown', manifest_sha256: sha, original_sha256: sha, original_file: 'report.pdf', original_pages: 1, derivative_sha256: sha, derivative_file: 'report.pdf', derivative_pages: 1, source_content_hash: sha, chunk_sha256: sha, page_reference_basis: 'original_pdf_physical_page_1_based', page_start: 1, page_end: 1, derivative_page_start: 1, derivative_page_end: 1, word_start: 0, word_end_exclusive: words, source_spans: [{derivative_page: 1, original_page: 1, word_start: 0, word_end_exclusive: words}], omissions: [], corrections_sha256: sha, corrections: null}],
  };
  return sealReviewedRows(p);
}
const empty: CorpusFingerprint = {target: fingerprintDocument([]), targetRows: [], others: {rows: 0, documents: 0, digest: ''}};
describe.each([
  ['pdf_parse_v1', 'source_record_rows_v1'], ['pymupdf_text_v1', 'source_line_rows_v1'],
] as const)('reviewed versions %s/%s', (parser, chunker) => {
  it('refuses replay of that exact prepared version before writes', async () => {
    const p = fixture(parser, chunker);
    const client = {from: (table: string) => ({ select: () => table === 'knowledge_chunk_staging'
      ? {limit: async () => ({error: null})}
      : {eq: async () => ({error: null, data: [{id: 'prior', state: 'promoted', source_file_hash: p.extraction.sourceSha256, source_content_hash: p.sourceContentHash, parser_version: parser, chunker_version: chunker, expected_chunk_count: 1, provenance_manifest_sha256: p.provenance![0].manifest_sha256}]})} })} as unknown as SupabaseClient;
    await expect(preflightExecution(client, p)).rejects.toThrow('ALREADY_PROMOTED');
  });
  it('writes selected versions to the staging header', async () => {
    const insert = vi.fn(() => ({select: () => ({single: async () => ({data: null, error: {message: 'stop after header inspection'}})})}));
    const client = {from: () => ({insert})} as unknown as SupabaseClient;
    await expect(publishDocument(fixture(parser, chunker), {supabase: client, embedBatch: vi.fn()}, empty)).rejects.toThrow('stop after header inspection');
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({parser_version: parser, chunker_version: chunker}));
  });
  it('detects an old-version label after promotion', () => {
    const p = fixture(parser, chunker);
    const row = {content: p.chunks[0], chunk_index: 0, ingestion_version: `${parser}+${chunker}`};
    const after = {...empty, target: fingerprintDocument([row]), targetRows: [row]};
    const check = () => verifyPromotion(p, 'run', {promoted: true, replaced_chunks: 0}, empty, after, [[0.1]]);
    expect(check().some(s => s.includes('field ingestion_version'))).toBe(false);
    row.ingestion_version = 'pdf_parse_v1+chunk_text_v1';
    expect(check().some(s => s.includes('field ingestion_version'))).toBe(true);
  });
  it('rejects copied version labels without a successful validator seal', async () => {
    const from = vi.fn(); const p = {...fixture(parser, chunker)};
    await expect(preflightExecution({from} as unknown as SupabaseClient, p)).rejects.toThrow('UNVALIDATED_DOCUMENT_VERSIONS');
    expect(from).not.toHaveBeenCalled();
  });
});
