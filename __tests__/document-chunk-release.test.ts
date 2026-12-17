import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, symlinkSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadDocumentChunkRelease, releaseHash } from '../scripts/lib/document-chunk-release';
import { runDocumentChunkIngestion } from '../scripts/ingest-document-chunks';
import { EXPECTED_HEADER, publishDocument, fingerprintDocument, preflightExecution, preparedChunkMetadata } from '../scripts/ingest-canonical-documents';
import { sealReviewedRows } from '../scripts/lib/reviewed-row-chunks';
import { cleanupReleaseFixtures, dirs, fixture, tableFixture, withRows } from './chunk-release-fixture';
import { chunkProvenanceSchema, citationSection } from '../lib/knowledge/provenance';
import type { SupabaseClient } from '@supabase/supabase-js';

afterEach(() => {
  cleanupReleaseFixtures();
  vi.restoreAllMocks();
});
function enrichedFixture() {
  const f = fixture();
  const binding = f.manifest.artifacts[f.manifest.register.path];
  const values: Record<string,string> = { source_id: 'KB-001', source_authority: 'primary_official', factual_reliability: 'authoritative_record' };
  const register = EXPECTED_HEADER.join(',')+'\n'+EXPECTED_HEADER.map(k => values[k] ?? '').join(',')+'\n';
  writeFileSync(path.join(f.root,binding.path),register);
  binding.sha256 = f.manifest.register.sha256 = releaseHash(register); f.sha = f.save();
  const entities = JSON.stringify({schema_version: 'entity_identity_snapshot_v1', entities: [{
    id: '11111111-1111-4111-8111-111111111111', name: 'Example Person', type: 'person', metadata: {},
  }]});
  const snapshot = path.join(f.root,'entities.json'); writeFileSync(snapshot,entities);
  const enrichment = path.join(f.root,'enrichment');
  execFileSync('/usr/bin/python3',[path.join(process.cwd(),'scripts/prepare-knowledge-enrichment.py'),
    '--release',f.file,'--release-sha256',f.sha,'--entity-snapshot',snapshot,'--entity-snapshot-sha256',releaseHash(entities),'--output',enrichment]);
  return {...f,enrichment,enrichmentSha: releaseHash(readFileSync(path.join(enrichment,'manifest.json')))};
}
describe('document chunk release', () => {
  it('keeps the full commission citation while staging its institution code', () => {
    const f = fixture();
    const doc = f.manifest.documents[0];
    doc.document_class = 'commission_report';
    doc.publisher = 'Judicial Commission of Inquiry into State Capture';
    const load = () => {
      const release = loadDocumentChunkRelease(f.file, f.save());
      return release.prepare(release.units[0]);
    };
    const prepared = load();
    expect(prepared.row.publisher).toBe('judicial_commission');
    expect(prepared.publication?.source_author).toBe(doc.publisher);
    expect(prepared.provenance?.[0].source_author).toBe(doc.publisher);
    doc.publisher = 'Other commission';
    expect(load().row.publisher).toBe(doc.publisher);
  });

  it('requires enrichment for execution before loading credentials', async () => {
    const f=fixture(); const deps=vi.fn(); const error=vi.spyOn(console,'error').mockImplementation(() => {});
    expect(await runDocumentChunkIngestion([`--release=${f.file}`,`--sha256=${f.sha}`,'--execute','--unit=KB-001-part-1',
      '--receipt=/unused','--receipt-sha256='+releaseHash('unused')],deps)).toBe(1);
    expect(error).toHaveBeenCalledWith('[document-chunks]','BOUND_ENRICHMENT_REQUIRED');
    expect(deps).not.toHaveBeenCalled();
  });
  it('checks an assessed empty passage through the independent package verifier without credentials', async () => {
    const f=enrichedFixture(); const deps=vi.fn(); const log=vi.spyOn(console,'log').mockImplementation(() => {});
    expect(await runDocumentChunkIngestion([`--release=${f.file}`,`--sha256=${f.sha}`,'--dry-run',
      `--enrichment=${f.enrichment}`,`--enrichment-sha256=${f.enrichmentSha}`],deps)).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toMatchObject({enrichment_units: 1,credential_loads: 0,database_calls: 0});
    expect(deps).not.toHaveBeenCalled();
  });
  it('refuses changed proposal bytes before credentials load', async () => {
    const f=enrichedFixture(); const deps=vi.fn(); vi.spyOn(console,'error').mockImplementation(() => {});
    const file=path.join(f.enrichment,'proposals.jsonl'); const row=JSON.parse(readFileSync(file,'utf8')); row.chunk_index=1;
    writeFileSync(file,JSON.stringify(row)+'\n');
    expect(await runDocumentChunkIngestion([`--release=${f.file}`,`--sha256=${f.sha}`,'--dry-run',
      `--enrichment=${f.enrichment}`,`--enrichment-sha256=${f.enrichmentSha}`],deps)).toBe(1);
    expect(deps).not.toHaveBeenCalled();
  });
  it('refreshes identical text with stale provenance but refuses an exact publication replay', async () => {
    const f = fixture(); const r = loadDocumentChunkRelease(f.file, f.sha);
    const p = r.prepare(r.units[0]);
    p.row.review_approval = 'approved'; p.row.retrieval_eligibility = 'eligible'; sealReviewedRows(p);
    const stored = { id: 'row-1', source_title: p.row.source_title, content: p.chunks[0], chunk_index: 0 };
    const client = { from: () => ({ select: () => ({ limit: async () => ({error: null}), eq: async () => ({data: [], error: null}) }) }) } as unknown as SupabaseClient;
    const snapshot = {target: fingerprintDocument([stored]), targetRows: [stored], others: {rows: 0, documents: 0, digest: releaseHash('')}};
    await expect(preflightExecution(client, p, async () => snapshot)).resolves.toBe(snapshot);
    const current = {...stored, ...preparedChunkMetadata(p, 0)};
    await expect(preflightExecution(client, p, async () => ({...snapshot, targetRows: [current]}))).rejects.toThrow('ALREADY_PUBLISHED');
  });
  it('accepts legacy chunk JSON without rewriting text or original evidence spans', () => {
    const f = fixture(1, undefined, true); const r = loadDocumentChunkRelease(f.file, f.sha);
    const p = r.prepare(r.units[0]);
    expect(p.chunks).toEqual(['Printed 😀 record 0: R 100']);
    expect(p.provenance?.[0].source_spans[0].word_start).toBe(3);
    expect(p.provenance?.[0].corrections).toMatchObject({word_reference_basis: 'original_prepared_extraction'});
  });
  it('reports missing publication URLs without inventing citations or loading credentials', async () => {
    const f = fixture(); f.manifest.documents[0].source_url = '';
    const log = vi.spyOn(console,'log').mockImplementation(() => {}); const deps = vi.fn();
    expect(await runDocumentChunkIngestion([`--release=${f.file}`,`--sha256=${f.save()}`,'--dry-run'],deps)).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0][0])).publication_metadata_holds).toHaveLength(1);
    expect(deps).not.toHaveBeenCalled();
  });
  it('rejects changed source bytes even if chunk text is untouched', () => {
    const f = fixture(); writeFileSync(path.join(f.root,'source.pdf'),'changed source');
    expect(() => loadDocumentChunkRelease(f.file,f.sha)).toThrow('RELEASE_ARTIFACT_HASH_MISMATCH');
  });
  it('preserves Unicode text, unit evidence and all chunks across the 500-chunk boundary', () => {
    const f = fixture(501); const r = loadDocumentChunkRelease(f.file, f.sha);
    expect(r.units.map(u => u.chunks.length)).toEqual([500, 1]);
    const p = r.prepare(r.units[1]); expect(p.chunks).toEqual(['Printed 😀 record 500: R 100']);
    expect(p.provenance?.[0].corrections).toMatchObject({source_identity: 'KB-001', word_reference_basis: 'prepared_chunk_text_not_pdf_word_offsets'});
    expect(p.row.review_approval).toBe('pending');
  });
  it.each([
    ['page substitution', (r: Record<string, unknown>) => {r.page_end = 2;}],
    ['wrong text hash', (r: Record<string, unknown>) => {r.text = 'altered';}],
    ['bad unit offset', (r: Record<string, unknown>) => {r.units = [{start_char: 0, end_char: 999, text_sha256: r.text_sha256}];}],
    ['forged approval', (r: Record<string, unknown>) => {r.review_approval = 'approved';}],
  ])('rejects %s even when the containing artifact hashes are refreshed', (_, mutate) => {
    const f = fixture(1, mutate); expect(() => loadDocumentChunkRelease(f.file, f.sha)).toThrow();
  });
  it('cites a spreadsheet chunk by sheet and physical rows, one span per record', () => {
    const f = withRows(tableFixture(), 9502); const r = loadDocumentChunkRelease(f.file, f.sha);
    const p = r.prepare(r.units[0]).provenance![0];
    expect(chunkProvenanceSchema.parse(p)).toMatchObject({page_reference_basis: 'source_table_row_1_based',
      source_table: 'Full List', page_start: 2, page_end: 4, original_pages: 9502});
    expect(p.source_spans.map(s => s.original_page)).toEqual([2, 3, 4]);
    expect(p.corrections).toMatchObject({word_reference_basis: 'prepared_record_text_per_row'});
    expect(citationSection({source_provenance: p})).toContain('Spreadsheet sheet "Full List", rows 2-4');
    expect(citationSection({source_provenance: p})).not.toContain('PDF');
  });
  it.each([
    ['a row range on a PDF chunk', (r: Record<string, unknown>) => {delete r.page_reference_basis; delete r.source_table;}],
    ['a table chunk without its sheet', (r: Record<string, unknown>) => {delete r.source_table;}],
    ['a sheet named on a PDF chunk', (r: Record<string, unknown>) => {r.page_reference_basis = 'original_pdf_physical_page_1_based';}],
    ['a record without its row', (r: Record<string, unknown>) => {delete (r.units as Record<string, unknown>[])[1].row;}],
    ['rows out of order', (r: Record<string, unknown>) => {(r.units as Record<string, unknown>[])[1].row = 2;}],
    ['a stated range the rows do not fill', (r: Record<string, unknown>) => {r.page_end = 5;}],
    ['an unknown reference basis', (r: Record<string, unknown>) => {r.page_reference_basis = 'printed_folio';}],
  ])('refuses %s', (_, mutate) => {
    const f = withRows(tableFixture(mutate), 9502); expect(() => loadDocumentChunkRelease(f.file, f.sha)).toThrow();
  });
  it('refuses rows beyond the sheet', () => {
    const f = withRows(tableFixture(), 3); expect(() => loadDocumentChunkRelease(f.file, f.sha)).toThrow('CHUNK_HASH_OR_PAGE');
  });
  it('keeps the PDF provenance contract unchanged for page chunks', () => {
    const f = fixture(); const r = loadDocumentChunkRelease(f.file, f.sha); const p = r.prepare(r.units[0]).provenance![0];
    expect(p.page_reference_basis).toBe('original_pdf_physical_page_1_based');
    expect('source_table' in p).toBe(false);
    expect(() => chunkProvenanceSchema.parse({...p, source_table: 'Sheet1'})).toThrow();
    expect(() => chunkProvenanceSchema.parse({...p, page_reference_basis: 'source_table_row_1_based'})).toThrow();
  });
  it('rejects a rehashed release that silently changes selected source identity', () => {
    const f = fixture(); f.manifest.documents[0].identity = 'KB-002';
    expect(() => loadDocumentChunkRelease(f.file, f.save())).toThrow('RELEASE_IDENTITY_MISMATCH');
  });
  it('rejects traversal and symlink escape from the portable package', () => {
    const f = fixture(); const outside = mkdtempSync(path.join(tmpdir(), 'release-outside-')); dirs.push(outside);
    writeFileSync(path.join(outside, 'source.pdf'), 'frozen source fixture'); symlinkSync(path.join(outside, 'source.pdf'), path.join(f.root, 'escape'));
    f.manifest.artifacts['/original/source.pdf'].path = 'escape';
    expect(() => loadDocumentChunkRelease(f.file, f.save())).toThrow('RELEASE_PATH_ESCAPE');
  });
  it('never loads credentials during dry-run or missing-receipt execution', async () => {
    const f = fixture(); const deps = vi.fn(); vi.spyOn(console,'log').mockImplementation(() => {}); vi.spyOn(console,'error').mockImplementation(() => {});
    expect(await runDocumentChunkIngestion([`--release=${f.file}`,`--sha256=${f.sha}`,'--dry-run'],deps)).toBe(0);
    expect(await runDocumentChunkIngestion([`--release=${f.file}`,`--sha256=${f.sha}`,'--execute','--unit=KB-001-part-1'],deps)).toBe(1);
    expect(deps).not.toHaveBeenCalled();
  });
  it('refuses unsupported and duplicate modes before attempting file reads', async () => {
    const deps = vi.fn(); vi.spyOn(console,'error').mockImplementation(() => {});
    expect(await runDocumentChunkIngestion(['--release=/missing','--sha256=x','--dry-run','--dry-run'],deps)).toBe(1);
    expect(deps).not.toHaveBeenCalled();
  });
  it('cannot directly publish a locally validated but unapproved preparation', async () => {
    const f = fixture(); const r = loadDocumentChunkRelease(f.file,f.sha); const from = vi.fn();
    await expect(publishDocument(r.prepare(r.units[0]), {supabase: {from} as unknown as SupabaseClient, embedBatch: vi.fn()},
      {target: fingerprintDocument([]), targetRows: [], others: {rows: 0,documents: 0,digest: ''}})).rejects.toThrow('RELEASE_PUBLICATION_APPROVAL_REQUIRED');
    expect(from).not.toHaveBeenCalled();
  });
});
