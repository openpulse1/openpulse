// Frozen document_chunk_release_v1 packages for tests: one PDF-page document, or one
// spreadsheet document whose records carry their physical sheet rows.
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { releaseHash } from '../scripts/lib/document-chunk-release';
import { EXPECTED_HEADER } from '../scripts/ingest-canonical-documents';

export function cleanupReleaseFixtures() {
  for (const d of dirs.splice(0)) { rmSync(d, {recursive: true, force: true}); }
}
/** Temporary package roots; callers remove them with cleanupReleaseFixtures(). */
export const dirs: string[] = [];
export function fixture(count = 1, mutate?: (r: Record<string, unknown>) => void, legacy = false) {
  const root = mkdtempSync(path.join(tmpdir(), 'chunk-release-')); dirs.push(root);
  const artifacts: Record<string, {path: string; sha256: string}> = {};
  function file(name: string, data: string) {
    writeFileSync(path.join(root, name), data); const ref = {path: `/original/${name}`, sha256: releaseHash(data)};
    artifacts[ref.path] = {path: name, sha256: ref.sha256}; return ref;
  }
  const source = {...file('source.pdf', 'frozen source fixture'), pages: 1};
  const entries = Array.from({length: count}, (_, i) => {
    const text = `Printed 😀 record ${i}: R 100`; const length = Array.from(text).length;
    const r: Record<string, unknown> = {schema_version: 'document_record_chunks_v1', chunk_id: `KB-001:${i}`, source_id: 'KB-001',
      source_sha256: source.sha256, text, text_sha256: releaseHash(text), page_start: 1, page_end: 1,
      word_count: text.split(/\s+/).length, char_count: length, review_approval: 'pending', retrieval_eligibility: 'blocked',
      units: [{start_char: 0, end_char: length, text_sha256: releaseHash(text)}]};
    mutate?.(r); return r;
  });
  const chunks = legacy ? file('chunks.json', JSON.stringify({chunks: entries.map((r,index) => ({
    index, text: r.text, sha256: r.text_sha256, page_start: 1, page_end: 1,
    source_spans: [{original_page: 1, derivative_page: 1, word_start: 3, word_end_exclusive: 3+Number(r.word_count)}],
  }))})) : file('chunks.jsonl', entries.map(r => JSON.stringify(r)).join('\n')+'\n');
  const inventory = file('inventory.json', JSON.stringify({existing_batches: [], new_batches: [{sources: [{source_id: 'KB-001', source, chunks, chunk_count: count}]}]}));
  const register = file('register.csv', EXPECTED_HEADER.join(',')+'\n'+EXPECTED_HEADER.map(k => k === 'source_id' ? 'KB-001' : '').join(',')+'\n');
  const manifest = {schema_version: 'document_chunk_release_v1', inventory, register, artifacts,
    registered_source_ids: ['KB-001'], source_count: 1, chunk_count: count,
    documents: [{source_id: 'KB-001', identity: 'KB-001', title: 'Report', publisher: 'IEC', source_url: 'https://example.test/report.pdf',
      publication_date: null, document_class: 'election_result', source, chunks, chunk_count: count,
      format: legacy ? 'legacy_json' : 'document_record_chunks_v1', metadata: {}, omissions: []}]};
  const save = () => {const text = JSON.stringify(manifest); writeFileSync(path.join(root, 'release.json'), text); return releaseHash(text);};
  return {root, manifest, file: path.join(root, 'release.json'), sha: save(), save};
}
/** Three councillor-style records on physical rows 2-4 of one sheet, in one chunk. */
export function tableFixture(mutate?: (r: Record<string, unknown>) => void) {
  return fixture(1, r => {
    const header = 'Prepared document extract: elected councillors\n';
    const lines = ['Record: "Full List:2" Ward 1', 'Record: "Full List:3" PR(1)', 'Record: "Full List:4" PR(2)'];
    let text = header; const units = [];
    for (const [i, line] of lines.entries()) {
      if (i) text += '\n\n';
      const start = Array.from(text).length; text += line;
      units.push({start_char: start, end_char: Array.from(text).length, text_sha256: releaseHash(line), row: i + 2});
    }
    Object.assign(r, {text, text_sha256: releaseHash(text), word_count: text.trim().split(/\s+/u).length,
      char_count: Array.from(text).length, page_start: 2, page_end: 4, units,
      page_reference_basis: 'source_table_row_1_based', source_table: 'Full List'});
    mutate?.(r);
  });
}
export function withRows(f: ReturnType<typeof fixture>, rows: number) {
  f.manifest.documents[0].source.pages = rows;
  const inventory = JSON.parse(readFileSync(path.join(f.root, 'inventory.json'), 'utf8'));
  inventory.new_batches[0].sources[0].source.pages = rows;
  const text = JSON.stringify(inventory); writeFileSync(path.join(f.root, 'inventory.json'), text);
  f.manifest.artifacts['/original/inventory.json'].sha256 = f.manifest.inventory.sha256 = releaseHash(text);
  f.sha = f.save(); return f;
}
