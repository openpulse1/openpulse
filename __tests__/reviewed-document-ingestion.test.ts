import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { contentHash, preparedChunkMetadata, type PreparedDocument } from '../scripts/ingest-canonical-documents';
import { loadReviewedBatch } from '../scripts/lib/reviewed-document-batch';
import { runReviewedIngestion } from '../scripts/ingest-reviewed-documents';
import { hydrateCitations } from '../lib/knowledge/hydrate-citations';
import { citationSection, chunkProvenanceSchema } from '../lib/knowledge/provenance';
import type { SupabaseClient } from '@supabase/supabase-js';

const temporary: string[] = [];
afterEach(() => { temporary.splice(0).forEach(p => rmSync(p, { recursive: true, force: true })); });

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'reviewed-doc-test-'));
  temporary.push(root);
  const text = 'A reviewed election proclamation with an exact source page reference.';
  const hash = contentHash(text);
  const write = (name: string, value: unknown) => {
    const bytes = typeof value === 'string' ? value : JSON.stringify(value);
    const file = path.join(root, name); writeFileSync(file, bytes);
    return { path: file, sha256: contentHash(bytes) };
  };
  const original = write('original.pdf', 'original physical PDF fixture');
  const derivative = write('derived.pdf', 'reviewed derivative fixture');
  const register = write('register.csv', 'source register fixture');
  const corrections = write('corrections.json', {});
  const count = text.split(/\s+/).length;
  const chunks = { source_id: 'SRC-TEST', page_reference_basis: 'original_pdf_physical_page_1_based', chunks: [{
    index: 0, text, sha256: hash, page_start: 3, page_end: 3, derivative_page_start: 1, derivative_page_end: 1,
    word_start: 0, word_end_exclusive: count,
    source_spans: [{ derivative_page: 1, original_page: 3, word_start: 0, word_end_exclusive: count }],
  }] };
  const chunkFile = write('chunks.json', chunks);
  const doc = { source_id: 'SRC-TEST', title: 'Election proclamation', publisher: 'Electoral Commission', source_url: 'https://example.org/original.pdf',
    publication_date: null, publication_date_state: 'unknown', document_class: 'gazette_notice',
    original_source: { ...original, pages: 8 }, derivation: { selected_original_pages: [3] },
    derivative: { ...derivative, path: 'derived.pdf', root: 'repaired', pages: 1, source_content_hash: hash },
    chunk_set: { file: 'chunks.json', file_sha256: chunkFile.sha256, count: 1, set_sha256: contentHash(hash),
      page_reference_basis: chunks.page_reference_basis, prior_omitted_passages: [], additional_omissions: [] },
  };
  const manifest = { register: register.path, register_sha256: register.sha256, kb_repaired_root: root,
    parser_version: 'pdf_parse_v1', chunker_version: 'chunk_text_v1', document_count: 1, total_proposed_chunks: 1,
    documents: [doc], corrections_file: { path: 'corrections.json', sha256: corrections.sha256 } };
  const receipt = write('manifest.json', manifest);
  const prepared: PreparedDocument = { row: { source_id: doc.source_id, source_title: doc.title,
    publisher: 'IEC', document_class: doc.document_class, source_url: doc.source_url,
    local_path: 'original.pdf', storage_mode: 'canonical_chunks', ingestion_disposition: 'new_ingest', pages: '1', observed_chunks_pmg: '',
    ingestion_source_root: 'repaired', ingestion_source_path: 'derived.pdf', ingestion_source_sha256: derivative.sha256 },
    extraction: { text, pageCount: 1, usedPath: derivative.path, sourceSha256: derivative.sha256 },
    chunks: [text], chunkHashes: [hash], sourceContentHash: hash };
  return { root, prepared, doc, manifest, chunks, receipt, write,
    bind: () => loadReviewedBatch(receipt.path, receipt.sha256).bind(prepared) };
}

describe('reviewed document binding', () => {
  it('preserves original pages, derivative identity, issuer and unknown publication dates', () => {
    const f = fixture(); const bound = f.bind();
    expect(bound.publication?.published_at).toBeNull();
    expect(bound.provenance?.[0]).toMatchObject({ page_start: 3, derivative_page_start: 1, manifest_sha256: f.receipt.sha256 });
    expect(preparedChunkMetadata(bound, 0)).toMatchObject({ page_start: 3, source_author: 'Electoral Commission' });
  });
  it('rejects a self-consistent changed manifest against the reviewed receipt', () => {
    const f = fixture(); f.doc.publisher = 'Changed issuer'; f.write('manifest.json', f.manifest);
    expect(f.bind).toThrow('HASH_MISMATCH');
  });
  it.each(['original.pdf', 'chunks.json', 'register.csv', 'corrections.json'])('rejects changed %s bytes', name => {
    const f = fixture(); f.write(name, 'changed bytes'); expect(f.bind).toThrow('HASH_MISMATCH');
  });
  it('rejects prepared text that differs from reviewed text', () => {
    const f = fixture(); f.prepared.chunks[0] = 'Forged replacement'; expect(f.bind).toThrow('REVIEWED_CHUNK_MISMATCH');
  });
  it('rejects duplicate source IDs', () => {
    const f = fixture(); f.manifest.documents.push(f.doc); const receipt = f.write('manifest.json', f.manifest);
    expect(() => loadReviewedBatch(receipt.path, receipt.sha256)).toThrow('COUNT_MISMATCH');
  });
  it('rejects a page map inconsistent with selected original pages even when re-pinned', () => {
    const f = fixture(); f.chunks.chunks[0].source_spans[0].original_page = 4;
    f.doc.chunk_set.file_sha256 = f.write('chunks.json', f.chunks).sha256;
    const receipt = f.write('manifest.json', f.manifest);
    expect(() => loadReviewedBatch(receipt.path, receipt.sha256).bind(f.prepared)).toThrow('REVIEWED_CHUNK_MISMATCH');
  });
  it('rejects null, inverted and out-of-document provenance', () => {
    const p = fixture().bind().provenance![0];
    for (const change of [{ page_start: null }, { page_end: 2 }, { original_pages: 2 }, { word_end_exclusive: 0 }]) {
      expect(chunkProvenanceSchema.safeParse({ ...p, ...change }).success).toBe(false);
    }
  });
  it('fails CLI receipt validation before loading execution dependencies', async () => {
    const f = fixture(); const deps = vi.fn();
    expect(await runReviewedIngestion([`--manifest=${f.receipt.path}`, `--manifest-sha256=${'0'.repeat(64)}`, '--phase=new', '--execute', '--source-id=SRC-TEST'], deps)).toBe(1);
    expect(deps).not.toHaveBeenCalled();
  });
});

describe('citation hydration', () => {
  function retrieval() {
    const f = fixture(); const prepared = f.bind();
    const result = { id: 'chunk-id', content: prepared.chunks[0], source: prepared.row.source_title, source_type: 'policy_document', chunk_index: 0 };
    const row = { ...result, source_title: result.source, document_type: result.source_type, ...preparedChunkMetadata(prepared, 0) };
    const query = { select: vi.fn().mockReturnThis(), in: vi.fn().mockResolvedValue({ data: [row], error: null }) };
    const client = { from: vi.fn(() => query) } as unknown as SupabaseClient;
    return { f, result, row, query, client };
  }
  it('hydrates an RPC result by ID and supplies physical PDF pages to the existing evidence renderer', async () => {
    const r = retrieval(); const [result] = await hydrateCitations(r.client, [r.result]);
    expect(r.query.in).toHaveBeenCalledWith('id', ['chunk-id']);
    expect(result.section).toContain('Original PDF pages 3');
    expect(result.section).toContain('https://example.org/original.pdf');
    expect(result.section).not.toContain('Published:');
  });
  it('uses metadata already selected by the keyword path without another query', async () => {
    const r = retrieval(); const [result] = await hydrateCitations(r.client, [{ ...r.result, ...preparedChunkMetadata(r.f.bind(), 0) }]);
    expect(r.client.from).not.toHaveBeenCalled(); expect(result.page_start).toBe(3);
  });
  it('drops a concurrently replaced row rather than assigning its pages to old text', async () => {
    const r = retrieval(); r.row.content = 'Changed source text'; expect(await hydrateCitations(r.client, [r.result])).toEqual([]);
  });
  it('rejects a content hash or page pointer mismatch', async () => {
    const r = retrieval(); Object.assign(r.row, { page_start: 4 });
    await expect(hydrateCitations(r.client, [r.result])).rejects.toThrow('CONTENT_MISMATCH');
  });
  it('reports metadata query errors explicitly', async () => {
    const r = retrieval(); r.query.in.mockResolvedValue({ data: null, error: { message: 'schema missing' } });
    await expect(hydrateCitations(r.client, [r.result])).rejects.toThrow('CITATION_READ_FAILED');
  });
  it('does not present derivative pages as source references', () => {
    const p = fixture().bind().provenance![0];
    expect(citationSection({ source_provenance: p })).toBe('Original PDF pages 3 (physical pages; stored chunk range)');
  });
});
